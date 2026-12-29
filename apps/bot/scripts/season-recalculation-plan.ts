import type { CloudflareD1Statement } from '../../../scripts/cloudflare-client.ts'
import type { OpeningRound } from '../src/services/season/combined-opening.ts'
import type {
  SeasonPolicyChange,
  SeasonPolicyChangePreparation,
  SeasonPolicyPeakSummary,
  SeasonPolicyScopeSummary,
} from '../src/services/season/replay.ts'
import type { RecalculationPlanCore } from './season-recalculation-apply.ts'
import type { RecalculationStepOptions, SavedSeasonState } from './season-recalculation-sql.ts'
/** Builds, stores and describes a season recalculation plan. Reads only: it never writes to the database. */
import type { Database } from '@civup/db'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { sql } from 'drizzle-orm'
import { loadOpeningRounds } from '../src/services/season/combined-opening.ts'
import { prepareSeasonPolicyChangeStatements } from '../src/services/season/replay.ts'
import { assertSeasonRecalculationCompactionTriggers } from './season-cancellation-sql.ts'
import { releaseMemory } from './season-operation-shared.ts'
import { protectedRatingDigest } from './season-recalculation-apply.ts'
import { buildRecalculationSteps, DIVISION_STATE_COLUMNS } from './season-recalculation-sql.ts'

export interface RoleChangeSummary {
  guildId: string
  /** Players whose saved division changes. */
  playersRecalculated: number
  /** Players whose Discord role will differ from the role they hold now, once rating writes resume. */
  roleChanges: number
  promoted: number
  demoted: number
  /** The bot has no record of a role for these players yet. */
  noRecordedRole: number
  unchanged: number
}

export interface RecalculationPlan extends RecalculationPlanCore {
  version: 1
  target: string
  /** Set when the plan was made from a local copy of the database. Such a plan is only applied to that copy. */
  storage?: 'local'
  accountId: string
  databaseId: string
  guildId: string
  maintenanceState: string
  now: number
  summary: Record<string, SeasonPolicyScopeSummary>
  peaks: SeasonPolicyPeakSummary
  roleChanges: RoleChangeSummary[]
  /** The previous season's games the opening ratings come from. Apply and verify refuse if they change. */
  opening?: { sourceSeasonId: string; seasonStartsAt: number; rounds: number; digest: string }
  counts: {
    originalStatements: number
    matches: number
    steps: number
    writeStatements: number
    guardStatements: number
    checkStatements: number
    bodyBytes: number
    logicalRowsWritten: number
    statementsByKind: Record<string, number>
  }
  sourceUsage: { requests: number; rowsRead: number; rowsWritten: number }
  digest: string
}

export interface PlanSource {
  db: Database
  query(sql: string, params?: (string | number | null)[]): Promise<Record<string, unknown>[]>
}

export interface RoleChangeDetail {
  guildId: string
  playerId: string
  currentRoleId: string | null
  oldDesiredRoleId: string | null
  newRoleId: string | null
}

/** Compares the roles the recalculation will ask for with the roles the bot has recorded players as holding. */
export async function previewRoleChanges(
  source: PlanSource,
  queries: readonly { sql: string; params: readonly unknown[] }[],
) {
  const writes = queries.filter(query => query.sql.startsWith('insert into "division_rank_states"'))
  if (!writes.length) return { summary: [] as RoleChangeSummary[], details: [] as RoleChangeDetail[] }
  const policies = await source.query('SELECT guild_id,config_json FROM division_rank_policies')
  const summary: RoleChangeSummary[] = []
  const details: RoleChangeDetail[] = []
  for (const policy of policies) {
    const guildId = String(policy.guild_id)
    const mine = writes.filter(query => query.params[0] === guildId)
    if (!mine.length) continue
    let rank = new Map<string, number>()
    try {
      const preparation = (
        JSON.parse(String(policy.config_json)) as {
          preparation?: { unrankedRoleId?: string; roleIdsByMinimum?: Record<string, string> }
        }
      ).preparation
      rank = new Map([[String(preparation?.unrankedRoleId), -1]])
      Object.entries(preparation?.roleIdsByMinimum ?? {})
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .forEach(([, id], index) => rank.set(id, index))
    } catch {
      // Without the role mapping every change is counted but not sorted into up or down.
    }
    const states = new Map(
      (
        await source.query(
          'SELECT player_id,desired_role_id,applied_role_id FROM division_rank_states WHERE guild_id=?',
          [guildId],
        )
      ).map(row => [String(row.player_id), row]),
    )
    const own: RoleChangeSummary = {
      guildId,
      playersRecalculated: mine.length,
      roleChanges: 0,
      promoted: 0,
      demoted: 0,
      noRecordedRole: 0,
      unchanged: 0,
    }
    for (const query of mine) {
      const playerId = String(query.params[1])
      const newRoleId = (query.params[5] as string | null) ?? null
      const state = states.get(playerId)
      const current = (state?.applied_role_id as string | null | undefined) ?? null
      details.push({
        guildId,
        playerId,
        currentRoleId: current,
        oldDesiredRoleId: (state?.desired_role_id as string | null | undefined) ?? null,
        newRoleId,
      })
      if (newRoleId === current) {
        own.unchanged++
      } else {
        own.roleChanges++
        if (current === null) {
          own.noRecordedRole++
        } else if (rank.has(current) && newRoleId && rank.has(newRoleId)) {
          if (rank.get(newRoleId)! > rank.get(current)!) own.promoted++
          else own.demoted++
        }
      }
    }
    summary.push(own)
  }
  return { summary, details }
}

export interface PlanInput {
  source: PlanSource
  seasonId: string
  now: number
  target: { name: string; accountId: string; databaseId: string; guildId: string; storage?: 'local' }
  maintenance: { state: string; generation: number }
  usage: () => { requests: number; rowsRead: number; rowsWritten: number }
  limits?: RecalculationStepOptions['limits']
  chunk?: RecalculationStepOptions['chunk']
  /** What the plan changes (default: move the season to the combined rank). */
  ratingPolicy?: SeasonPolicyChange['ratingPolicy']
  /** Also return every statement of the replay. Only for tests that compare against it; the tool itself never needs the list. */
  keepOriginal?: boolean
}

/** A hash of the season's start, the previous season and its games, in the order the opening replays them. */
export function openingDigest(opening: {
  sourceSeasonId: string
  seasonStartsAt: number
  rounds: readonly OpeningRound[]
}) {
  const hash = createHash('sha256')
  hash.update(`${JSON.stringify([opening.sourceSeasonId, opening.seasonStartsAt])}\n`)
  for (const round of opening.rounds) hash.update(`${JSON.stringify(round)}\n`)
  return hash.digest('hex')
}

/** Reads the season's start and the previous season's games again and hashes them, to compare with the plan. */
export async function currentOpeningDigest(db: Database, seasonId: string, opening: RecalculationPlan['opening']) {
  const [season] = await db.all<{ starts_at: number }>(sql`select starts_at from seasons where id = ${seasonId}`)
  if (!season) throw new Error('The season this plan is for no longer exists.')
  const seasonStartsAt = Number(season.starts_at)
  return openingDigest({
    sourceSeasonId: opening.sourceSeasonId,
    seasonStartsAt,
    rounds: await loadOpeningRounds(db, opening.sourceSeasonId, seasonStartsAt),
  })
}

const operationIdFor = (now: number, seasonId: string) => `season-recalculation:${now}:${seasonId}`
const cell = (value: unknown): string | number | null =>
  typeof value === 'boolean' ? Number(value) : ((value as string | number | null) ?? null)

/** What the recalculation must keep or only add to, read when the plan is made. */
export async function readSavedSeasonState(source: PlanSource, seasonId: string): Promise<SavedSeasonState> {
  const [divisions, divisionPeaks, rankPeaks, events, proofs] = await Promise.all([
    source.query(`SELECT ${DIVISION_STATE_COLUMNS.join(',')} FROM division_rank_states ORDER BY guild_id,player_id`),
    source.query('SELECT player_id,minimum FROM season_peak_division_ranks WHERE season_id=?', [seasonId]),
    source.query('SELECT player_id,tier FROM season_peak_ranks WHERE season_id=?', [seasonId]),
    source.query('SELECT mode,count(*) AS n FROM player_rating_events WHERE season_id=? GROUP BY mode', [seasonId]),
    source.query('SELECT player_id,mode FROM season_rank_proofs WHERE season_id=?', [seasonId]),
  ])
  return {
    seasonId,
    divisions: divisions.map(row => DIVISION_STATE_COLUMNS.map(column => cell(row[column]))),
    divisionPeaks: divisionPeaks.map(row => [String(row.player_id), Number(row.minimum)]),
    rankPeaks: rankPeaks.map(row => [String(row.player_id), String(row.tier)]),
    eventCounts: Object.fromEntries(events.map(row => [String(row.mode), Number(row.n)])),
    proofs: proofs.map(row => [String(row.player_id), String(row.mode)]),
  }
}
export async function createRecalculationPlan(input: PlanInput) {
  const { source, seasonId, now } = input
  // The replay hands back SQL text and values, never the query builders: a season's builders would take several GB.
  const ratingPolicy = input.ratingPolicy ?? 'combined'
  const prepared = await prepareSeasonPolicyChangeStatements(source.db, seasonId, { ratingPolicy }, now)
  if (ratingPolicy === 'placement' && !prepared.opening)
    throw new Error('The previous season’s games are missing from the placement plan.')
  const original = prepared.queries
  const originalHash = createHash('sha256')
  for (const query of original) originalHash.update(`${query.sql}\n${JSON.stringify(query.params)}\n`)
  releaseMemory()
  const catalog = (await source.query(
    "SELECT name,tbl_name,sql FROM sqlite_master WHERE type='trigger'",
  )) as unknown as Array<{ name: string; tbl_name: string; sql: string }>
  assertSeasonRecalculationCompactionTriggers(catalog)
  const policies = await source.query('SELECT guild_id,projection_revision FROM division_rank_policies')
  const projectionRevisions = Object.fromEntries(
    policies.map(row => [String(row.guild_id), Number(row.projection_revision)]),
  )
  const operation = { id: operationIdFor(now, seasonId), generation: input.maintenance.generation, createdAt: now }
  const built = buildRecalculationSteps({
    queries: original,
    operation,
    projectionRevisions,
    limits: input.limits,
    chunk: input.chunk,
    saved: await readSavedSeasonState(source, seasonId),
    ratingPolicy,
  })
  releaseMemory()
  // The checks of what the recalculation keeps must hold now, or apply would refuse later.
  for (const guard of built.steps.find(step => step.id === 'start-totals')!.startGuards) {
    const [row] = await source.query(guard.sql, (guard.params ?? []) as (string | number | null)[])
    if (Object.values(row ?? {})[0] !== 1)
      throw new Error(
        `The saved ratings, divisions or peaks do not agree with each other, so no plan was made: ${guard.sql.slice(0, 160)}`,
      )
  }
  const roles = await previewRoleChanges(source, original)
  if (
    (ratingPolicy === 'independent-modes' || ratingPolicy === 'shared-modes') &&
    roles.summary.some(guild => guild.playersRecalculated || guild.roleChanges)
  )
    throw new Error('Changing mode ratings would change saved ranks or Discord roles, so no plan was made.')

  const steps = built.steps
  const all = (pick: (step: (typeof steps)[number]) => CloudflareD1Statement[]) =>
    steps.reduce((sum, step) => sum + pick(step).length, 0)
  const rowsOfChecks = (kinds: string[]) =>
    steps
      .filter(step => kinds.includes(step.kind))
      .reduce(
        (sum, step) =>
          sum +
          step.checks.reduce(
            (n, check) =>
              n +
              (typeof check.params?.[0] === 'string' && check.params[0].startsWith('[')
                ? (JSON.parse(check.params[0]) as unknown[]).length
                : 1),
            0,
          ),
        0,
      )
  const content: Omit<RecalculationPlan, 'digest'> = {
    version: 1,
    operationId: operation.id,
    target: input.target.name,
    ...(input.target.storage === 'local' ? { storage: 'local' as const } : {}),
    accountId: input.target.accountId,
    databaseId: input.target.databaseId,
    guildId: input.target.guildId,
    seasonId,
    generation: input.maintenance.generation,
    maintenanceState: input.maintenance.state,
    createdAt: now,
    now,
    triggers: catalog,
    summary: prepared.summary,
    peaks: prepared.peaks,
    roleChanges: roles.summary,
    ...(ratingPolicy !== 'combined' ? { ratingPolicy } : {}),
    ...(ratingPolicy === 'shared-modes' || ratingPolicy === 'placement'
      ? { protectedDigest: await protectedRatingDigest(seasonId, source.query, ratingPolicy) }
      : {}),
    ...(prepared.opening
      ? {
          opening: {
            sourceSeasonId: prepared.opening.sourceSeasonId,
            seasonStartsAt: prepared.opening.seasonStartsAt,
            rounds: prepared.opening.rounds.length,
            digest: openingDigest(prepared.opening),
          },
        }
      : {}),
    preflight: built.preflight,
    steps,
    sourceUsage: input.usage(),
    counts: {
      originalStatements: original.length,
      matches: prepared.matchIds.length,
      steps: steps.length,
      writeStatements: all(step => step.writes),
      guardStatements:
        all(step => step.guards) +
        all(step => step.startGuards) +
        built.preflight.reduce((n, list) => n + list.length, 0),
      checkStatements: all(step => step.checks),
      bodyBytes: 0,
      logicalRowsWritten: rowsOfChecks(['open', 'seeds', 'events', 'ratings', 'divisions']),
      statementsByKind: built.stats.statementsByKind,
    },
  }
  // Measured step by step: one string for the whole plan would be as large as the plan itself.
  content.counts.bodyBytes =
    Buffer.byteLength(JSON.stringify(content.preflight)) +
    content.steps.reduce((sum, step) => sum + Buffer.byteLength(JSON.stringify(step)), 0)
  const plan: RecalculationPlan = { ...content, digest: planDigest(content) }
  const ratings: Pick<SeasonPolicyChangePreparation, 'players' | 'modeRatings'> = {
    players: prepared.players,
    modeRatings: prepared.modeRatings,
  }
  return {
    plan,
    roleDetails: roles.details,
    /** Every player's RP after the change, keyed by player id. Private: for comparison files only. */
    ratings,
    /** How many statements the replay produced and a hash of all of them, kept instead of the statements. */
    original: { statements: original.length, sha256: originalHash.digest('hex') },
    statements: input.keepOriginal ? original : undefined,
  }
}

/** Hashes the plan piece by piece, so a very large plan never needs one huge string. */
export function planDigest(plan: Omit<RecalculationPlan, 'digest'>) {
  const hash = createHash('sha256')
  const { steps, preflight, ...header } = plan
  hash.update(JSON.stringify(header))
  hash.update(JSON.stringify(preflight))
  for (const step of steps) hash.update(JSON.stringify(step))
  return hash.digest('hex')
}

/** Writes the plan without building one string for all of it. */
export async function writePlanFile(path: string, plan: RecalculationPlan) {
  const { steps, preflight, ...header } = plan
  const file = Bun.file(path)
  const writer = file.writer()
  writer.write(`${JSON.stringify(header).slice(0, -1)},"preflight":${JSON.stringify(preflight)},"steps":[`)
  steps.forEach((step, index) => writer.write((index ? ',' : '') + JSON.stringify(step)))
  writer.write(']}\n')
  await writer.end()
}

export async function readPlanFile(path: string): Promise<RecalculationPlan> {
  const plan = JSON.parse(await readFile(path, 'utf8')) as RecalculationPlan
  const { digest, ...content } = plan
  if (
    plan.version !== 1 ||
    !plan.steps?.length ||
    (plan.ratingPolicy === 'placement' && (!plan.opening?.digest || !plan.protectedDigest)) ||
    planDigest(content) !== digest ||
    plan.operationId !== operationIdFor(plan.createdAt, plan.seasonId)
  )
    throw new Error('The recalculation plan is invalid or has changed.')
  return plan
}

const number = (value: number | null, digits = 1) => (value === null ? 'none' : value.toFixed(digits))

/** A short summary for the bot owner, in plain words. */
export function renderSummary(plan: RecalculationPlan) {
  const lines: string[] = []
  lines.push('# Season recalculation summary', '')
  lines.push(`Season: ${plan.seasonId}`, `Plan made: ${new Date(plan.now).toISOString()}`, '')
  lines.push(
    plan.ratingPolicy === 'independent-modes'
      ? `This gives each mode its own RP again, from that mode's games only. Every mode starts from the RP it opened the season with, then all ${plan.counts.matches} reported games of this season are replayed from the first one. The overall rating, Discord roles and Red Death do not change.`
      : plan.ratingPolicy === 'shared-modes'
        ? `Each mode will use the overall rating formula with only that mode's games. The previous season's games set each starting rating, then all ${plan.counts.matches} reported games are replayed. The overall rating, Discord roles and Red Death do not change.`
        : plan.ratingPolicy === 'placement'
          ? `Placement ratings replace the overall rating and each mode's RP. The previous season's games set the starting ratings, then all ${plan.counts.matches} reported games are replayed. Discord roles follow the new overall rating. Red Death does not change.`
          : `This moves the season to the combined rank: the overall rating and Discord roles come from games in every mode, and each mode keeps its own RP. The previous season's games set everyone's starting overall and mode ratings, then all ${plan.counts.matches} reported games of this season are replayed from the first one. Red Death keeps its rules.`,
    '',
  )
  lines.push(
    '| Scope | Players | Players compared | Average RP before | Average RP after | Rank up | Rank down |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  )
  for (const [scope, row] of Object.entries(plan.summary).sort(([a], [b]) => a.localeCompare(b)))
    lines.push(
      `| ${scope} | ${row.chains} | ${row.comparedChains} | ${number(row.meanBefore)} | ${number(row.meanAfter)} | ${row.rankUp} | ${row.rankDown} |`,
    )
  lines.push(
    '',
    '"Rank up" and "Rank down" count players whose RP band is higher or lower after the change. "Players compared" counts players with at least 10 games this season.',
    '',
    '## Season peaks',
    '',
    plan.ratingPolicy === 'shared-modes' || plan.ratingPolicy === 'independent-modes'
      ? 'Saved season peaks and Discord roles do not change.'
      : `Of the players with games this season, ${plan.peaks.dropped} reached a lower peak under the new rank and keep their saved peak, ${plan.peaks.raised} get a higher peak, and ${plan.peaks.unchanged} keep the same peak.`,
    '',
  )
  for (const roles of plan.roleChanges) {
    lines.push(
      '## Discord roles',
      '',
      `${roles.playersRecalculated} players have a new saved rank. ${roles.roleChanges} of them will get a different Discord role once rating writes resume (${roles.promoted} higher, ${roles.demoted} lower, ${roles.noRecordedRole} with no role recorded yet). ${roles.unchanged} keep the role they have.`,
      '',
    )
  }
  lines.push('## Size', '')
  lines.push(
    `- Statements: ${plan.counts.originalStatements} before packing, ${plan.counts.writeStatements + plan.counts.guardStatements} after, spread over ${plan.counts.steps} steps (checks: ${plan.counts.checkStatements}).`,
    `- Rows the apply will write: about ${plan.counts.logicalRowsWritten} (the database also counts index writes, so its own figure is higher; the apply records it exactly).`,
    `- Rows read while making this plan: ${plan.sourceUsage.rowsRead} in ${plan.sourceUsage.requests} requests.`,
    '',
    `Digest: ${plan.digest}`,
    '',
  )
  return lines.join('\n')
}
