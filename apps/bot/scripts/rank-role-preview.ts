import type { CloudflareClient } from '../../../scripts/cloudflare-client.ts'
import type { DivisionRolePreparation } from '../src/services/ranked/division-role-preparation.ts'
import type { Database } from '@civup/db'
import { eq } from 'drizzle-orm'
import {
  createDb,
  divisionRankPolicies,
  divisionRankSources,
  divisionRankStates,
  players,
  ratingMaintenance,
  ratingMutationLeases,
  seasons,
} from '@civup/db'
import { isOverallRankPolicyVersion } from '@civup/rating'
import { diffDivisionMemberRoles, managedDivisionRoleIds } from '../src/services/ranked/division-role-diff.ts'
import { previewOverallDivisionRanks } from '../src/services/ranked/overall-preview.ts'
import { seasonDivisionPolicyVersion } from '../src/services/season/combined.ts'

type RankResult = Awaited<ReturnType<typeof previewOverallDivisionRanks>>[number]
export interface PreviewMember {
  user: { id: string; bot?: boolean; username?: string }
  nick?: string | null
  roles: string[]
}
export interface PreviewRole {
  id: string
  name: string
  position: number
  permissions: string
  managed: boolean
}
export interface DiscordRankObservation {
  members: PreviewMember[]
  roles: PreviewRole[]
  bot: PreviewMember | null
  complete: boolean
  error: string | null
}

/** Deliberately narrower than maintenance bindings: even accidental writes fail before transport. */
export function createRankPreviewDatabase(client: Pick<CloudflareClient, 'd1Query'>): Database {
  const prepare = (query: string, values: unknown[] = []): D1PreparedStatement => {
    if (!/^\s*select\b/i.test(query) || query.includes(';'))
      throw new Error('Rank previews only allow single SELECT statements.')
    const params = values.map(value => {
      if (value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))
        return value
      throw new Error('Invalid preview query parameter.')
    })
    const all = async <T>() => {
      const results = await client.d1Query<T>(query, params)
      if (results.length !== 1 || !results[0]?.success) throw new Error('Expected one successful preview SELECT.')
      return results[0] as unknown as D1Result<T>
    }
    return {
      bind: (...next: unknown[]) => prepare(query, next),
      all,
      // D1 query JSON has named fields, not positional rows. Preview selections must
      // use unique column names; the query-set regression checks this for joins too.
      raw: async <T>() => (await all<Record<string, unknown>>()).results.map(row => Object.values(row)) as T[],
      first: async <T>(column?: string) => {
        const row = (await all<Record<string, unknown>>()).results[0] ?? null
        return (column && row ? row[column] : row) as T | null
      },
      run: () => {
        throw new Error('Rank previews cannot run writes.')
      },
    } as unknown as D1PreparedStatement
  }
  return createDb({ prepare } as D1Database)
}

/** Only Discord GETs; errors never include credentials or arbitrary response bodies. */
export async function observeDiscordRanks(
  guildId: string,
  token: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<DiscordRankObservation> {
  const observation: DiscordRankObservation = { members: [], roles: [], bot: null, complete: false, error: null }
  const get = async <T>(path: string): Promise<T> => {
    const response = await request(`https://discord.com/api/v10${path}`, {
      method: 'GET',
      headers: { Authorization: `Bot ${token}` },
    })
    if (!response.ok) throw new Error(`Discord GET failed (${response.status}).`)
    return response.json() as Promise<T>
  }
  try {
    observation.roles = await get<PreviewRole[]>(`/guilds/${guildId}/roles`)
    const bot = await get<{ id: string }>('/users/@me')
    observation.bot = await get<PreviewMember>(`/guilds/${guildId}/members/${bot.id}`)
    let after = ''
    const seen = new Set<string>()
    // A bounded full membership scan also finds managed-role holders absent from the saved queue.
    for (let page = 0; page < 1000; page++) {
      const members = await get<PreviewMember[]>(
        `/guilds/${guildId}/members?limit=1000${after ? `&after=${after}` : ''}`,
      )
      for (const member of members) {
        if (!seen.has(member.user.id)) observation.members.push(member)
        seen.add(member.user.id)
      }
      if (members.length < 1000) {
        observation.complete = true
        return observation
      }
      const cursor = members.at(-1)!.user.id
      if (cursor === after) throw new Error('Discord membership pagination did not advance.')
      after = cursor
    }
    throw new Error('Discord membership scan exceeded the page limit.')
  } catch (error) {
    observation.error =
      error instanceof Error && /^(Discord GET failed \(\d+\)|Discord membership)/.test(error.message)
        ? error.message
        : 'Discord membership lookup is unavailable.'
    return observation
  }
}

async function snapshot(db: Database, guildId: string) {
  const [policies, states, activeSeasons, maintenance, writers] = await Promise.all([
    db.select().from(divisionRankPolicies).where(eq(divisionRankPolicies.guildId, guildId)),
    db
      .select({
        state: divisionRankStates,
        displayName: players.displayName,
        currentSourceRevision: divisionRankSources.revision,
      })
      .from(divisionRankStates)
      .leftJoin(players, eq(players.id, divisionRankStates.playerId))
      .leftJoin(divisionRankSources, eq(divisionRankSources.playerId, divisionRankStates.playerId))
      .where(eq(divisionRankStates.guildId, guildId)),
    db.select().from(seasons).where(eq(seasons.active, true)),
    db.select().from(ratingMaintenance),
    db.select().from(ratingMutationLeases),
  ])
  return { policy: policies[0] ?? null, states, activeSeasons, maintenance, writers }
}

function calculationFingerprint(captured: Awaited<ReturnType<typeof snapshot>>) {
  const policy = captured.policy
  return JSON.stringify({
    policy: policy
      ? {
          guildId: policy.guildId,
          seasonId: policy.seasonId,
          version: policy.version,
          phase: policy.phase,
          configJson: policy.configJson,
        }
      : null,
    seasons: captured.activeSeasons
      .map(season => ({
        id: season.id,
        startsAt: season.startsAt,
        endsAt: season.endsAt,
        ratingSystem: season.ratingSystem,
        publicReadsEnabled: season.publicReadsEnabled,
        isolatedRatingsEnabled: season.isolatedRatingsEnabled,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    maintenance: captured.maintenance
      .map(row => ({ id: row.id, state: row.state, generation: row.generation }))
      .sort((a, b) => a.id - b.id),
    writers: [...captured.writers].sort((a, b) => a.id.localeCompare(b.id)),
  })
}

function savedResult(json: string | null): RankResult | null {
  if (json === null) return null
  const value = JSON.parse(json) as RankResult
  if (!value || !isOverallRankPolicyVersion(value.policyVersion) || !('band' in value))
    throw new Error('Invalid saved rank result.')
  return value
}

export async function previewRankRoleUpdates(input: {
  db: Database
  guildId: string
  observe: () => Promise<DiscordRankObservation>
  now?: number
}) {
  const now = input.now ?? Date.now()
  const before = await snapshot(input.db, input.guildId)
  const policy = before.policy
  const globalBlocks: string[] = []
  if (!policy || policy.phase === 'prepared') globalBlocks.push('division-maintenance-not-active')
  if (policy?.phase === 'activating') globalBlocks.push('division-policy-activating')
  if (before.maintenance.length !== 1 || before.maintenance[0]?.state !== 'open')
    globalBlocks.push('rating-maintenance-not-open')
  if (before.writers.length) globalBlocks.push('rating-writers')
  const season = before.activeSeasons.length === 1 ? before.activeSeasons[0] : null
  if (!season || season.id !== policy?.seasonId || season.ratingSystem !== 'rp' || !season.publicReadsEnabled)
    globalBlocks.push('active-season-unavailable-or-changed')
  let preparation: DivisionRolePreparation | null = null
  try {
    const stored = policy ? (JSON.parse(policy.configJson) as { preparation: DivisionRolePreparation }) : null
    preparation = stored?.preparation ?? null
    if (!preparation?.unrankedRoleId || !Array.isArray(preparation.sourceRoleIds) || !preparation.roleIdsByMinimum)
      throw new Error('Missing mapping')
  } catch {
    preparation = null
    globalBlocks.push('division-role-mapping-unavailable')
  }
  const managed = new Set(preparation ? managedDivisionRoleIds(preparation) : [])
  const discord = await input.observe()
  const members = new Map(discord.members.filter(member => !member.user.bot).map(member => [member.user.id, member]))
  const states = new Map(before.states.map(row => [row.state.playerId, row]))
  const ids = [
    ...new Set([
      ...states.keys(),
      ...[...members.values()]
        .filter(member => member.roles.some(role => managed.has(role) && role !== preparation?.unrankedRoleId))
        .map(member => member.user.id),
    ]),
  ].sort()
  const results = new Map<string, RankResult>()
  const kept = new Set<string>()
  const savedResults = new Map<string, RankResult>()
  const failures = new Map<string, string>()
  for (const id of ids) {
    try {
      const result = savedResult(states.get(id)?.state.resultJson ?? null)
      if (result) savedResults.set(id, result)
    } catch {
      failures.set(id, 'invalid-saved-result')
    }
  }
  if (
    policy &&
    policy.phase !== 'prepared' &&
    preparation &&
    season?.id === policy.seasonId &&
    isOverallRankPolicyVersion(policy.version)
  ) {
    const calculate = async (batch: string[]) => {
      try {
        const calculated = await previewOverallDivisionRanks(input.db, batch, now)
        for (const { keep, ...result } of calculated) {
          // Without games this season, the combined rank keeps the saved division.
          if (keep) kept.add(result.playerId)
          results.set(result.playerId, (keep && savedResults.get(result.playerId)) || result)
        }
      } catch {
        // One player's malformed ratings must not hide the rest of the review.
        if (batch.length > 1) for (const id of batch) await calculate([id])
        else failures.set(batch[0]!, 'fresh-calculation-unavailable')
      }
    }
    const candidates = ids.filter(id => !failures.has(id))
    for (let offset = 0; offset < candidates.length; offset += 40)
      await calculate(candidates.slice(offset, offset + 40))
  } else {
    for (const id of ids) failures.set(id, 'configured-maintenance-calculation-unavailable')
  }
  const effectivePolicyVersion =
    policy && isOverallRankPolicyVersion(policy.version)
      ? await seasonDivisionPolicyVersion(input.db, policy.seasonId)
      : null
  const after = await snapshot(input.db, input.guildId)
  const globalChanged = calculationFingerprint(before) !== calculationFingerprint(after)
  const membershipScopeChanged =
    JSON.stringify([...states.keys()].sort()) !== JSON.stringify(after.states.map(row => row.state.playerId).sort())
  const latest = new Map(after.states.map(row => [row.state.playerId, row]))
  const roles = new Map(discord.roles.map(role => [role.id, role]))
  const namedRole = (id: string) => ({ id, name: roles.get(id)?.name ?? null })
  const botRoles = discord.bot?.roles ?? []
  const botTop = Math.max(0, ...discord.roles.filter(role => botRoles.includes(role.id)).map(role => role.position))
  const permissions = discord.roles
    .filter(role => role.id === input.guildId || botRoles.includes(role.id))
    .reduce((mask, role) => mask | BigInt(role.permissions), 0n)
  const canManage = discord.bot !== null && !!(permissions & (8n | (1n << 28n)))
  const rows = ids.map(playerId => {
    const saved = states.get(playerId)
    const state = saved?.state
    const member = members.get(playerId)
    const result = results.get(playerId)
    const reasons = [...globalBlocks]
    const sourceChanged = globalChanged || JSON.stringify(saved) !== JSON.stringify(latest.get(playerId))
    const currentManagedRoleIds = member ? [...new Set(member.roles.filter(role => managed.has(role)))].sort() : null
    const intendedRoleId =
      result && preparation
        ? result.band
          ? (preparation.roleIdsByMinimum[result.band.minimum] ?? null)
          : preparation.unrankedRoleId
        : null
    const diff =
      intendedRoleId && member && preparation
        ? diffDivisionMemberRoles({
            preparation,
            roleIds: member.roles,
            assignment: {
              desiredRoleId: intendedRoleId,
              appliedRoleId: state?.appliedRoleId ?? null,
              ranked: !!result?.band,
              pending: state?.pending ?? false,
            },
          })
        : null
    const addRoleIds = diff?.addRoleIds.sort() ?? null
    const removeRoleIds = diff?.removeRoleIds.sort() ?? null
    if (failures.has(playerId)) reasons.push(failures.get(playerId)!)
    if (!state) reasons.push('missing-maintenance-state')
    if (state && state.retryAt > now) reasons.push('retry-not-due')
    if (!discord.complete) reasons.push('incomplete-discord-scan')
    if (!member) reasons.push(discord.complete ? 'not-a-guild-member' : 'membership-unavailable')
    if (sourceChanged) reasons.push('source-changed-during-preview')
    if (result && !intendedRoleId) reasons.push('missing-intended-role-mapping')
    if (member && intendedRoleId) {
      const affected = [...(addRoleIds ?? []), ...(removeRoleIds ?? [])]
      if (affected.length && !canManage) reasons.push('bot-cannot-manage-roles')
      if (
        affected.some(id => {
          const role = roles.get(id)
          return !role || role.managed || role.position <= 0 || role.position >= botTop
        })
      )
        reasons.push('role-missing-or-not-manageable')
    }
    const savedFreshness = !state?.resultJson
      ? 'uncalculated'
      : !savedResults.has(playerId)
        ? 'invalid'
        : state.sourceRevision !== (saved?.currentSourceRevision ?? 0)
          ? 'stale-source'
          : !kept.has(playerId) && savedResults.get(playerId)?.policyVersion !== effectivePolicyVersion
            ? 'stale-policy'
            : state.nextCheckAt !== null && state.nextCheckAt <= now
              ? 'due'
              : state.lastError
                ? 'error'
                : 'current-at-capture'
    const status = sourceChanged
      ? 'stale'
      : failures.has(playerId) || !intendedRoleId
        ? 'unavailable'
        : !member
          ? discord.complete
            ? 'absent'
            : 'unavailable'
          : !state || !discord.complete
            ? 'incomplete'
            : reasons.length
              ? 'blocked'
              : addRoleIds!.length || removeRoleIds!.length
                ? 'change'
                : 'unchanged'
    return {
      playerId,
      displayName: member?.nick ?? saved?.displayName ?? member?.user.username ?? playerId,
      status,
      reasons,
      currentManagedRoleIds,
      currentManagedRoles: currentManagedRoleIds?.map(namedRole) ?? null,
      inScope: diff?.inScope ?? null,
      intendedRoleId,
      intendedRole: intendedRoleId ? namedRole(intendedRoleId) : null,
      addRoleIds,
      addRoles: addRoleIds?.map(namedRole) ?? null,
      removeRoleIds,
      removeRoles: removeRoleIds?.map(namedRole) ?? null,
      freshRank: result
        ? {
            policyVersion: result.policyVersion,
            minimum: result.band?.minimum ?? null,
            sourceMode: result.sourceMode,
            overallRating: result.overallRating ?? null,
          }
        : null,
      savedIntention: state
        ? {
            roleId: state.desiredRoleId,
            appliedRoleId: state.appliedRoleId,
            freshness: savedFreshness,
            policyVersion: savedResults.get(playerId)?.policyVersion ?? null,
            matchesFreshIntention: intendedRoleId ? state.desiredRoleId === intendedRoleId : null,
            sourceRevision: state.sourceRevision,
            currentSourceRevision: saved?.currentSourceRevision ?? 0,
            pending: state.pending,
            retryAt: state.retryAt,
            error: state.lastError,
          }
        : null,
    }
  })
  const compared = rows.filter(row => ['change', 'unchanged', 'blocked'].includes(row.status))
  return {
    schemaVersion: 1,
    evaluatedAt: now,
    capturedAt: Date.now(),
    guildId: input.guildId,
    readOnly: true,
    meaning:
      'Fresh hypothetical differences, not an apply plan. With maintenance locks or rating writers, this is a recovery preview; live maintenance is blocked. Saved intentions are separate. Reads are not an atomic snapshot; rerun before making changes.',
    hypotheticalRecovery:
      globalBlocks.includes('rating-writers') || globalBlocks.includes('rating-maintenance-not-open'),
    calculation:
      effectivePolicyVersion === 'combined-v1'
        ? 'Current combined ratings. Players without games this season keep their saved division.'
        : 'Current rating tables and projected decay. Each overall rank is the best qualifying mode.',
    policy: policy
      ? {
          seasonId: policy.seasonId,
          storedPolicyVersion: policy.version,
          effectivePolicyVersion,
          phase: policy.phase,
          memberScanComplete: policy.memberScanComplete,
          projectionRevision: policy.projectionRevision,
          publishedRevision: policy.publishedRevision,
        }
      : null,
    globalBlocks,
    sourceChanged: globalChanged || rows.some(row => row.status === 'stale'),
    membershipScopeChanged,
    locks: { maintenance: before.maintenance, ratingWriters: before.writers },
    backlog: {
      total: before.states.length,
      pendingRoles: before.states.filter(row => row.state.pending).length,
      pendingProjections: before.states.filter(row => row.state.projectionPending).length,
      staleSources: before.states.filter(row => row.state.sourceRevision !== (row.currentSourceRevision ?? 0)).length,
      uncalculated: before.states.filter(row => !row.state.resultJson).length,
      due: before.states.filter(row => row.state.nextCheckAt !== null && row.state.nextCheckAt <= now).length,
      retryDelayed: before.states.filter(row => row.state.retryAt > now).length,
      errors: before.states.filter(row => row.state.lastError).length,
    },
    discord: {
      complete: discord.complete,
      membersRead: discord.members.length,
      error: discord.error,
      roles: discord.roles,
    },
    counts: Object.fromEntries(
      [...new Set(rows.map(row => row.status))].map(status => [
        status,
        rows.filter(row => row.status === status).length,
      ]),
    ),
    hypotheticalDifferences: {
      players: compared.filter(row => row.addRoleIds!.length || row.removeRoleIds!.length).length,
      additions: compared.reduce((count, row) => count + row.addRoleIds!.length, 0),
      removals: compared.reduce((count, row) => count + row.removeRoleIds!.length, 0),
    },
    players: rows,
  }
}
