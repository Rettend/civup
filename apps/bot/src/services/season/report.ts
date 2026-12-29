import type { DbBatchItem } from '../db/batch.ts'
import type { StoredRatingSummaryRow } from '../match/report.ts'
import type { ParticipantRow } from '../match/types.ts'
import type { CombinedDivisionInput, DivisionRatingInput } from '../ranked/atomic-divisions.ts'
import type { RatingCheckpoint } from './checkpoints.ts'
import type { SeasonGlobalState, SeasonModeState, SeasonOutcome } from './combined-state.ts'
import type { Database } from '@civup/db'
import type { SQL } from 'drizzle-orm'
import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  divisionRankPolicies,
  divisionRankStates,
  matches,
  matchParticipants,
  playerRatingEvents,
  playerRatings,
  publicRatingCalibrations,
  publicRatingSeeds,
  seasonMatchReports,
  seasonRatingConfigurations,
  seasonRankProofs,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import {
  COMBINED_RATING_MODES,
  calculatePublicRatingTransition,
  placementPrior,
  combinedGlobalPrior,
  combinedModePrior,
  combinedRatingDay,
  newcomerRating,
  PUBLIC_RATING_START,
  recordPublicRatingDecayGame,
  summarizeRankProof,
} from '@civup/rating'
import { readDbBatch } from '../db/batch.ts'
import { getStoredGameModeContext } from '../match/draft-data.ts'
import { buildMatchEvidence, collectRatingScopeUpdates } from '../match/report.ts'
import { prepareAtomicDivisionUpdates } from '../ranked/atomic-divisions.ts'
import { loadRecentRankGames, rankGameFacts, rankProofColumns, rankProofKey } from '../ranked/rank-proof.ts'
import { writeRatingCheckpoints } from './checkpoints.ts'
import {
  applyRatedReport,
  sharedModePrior,
  combinedNewPlayerSeedFields,
  globalStateColumns,
  isCombinedRatingMode,
  reportRatingScopes,
  modeStateColumns,
  readPlacementState,
  readGlobalEngineState,
  readModeEngineState,
} from './combined-state.ts'
import { loadPublicRatingDecayPolicy, samePublicRatingDecay, settlePublicRatingBeforeGame } from './decay.ts'
import { markRatingMutationUncertain } from './maintenance.ts'
import { seasonMutationError } from './policy.ts'
import {
  PLACEMENT_POLICY,
  COMBINED_RATING_POLICY,
  MODE_RATING_POLICY,
  newPlayerSeedFields,
  offsetPublicRatingTarget,
  parseRatingPolicy,
  parseSeasonRatingPolicy,
} from './rating-rules.ts'

export interface PreparedSeasonReport {
  queries: DbBatchItem[]
  acceptedAt: number
  late: boolean
  idempotent: boolean
}

const evidenceKeys = [
  'gamesPlayed',
  'wins',
  'importedGames',
  'effectiveGames',
  'winsVsTier1',
  'winsVsTier2Plus',
  'effectiveWinsVsTier1',
  'effectiveWinsVsTier2Plus',
] as const

/** A failing SELECT aborts the same D1 transaction without a separate guard write. */
export function seasonSourceGuard(db: Database, condition: SQL): DbBatchItem {
  return db
    .select({
      valid: sql<number>`case when ${condition} then 1 else json_extract('Stale season rating source', '$') end`,
    })
    .from(sql`(select 1) as rating_guard`)
}

export function seasonStatementsFit(queries: readonly DbBatchItem[]): boolean {
  const encoder = new TextEncoder()
  for (const query of queries) {
    const compiled = (query as unknown as { toSQL(): { sql: string; params: unknown[] } }).toSQL()
    const bytes = encoder.encode(compiled.sql).length + encoder.encode(JSON.stringify(compiled.params)).length
    if (compiled.params.length > 100 || bytes > 100_000) return false
  }
  return true
}

export async function runAtomicSeasonBatch(db: Database, queries: DbBatchItem[]): Promise<void> {
  if (queries.length === 0) return
  if (typeof db.batch !== 'function')
    throw new Error('Season ratings require an atomic database batch; sequential writes are not supported.')
  if (!seasonStatementsFit(queries)) throw new Error('Season update exceeds the per-statement database limit.')
  try {
    await db.batch(queries as [DbBatchItem, ...DbBatchItem[]])
  } catch (error) {
    markRatingMutationUncertain()
    throw error
  }
}

export async function prepareSeasonReport(
  db: Database,
  input: {
    match: typeof matches.$inferSelect
    participants: ParticipantRow[]
    acceptedAt: number
    /** When a held result was first reported, for the reporting deadline only. Defaults to acceptedAt. */
    eligibleAt?: number
    now: number
    opponentTierByPlayerId: ReadonlyMap<string, string>
    /** Moderator resolution may record the first result of a cancelled match. */
    allowCancelled?: boolean
  },
): Promise<PreparedSeasonReport> {
  const { match, participants, now } = input
  if (!match.seasonId) throw new Error('Season reporting requires an assigned season.')
  const context = getStoredGameModeContext(match.gameMode, match.draftData)
  const [[season], [reported], configurations] = await readDbBatch(db, [
    db.select().from(seasons).where(eq(seasons.id, match.seasonId)).limit(1),
    db.select().from(seasonMatchReports).where(eq(seasonMatchReports.matchId, match.id)).limit(1),
    db
      .select({
        mode: seasonRatingConfigurations.mode,
        formulaVersion: seasonRatingConfigurations.formulaVersion,
        calibrationVersion: seasonRatingConfigurations.calibrationVersion,
        ratingPolicy: seasonRatingConfigurations.ratingPolicy,
        publicRatingOffset: seasonRatingConfigurations.publicRatingOffset,
        calibration: publicRatingCalibrations.calibration,
      })
      .from(seasonRatingConfigurations)
      .innerJoin(
        publicRatingCalibrations,
        eq(publicRatingCalibrations.version, seasonRatingConfigurations.calibrationVersion),
      )
      .where(
        and(
          eq(seasonRatingConfigurations.seasonId, match.seasonId),
          inArray(
            seasonRatingConfigurations.mode,
            context?.leaderboardMode ? [context.leaderboardMode, 'global'] : ['global'],
          ),
        ),
      ),
  ])
  if (!season?.isolatedRatingsEnabled || season.ratingSystem !== 'rp')
    throw new Error('Season-isolated reporting is not enabled.')
  if (!context?.leaderboardMode) throw new Error('Season rating updates require a rated game mode.')
  if (
    participants.length < 2 ||
    new Set(participants.map(row => row.playerId)).size !== participants.length ||
    participants.some(row => row.matchId !== match.id || !Number.isSafeInteger(row.placement) || row.placement! < 1)
  )
    throw new Error('Invalid season report participants or placements.')

  const acceptedAt = reported?.acceptedAt ?? input.acceptedAt
  if (!Number.isSafeInteger(acceptedAt) || acceptedAt < match.createdAt || acceptedAt > now)
    throw new Error('Invalid report acceptance time.')
  const error = seasonMutationError(
    season,
    { ...match, status: reported ? 'active' : match.status },
    'first-report',
    now,
    reported ? acceptedAt : (input.eligibleAt ?? acceptedAt),
  )
  // An already committed report may finish its projections after finalization; it changes no ratings.
  if (error && !reported) throw new Error(error)
  const playedMode = context.leaderboardMode
  // Under the combined rank the global row holds the shared rating, which Red Death never changes.
  const globalPolicy = parseSeasonRatingPolicy(
    configurations.find(row => row.mode === 'global')?.ratingPolicy ?? 'rp-v3',
  )
  const placement = globalPolicy === PLACEMENT_POLICY
  const combinedSeason = placement || globalPolicy === COMBINED_RATING_POLICY
  const combined = combinedSeason && isCombinedRatingMode(playedMode)
  const modePolicy = combined
    ? parseSeasonRatingPolicy(configurations.find(row => row.mode === playedMode)?.ratingPolicy)
    : null
  if (
    combined &&
    (placement
      ? modePolicy !== PLACEMENT_POLICY
      : modePolicy !== MODE_RATING_POLICY && modePolicy !== COMBINED_RATING_POLICY && modePolicy !== 'rp-v3')
  )
    throw new Error('The season mode rating policy does not match its global policy.')
  // A mode on rp-v3 keeps its own RP; the hybrid state it carries only feeds the overall rating.
  const sharedMode = modePolicy === COMBINED_RATING_POLICY
  const independentMode = combined && modePolicy === 'rp-v3'
  const scopes: ReadonlyArray<typeof playedMode | 'global'> = reportRatingScopes(playedMode, combinedSeason)
  const otherModes = modePolicy === MODE_RATING_POLICY ? COMBINED_RATING_MODES.filter(mode => mode !== playedMode) : []
  // RP does not decay in a combined-rank season, Red Death included.
  const decayPolicy = season.ratingSystem === 'rp' && !combinedSeason ? await loadPublicRatingDecayPolicy(db) : null
  if (reported) {
    if (reported.cancelledAt != null) throw new Error('This season report was cancelled.')
    if (reported.seasonId !== season.id) throw new Error('Report season identity changed.')
    const events = await db.select().from(playerRatingEvents).where(eq(playerRatingEvents.matchId, match.id))
    if (
      events.length !== participants.length * scopes.length ||
      participants.some(player =>
        scopes.some(
          scope =>
            !events.some(
              event =>
                event.playerId === player.playerId &&
                event.mode === scope &&
                event.seasonId === season.id &&
                (season.ratingSystem !== 'rp' ||
                  (event.publicSequence === reported.sequence && event.publicRatingAfter != null)),
            ),
        ),
      )
    )
      throw new Error('Committed season report is incomplete; owner review is required.')
    return { queries: [], acceptedAt, late: !season.active, idempotent: true }
  }

  const ids = participants.map(row => row.playerId)
  const [states, liveRows, seeds] = await Promise.all([
    db
      .select()
      .from(seasonRatingStates)
      .where(
        and(
          eq(seasonRatingStates.seasonId, season.id),
          inArray(seasonRatingStates.playerId, ids),
          inArray(seasonRatingStates.mode, [...scopes, ...otherModes]),
        ),
      ),
    season.active
      ? db
          .select()
          .from(playerRatings)
          .where(and(inArray(playerRatings.playerId, ids), inArray(playerRatings.mode, scopes)))
      : Promise.resolve([]),
    db
      .select()
      .from(publicRatingSeeds)
      .where(
        and(
          eq(publicRatingSeeds.seasonId, season.id),
          inArray(publicRatingSeeds.playerId, ids),
          inArray(publicRatingSeeds.mode, scopes),
        ),
      ),
  ])

  const queries: DbBatchItem[] = [
    seasonSourceGuard(
      db,
      sql`exists(select 1 from ${seasons} where ${seasons.id} = ${season.id}
      and ${seasons.active} = ${season.active} and ${seasons.endsAt} is ${season.endsAt}
      and ${seasons.finalizedAt} is ${season.finalizedAt} and ${seasons.reportingDeadline} is ${season.reportingDeadline}
      and ${seasons.startsAt} = ${season.startsAt}
      and ${seasons.isolatedRatingsEnabled} = 1 and ${seasons.ratingSystem} = ${season.ratingSystem})`,
    ),
    seasonSourceGuard(
      db,
      sql`exists(select 1 from ${matches} where ${matches.id} = ${match.id}
      and ${matches.status} = ${input.allowCancelled && match.status === 'cancelled' ? 'cancelled' : 'active'} and ${matches.seasonId} = ${season.id}
      and ${matches.createdAt} = ${match.createdAt} and ${matches.draftData} is ${match.draftData}
      and ${matches.gameMode} = ${match.gameMode} and ${matches.isOld} = ${match.isOld})
      and not exists(select 1 from ${seasonMatchReports} where ${seasonMatchReports.matchId} = ${match.id})
      and not exists(select 1 from ${playerRatingEvents} where ${playerRatingEvents.matchId} = ${match.id})
      and (select count(*) from ${matchParticipants} where ${matchParticipants.matchId} = ${match.id}) = ${participants.length}`,
    ),
  ]
  if (decayPolicy)
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from public_rating_decay_policies where version=${decayPolicy.version} and enabled_at=${decayPolicy.enabledAt})`,
      ),
    )
  for (const participant of participants)
    queries.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from ${matchParticipants}
    where ${matchParticipants.matchId} = ${match.id} and ${matchParticipants.playerId} = ${participant.playerId}
    and ${matchParticipants.team} is ${participant.team} and ${matchParticipants.placement} = ${participant.placement}
    and ${matchParticipants.civId} is ${participant.civId})`,
      ),
    )

  let opponentTiers = season.active
    ? input.opponentTierByPlayerId
    : new Map(
        states
          .filter(state => state.mode === 'global' && state.managedTier != null)
          .map(state => [state.playerId, state.managedTier!]),
      )
  if (season.active && season.ratingSystem === 'rp') {
    const assigned = await db
      .select({
        guildId: divisionRankPolicies.guildId,
        playerId: divisionRankStates.playerId,
        result: divisionRankStates.resultJson,
      })
      .from(divisionRankPolicies)
      .leftJoin(
        divisionRankStates,
        and(eq(divisionRankStates.guildId, divisionRankPolicies.guildId), inArray(divisionRankStates.playerId, ids)),
      )
      .where(and(eq(divisionRankPolicies.seasonId, season.id), eq(divisionRankPolicies.phase, 'active')))
    if (new Set(assigned.map(row => row.guildId)).size > 1)
      throw new Error('A report needs an unambiguous guild rank policy.')
    if (assigned.length)
      opponentTiers = new Map(
        assigned.flatMap(row => {
          const result = row.result ? JSON.parse(row.result) : null
          return row.playerId && result?.band?.tier ? [[row.playerId, result.band.tier] as const] : []
        }),
      )
    if (assigned.length) {
      const guildId = assigned[0]!.guildId
      const expected = JSON.stringify(
        ids.map(playerId => ({ playerId, result: assigned.find(row => row.playerId === playerId)?.result ?? null })),
      )
      queries.push(
        seasonSourceGuard(
          db,
          sql`not exists(select 1 from json_each(${expected}) e
        left join division_rank_states s on s.guild_id=${guildId} and s.player_id=json_extract(e.value,'$.playerId')
        where s.result_json is not json_extract(e.value,'$.result'))`,
        ),
      )
    }
  }
  queries.push(
    db.insert(seasonMatchReports).values({
      matchId: match.id,
      seasonId: season.id,
      acceptedAt,
      opponentTiers: Object.fromEntries([...opponentTiers].filter(([id]) => ids.includes(id))),
    }),
  )
  const { evidenceByPlayerId, evidenceRows } = buildMatchEvidence(
    participants,
    match.isOld,
    opponentTiers,
    context.permanentAlly,
  )
  const divisionRatings: DivisionRatingInput[] = []
  const combinedDivisions: CombinedDivisionInput[] = []
  const checkpoints: Array<{ matchId: string; summary: RatingCheckpoint }> = []
  const decayAt = Math.min(acceptedAt, season.endsAt ?? acceptedAt)
  // Each player's latest games in this mode, to which this game is appended for the rank proof.
  // The combined rank keeps no rank proofs, Red Death included.
  const recentGames: Awaited<ReturnType<typeof loadRecentRankGames>> =
    season.ratingSystem === 'rp' && !combinedSeason && configurations.some(row => row.mode === playedMode)
      ? await loadRecentRankGames(db, { seasonId: season.id, mode: playedMode, playerIds: ids })
      : new Map()
  const outcomes = combined
    ? combinedOutcomes({
        sharedMode,
        placement,
        mode: playedMode as (typeof COMBINED_RATING_MODES)[number],
        day: combinedRatingDay(acceptedAt, season.startsAt),
        imported: match.isOld,
        participants,
        states,
      })
    : null

  for (const scope of scopes) {
    const configuration = configurations.find(row => row.mode === scope)
    if (
      season.ratingSystem === 'rp' &&
      (!configuration ||
        configuration.calibration.scope !== scope ||
        configuration.calibration.version !== configuration.calibrationVersion)
    )
      throw new Error(`Missing or invalid season calibration for ${scope}.`)
    // The rows of this scope come from the combined engine; a mode on rp-v3 is rated by its own rules.
    const engineScope = combined && (scope === 'global' || !independentMode)
    const ratingPolicy = engineScope ? undefined : parseRatingPolicy(configuration?.ratingPolicy)
    const summaries = new Map<string, StoredRatingSummaryRow>()
    for (const playerId of ids) {
      const state = states.find(row => row.playerId === playerId && row.mode === scope)
      const live = liveRows.find(row => row.playerId === playerId && row.mode === scope)
      const seed = seeds.find(row => row.playerId === playerId && row.mode === scope)
      if (!state && (live || seed)) throw new Error('Season state is missing for an existing rating chain.')
      if (state && season.ratingSystem === 'rp' && (!seed || state.publicRating == null))
        throw new Error('Public season state or opening seed is incomplete.')
      if (
        state &&
        season.active &&
        (!live ||
          live.mu !== state.mu ||
          live.sigma !== state.sigma ||
          live.publicRating !== state.publicRating ||
          !samePublicRatingDecay(live.publicDecay, state.publicDecay) ||
          evidenceKeys.some(key => live[key] !== (state.evidence[key] ?? 0)))
      )
        throw new Error('Live rating and season summary disagree.')
      const identity = sql`${seasonRatingStates.seasonId} = ${season.id} and ${seasonRatingStates.playerId} = ${playerId} and ${seasonRatingStates.mode} = ${scope}`
      queries.push(
        seasonSourceGuard(
          db,
          state
            ? sql`exists(select 1 from ${seasonRatingStates} where ${identity} and ${seasonRatingStates.revision} = ${state.revision}
          and ${seasonRatingStates.mu} = ${state.mu} and ${seasonRatingStates.sigma} = ${state.sigma}
            and ${seasonRatingStates.publicRating} is ${state.publicRating} and ${seasonRatingStates.publicDecay} is ${state.publicDecay ? JSON.stringify(state.publicDecay) : null} and ${seasonRatingStates.evidence} = ${JSON.stringify(state.evidence)}
          and ${seasonRatingStates.seasonGames} = ${state.seasonGames} and ${seasonRatingStates.seasonWins} = ${state.seasonWins}
          and ${seasonRatingStates.lastPlayedAt} is ${state.lastPlayedAt}
          and ${seasonRatingStates.managedTier} is ${state.managedTier} and ${seasonRatingStates.updatedAt} = ${state.updatedAt})`
            : sql`not exists(select 1 from ${seasonRatingStates} where ${identity})`,
        ),
      )
      if (season.active)
        queries.push(
          seasonSourceGuard(
            db,
            live
              ? sql`exists(select 1 from ${playerRatings} where ${playerRatings.playerId} = ${playerId} and ${playerRatings.mode} = ${scope}
          and ${playerRatings.mu} = ${live.mu} and ${playerRatings.sigma} = ${live.sigma} and ${playerRatings.updatedAt} is ${live.updatedAt}
            and ${playerRatings.publicRating} is ${live.publicRating} and ${playerRatings.publicDecay} is ${live.publicDecay ? JSON.stringify(live.publicDecay) : null} and ${playerRatings.lastPlayedAt} is ${live.lastPlayedAt}
          and ${and(...evidenceKeys.map(field => sql`${playerRatings[field]} = ${live[field]}`))})`
              : sql`not exists(select 1 from ${playerRatings} where ${playerRatings.playerId} = ${playerId} and ${playerRatings.mode} = ${scope})`,
          ),
        )
      const fresh = engineScope
        ? outcomes!.get(playerId)!.columns(scope, 'before')
        : newcomerRating(playerId, scope, ratingPolicy)
      const carried = Object.fromEntries(evidenceKeys.map(key => [key, state?.evidence[key] ?? 0])) as Pick<
        StoredRatingSummaryRow,
        (typeof evidenceKeys)[number]
      >
      summaries.set(playerId, {
        playerId,
        mode: scope,
        mu: state?.mu ?? fresh.mu,
        sigma: state?.sigma ?? fresh.sigma,
        ...carried,
        lastPlayedAt: state?.lastPlayedAt ?? null,
        updatedAt: state?.updatedAt ?? null,
      })
      if (!state && configuration)
        queries.push(
          db.insert(publicRatingSeeds).values({
            seasonId: season.id,
            playerId,
            mode: scope,
            ...(engineScope
              ? combinedNewPlayerSeedFields(scope, outcomes!.get(playerId)!.before.global, sharedMode, placement)
              : {
                  ...newPlayerSeedFields(playerId, scope, ratingPolicy),
                  ...(outcomes ? { engineState: outcomes.get(playerId)!.before.mode } : {}),
                }),
            effectiveAt: acceptedAt,
            formulaVersion: configuration.formulaVersion,
            calibrationVersion: configuration.calibrationVersion,
            evidence: carried,
          }),
        )
    }

    // Every participant's RP just before this game, so each mode event can name its strongest opponent.
    const settleBefore = (playerId: string) => {
      const state = states.find(row => row.playerId === playerId && row.mode === scope)
      if (engineScope) return { rating: outcomes!.get(playerId)!.rating(scope, 'before'), state: null, delta: 0 }
      return settlePublicRatingBeforeGame({
        storedRating: state?.publicRating ?? PUBLIC_RATING_START,
        decay: state?.publicDecay,
        at: decayAt,
        policy: decayPolicy,
        seasonStartsAt: season.startsAt,
      })
    }
    const gameFacts =
      scope !== 'global' && configuration
        ? rankGameFacts(evidenceRows, new Map(ids.map(playerId => [playerId, settleBefore(playerId).rating])))
        : null

    const computed = collectRatingScopeUpdates({
      ratingPolicy,
      scope,
      match,
      gameMode: context.mode,
      permanentAlly: context.permanentAlly,
      participantRows: participants,
      existingRatingsByPlayerId: summaries,
      evidenceByPlayerId,
      now: acceptedAt,
      precomputedUpdates: engineScope
        ? participants.map(({ playerId }) => {
            const outcome = outcomes!.get(playerId)!
            return { playerId, before: outcome.columns(scope, 'before'), after: outcome.columns(scope, 'after') }
          })
        : undefined,
      collect({ summary, event, rawAfterMu }) {
        const state = states.find(row => row.playerId === summary.playerId && row.mode === scope)
        const decay = settleBefore(summary.playerId)
        const before = decay.rating
        const outcome = outcomes?.get(summary.playerId)
        // Combined rows count effective games over the replayed seasons only, as the rank minimums do.
        if (outcome && engineScope) summary.effectiveGames = outcome.engineState(scope).e
        const transition =
          outcome && engineScope
            ? { before, after: outcome.rating(scope, 'after') }
            : configuration
              ? calculatePublicRatingTransition({
                  formulaVersion: configuration.formulaVersion,
                  priorRating: before,
                  hiddenMuBefore: event.ratingBeforeMu,
                  hiddenMuAfterRaw: rawAfterMu,
                  hiddenSigmaBefore: event.ratingBeforeSigma,
                  targetRating: offsetPublicRatingTarget(
                    summary.mu - 0.75 * summary.sigma,
                    configuration.calibration,
                    configuration.publicRatingOffset,
                  ),
                  sourceWeight: match.isOld ? 0.5 : 1,
                })
              : null
        const facts = gameFacts?.get(summary.playerId)
        const seasonGames = (state?.seasonGames ?? 0) + 1
        const proof =
          !combinedSeason && transition && facts
            ? summarizeRankProof(
                [
                  ...(recentGames.get(rankProofKey(summary.playerId, scope)) ?? []),
                  { won: (event.winsDelta ?? 0) > 0, teamSize: facts.teamSize, opponentRating: facts.opponentRating },
                ],
                seasonGames,
              )
            : null
        const row = {
          seasonId: season.id,
          playerId: summary.playerId,
          mode: scope,
          mu: summary.mu,
          sigma: summary.sigma,
          publicRating: transition?.after ?? null,
          publicDecay:
            transition && decayPolicy
              ? recordPublicRatingDecayGame(
                  transition.after,
                  decay.state,
                  decayAt,
                  decayPolicy,
                  !match.isOld && season.active,
                )
              : null,
          managedTier: state?.managedTier ?? null,
          seasonGames,
          seasonWins: (state?.seasonWins ?? 0) + (event.winsDelta ?? 0),
          evidence: Object.fromEntries(evidenceKeys.map(key => [key, summary[key]])),
          lastPlayedAt: summary.lastPlayedAt,
          revision: (state?.revision ?? 0) + 1,
          updatedAt: now,
          // Left out on other rows so their statements keep the shape the replay tools expect.
          ...(outcome ? { engineState: outcome.engineState(scope) } : {}),
        }
        if (season.active && transition) {
          checkpoints.push({
            matchId: match.id,
            summary: {
              ...summary,
              publicRating: row.publicRating!,
              publicDecay: row.publicDecay,
              seasonGames: row.seasonGames,
              seasonWins: row.seasonWins,
              ...(outcome ? { engineState: outcome.engineState(scope) } : {}),
            },
          })
          if (!outcome)
            divisionRatings.push({ ...summary, publicRating: row.publicRating, publicDecay: row.publicDecay, proof })
          else if (scope === 'global')
            combinedDivisions.push({ playerId: summary.playerId, global: outcome.after.global, seasonGames })
        }
        queries.push(
          db
            .insert(seasonRatingStates)
            .values(row)
            .onConflictDoUpdate({
              target: [seasonRatingStates.seasonId, seasonRatingStates.playerId, seasonRatingStates.mode],
              set: row,
            }),
        )
        if (proof)
          queries.push(
            db
              .insert(seasonRankProofs)
              .values({ seasonId: season.id, playerId: summary.playerId, mode: scope, ...rankProofColumns(proof) })
              .onConflictDoUpdate({
                target: [seasonRankProofs.seasonId, seasonRankProofs.playerId, seasonRankProofs.mode],
                set: rankProofColumns(proof),
              }),
          )
        if (season.active)
          queries.push(
            db
              .insert(playerRatings)
              .values({
                ...summary,
                publicRating: row.publicRating,
                publicDecay: row.publicDecay,
              })
              .onConflictDoUpdate({
                target: [playerRatings.playerId, playerRatings.mode],
                set: {
                  ...summary,
                  publicRating: row.publicRating,
                  publicDecay: row.publicDecay,
                },
              }),
          )
        queries.push(
          db.insert(playerRatingEvents).values({
            ...event,
            ...(facts ? { teamSize: facts.teamSize, opponentRating: facts.opponentRating } : {}),
            seasonId: season.id,
            publicSequence: transition
              ? sql`(select ${seasonMatchReports.sequence} from ${seasonMatchReports} where ${seasonMatchReports.matchId} = ${match.id})`
              : null,
            publicRatingBefore: transition?.before ?? null,
            publicRatingAfter: transition?.after ?? null,
            publicDecayBefore: decay.state,
            publicDecayAfter: row.publicDecay,
            publicDecayDelta: decay.delta,
            publicFormulaVersion: configuration?.formulaVersion ?? null,
            publicCalibrationVersion: configuration?.calibrationVersion ?? null,
          }),
        )
        if (scope !== 'global')
          queries.push(
            db
              .update(matchParticipants)
              .set({
                ratingBeforeMu: event.ratingBeforeMu,
                ratingBeforeSigma: event.ratingBeforeSigma,
                ratingAfterMu: event.ratingAfterMu,
                ratingAfterSigma: event.ratingAfterSigma,
              })
              .where(and(eq(matchParticipants.matchId, match.id), eq(matchParticipants.playerId, summary.playerId))),
          )
      },
    })
    if (typeof computed === 'string') throw new Error(computed)
  }
  if (outcomes)
    queries.push(
      ...otherModeRatingQueries(db, { seasonId: season.id, active: season.active, now, outcomes, states, otherModes }),
    )
  if (season.active && season.ratingSystem === 'rp') {
    if (checkpoints.length) queries.push(writeRatingCheckpoints(db, season.id, checkpoints))
    // Red Death changes nothing the combined rank reads, so its reports leave divisions alone.
    if (!combinedSeason || outcomes) {
      const division = await prepareAtomicDivisionUpdates(db, {
        seasonId: season.id,
        now,
        ratings: divisionRatings,
        ...(outcomes ? { combined: combinedDivisions } : {}),
      })
      queries.unshift(...division.guards)
      queries.push(...division.updates)
    }
  }
  if (queries.length > 400) throw new Error('Season report exceeds the online statement limit.')
  return { queries, acceptedAt, late: !season.active, idempotent: false }
}

type SeasonStateRow = typeof seasonRatingStates.$inferSelect

interface CombinedPlayerOutcome {
  before: { global: SeasonGlobalState; mode: SeasonModeState }
  after: SeasonOutcome
  columns(scope: string, when: 'before' | 'after'): { mu: number; sigma: number }
  rating(scope: string, when: 'before' | 'after'): number
  engineState(scope: string): SeasonGlobalState | SeasonModeState
}

/** Runs the combined rating for one report from the saved engine states, or the priors for new rows. */
function combinedOutcomes(input: {
  placement: boolean
  sharedMode: boolean
  mode: (typeof COMBINED_RATING_MODES)[number]
  day: number
  imported: boolean
  participants: ParticipantRow[]
  states: SeasonStateRow[]
}): Map<string, CombinedPlayerOutcome> {
  const before = new Map(
    input.participants.map(({ playerId }) => {
      const find = (mode: string) => input.states.find(row => row.playerId === playerId && row.mode === mode)
      const global = find('global')
      const mode = find(input.mode)
      if (mode && !global) throw new Error('Season state is missing for an existing rating chain.')
      return [
        playerId,
        {
          global: input.placement
            ? global
              ? readPlacementState(global.engineState)
              : placementPrior()
            : global
              ? readGlobalEngineState(global.engineState)
              : combinedGlobalPrior(),
          mode: input.placement
            ? mode
              ? readPlacementState(mode.engineState)
              : placementPrior()
            : mode
              ? readModeEngineState(mode.engineState, input.sharedMode)
              : input.sharedMode
                ? sharedModePrior()
                : combinedModePrior(),
        },
      ] as const
    }),
  )
  const results = applyRatedReport(
    {
      mode: input.mode,
      day: input.day,
      imported: input.imported,
      players: input.participants.map(({ playerId, placement }) => ({
        playerId,
        placement: placement!,
        ...before.get(playerId)!,
      })),
    },
    input.sharedMode,
    input.placement,
  )
  return new Map(
    results.map(after => {
      const prior = before.get(after.playerId)!
      const pick = (when: 'before' | 'after') => (when === 'before' ? prior : after)
      const columns = (scope: string, when: 'before' | 'after') => {
        const state = pick(when)
        return scope === 'global' ? globalStateColumns(state.global) : modeStateColumns(state.global, state.mode)
      }
      return [
        after.playerId,
        {
          before: prior,
          after,
          columns,
          rating: (scope: string, when: 'before' | 'after') => columns(scope, when).publicRating,
          engineState: (scope: string) => (scope === 'global' ? after.global : after.mode),
        },
      ] as const
    }),
  )
}

/**
 * Mode RP is the hybrid base plus the mode's deviation, so every other mode a player has a row in moves with the base.
 * One guard and one statement per table keep a full lobby inside the batch limit.
 */
function otherModeRatingQueries(
  db: Database,
  input: {
    seasonId: string
    active: boolean
    now: number
    outcomes: Map<string, CombinedPlayerOutcome>
    states: SeasonStateRow[]
    otherModes: readonly string[]
  },
): DbBatchItem[] {
  const changes = input.states.flatMap(row => {
    const outcome = input.outcomes.get(row.playerId)
    if (!outcome || !input.otherModes.includes(row.mode)) return []
    const rating = modeStateColumns(outcome.after.global, readModeEngineState(row.engineState)).publicRating
    return rating === row.publicRating ? [] : [{ p: row.playerId, m: row.mode, r: rating, v: row.revision }]
  })
  if (!changes.length) return []
  const payload = JSON.stringify(changes)
  const matchesRow = (table: string) =>
    sql.raw(`json_extract(e.value,'$.p')=${table}.player_id and json_extract(e.value,'$.m')=${table}.mode`)
  const queries: DbBatchItem[] = [
    seasonSourceGuard(
      db,
      sql`not exists(select 1 from json_each(${payload}) e left join season_rating_states s
      on s.season_id=${input.seasonId} and s.player_id=json_extract(e.value,'$.p') and s.mode=json_extract(e.value,'$.m')
      where s.revision is not json_extract(e.value,'$.v'))`,
    ),
    db
      .update(seasonRatingStates)
      .set({
        publicRating: sql`(select json_extract(e.value,'$.r') from json_each(${payload}) e where ${matchesRow('season_rating_states')})`,
        revision: sql`${seasonRatingStates.revision}+1`,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(seasonRatingStates.seasonId, input.seasonId),
          sql`exists(select 1 from json_each(${payload}) e where ${matchesRow('season_rating_states')})`,
        ),
      ),
  ]
  if (input.active)
    queries.push(
      db
        .update(playerRatings)
        .set({
          publicRating: sql`(select json_extract(e.value,'$.r') from json_each(${payload}) e where ${matchesRow('player_ratings')})`,
        })
        .where(sql`exists(select 1 from json_each(${payload}) e where ${matchesRow('player_ratings')})`),
    )
  return queries
}
