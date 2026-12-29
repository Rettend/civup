import type { DbBatchItem } from '../db/batch.ts'
import type { SeasonGlobalState } from '../season/combined-state.ts'
import type { Database } from '@civup/db'
import type { OverallModeStanding, PUBLIC_RATING_BANDS, PublicRatingDecayState, RankProof } from '@civup/rating'
import { and, eq, sql } from 'drizzle-orm'
import {
  divisionRankPolicies,
  divisionRankSources,
  divisionRankStates,
  playerRatings,
  seasonPeakDivisionRanks,
  seasonPeakRanks,
} from '@civup/db'
import { nextPublicRatingDisplayChangeAt, resolveOverallRank } from '@civup/rating'
import { inJson as inArray } from '../db/in-json.ts'
import { seasonRank } from '../season/combined-state.ts'
import { projectPublicRatingDecay } from '../season/decay.ts'
import { seasonSourceGuard } from '../season/report.ts'
import { loadRankProofs, rankProofKey } from './rank-proof.ts'

// Leave room for all five modes and their JSON-escaped decay states in each statement.
const DIVISION_GUARD_PLAYERS = 50

export interface DivisionRatingInput {
  playerId: string
  mode: string
  publicRating: number | null
  publicDecay?: PublicRatingDecayState | null
  effectiveGames: number
  /**
   * The mode's recent-wins proof from the writer's own changes. Left out, the proof stored for the season is used.
   * Null means the player has no season games in the mode.
   */
  proof?: RankProof | null
}

/** A player's global state under the combined rank, after the writer's own changes. */
export interface CombinedDivisionInput {
  playerId: string
  global: SeasonGlobalState
  /** Games this season. A player with none keeps their saved division. */
  seasonGames: number
}

interface DivisionResult {
  policyVersion: string
  band: (typeof PUBLIC_RATING_BANDS)[number] | null
  sourceMode: string | null
  overallRating?: number | null
  ratingChangeAt?: number | null
}

/**
 * Guards precede rating writes; updates follow them in the SAME D1 batch. No external writes.
 * With `combined`, the overall division comes from the combined rank of those players only and `ratings` is unused.
 */
export async function prepareAtomicDivisionUpdates(
  db: Database,
  input: { seasonId: string; now: number; ratings: DivisionRatingInput[]; combined?: readonly CombinedDivisionInput[] },
): Promise<{ guards: DbBatchItem[]; updates: DbBatchItem[] }> {
  const policies = await db
    .select()
    .from(divisionRankPolicies)
    .where(and(eq(divisionRankPolicies.seasonId, input.seasonId), eq(divisionRankPolicies.phase, 'active')))
  const combined = input.combined?.filter(row => row.seasonGames > 0)
  if (!policies.length || !(combined ?? input.ratings).length) return { guards: [], updates: [] }
  const ids = [...new Set((combined ?? input.ratings).map(row => row.playerId))]
  const guards: DbBatchItem[] = [],
    updates: DbBatchItem[] = []
  const sources = await db.select().from(divisionRankSources).where(inArray(divisionRankSources.playerId, ids))
  const resultFor = combined
    ? (id: string): DivisionResult => ({
        ...seasonRank(combined.find(row => row.playerId === id)!.global),
        ratingChangeAt: null,
      })
    : await prepareBestModeResults(db, input, ids, guards)
  for (const policy of policies) {
    const stored = JSON.parse(policy.configJson) as {
      preparation: { roleIdsByMinimum: Record<string, string>; unrankedRoleId: string }
    }
    const states = await db
      .select()
      .from(divisionRankStates)
      .where(and(eq(divisionRankStates.guildId, policy.guildId), inArray(divisionRankStates.playerId, ids)))
    guards.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from division_rank_policies where guild_id=${policy.guildId} and version=${policy.version} and phase='active' and config_json=${policy.configJson})`,
      ),
    )
    for (const id of ids) {
      const state = states.find(row => row.playerId === id)
      const revision = sources.find(row => row.playerId === id)?.revision ?? 0
      guards.push(
        seasonSourceGuard(
          db,
          sql`coalesce((select revision from division_rank_sources where player_id=${id}),0)=${revision}
        and (select result_json from division_rank_states where guild_id=${policy.guildId} and player_id=${id}) is ${state?.resultJson ?? null}`,
        ),
      )
      const result = resultFor(id)
      const desiredRoleId = result.band
        ? stored.preparation.roleIdsByMinimum[result.band.minimum]
        : stored.preparation.unrankedRoleId
      if (!desiredRoleId) throw new Error('Overall division role mapping is incomplete.')
      updates.push(
        ...divisionStateWrites(db, {
          seasonId: input.seasonId,
          now: input.now,
          guildId: policy.guildId,
          id,
          state,
          result,
          desiredRoleId,
        }),
      )
    }
    updates.push(
      db
        .update(divisionRankPolicies)
        .set({ projectionRevision: sql`${divisionRankPolicies.projectionRevision}+1` })
        .where(eq(divisionRankPolicies.guildId, policy.guildId)),
    )
  }
  return { guards, updates }
}

/** Best-mode results with recent wins, guarding every mode row the result reads. */
async function prepareBestModeResults(
  db: Database,
  input: { seasonId: string; now: number; ratings: DivisionRatingInput[] },
  ids: string[],
  guards: DbBatchItem[],
): Promise<(id: string) => DivisionResult> {
  const live = await db.select().from(playerRatings).where(inArray(playerRatings.playerId, ids))
  const overlays = new Map(input.ratings.map(row => [`${row.playerId}:${row.mode}`, row]))
  const storedProofs = await loadRankProofs(db, input.seasonId, ids)
  const combined: DivisionRatingInput[] = live.map(row => overlays.get(`${row.playerId}:${row.mode}`) ?? row)
  for (const row of input.ratings)
    if (!live.some(old => old.playerId === row.playerId && old.mode === row.mode)) combined.push(row)
  const projected = await projectPublicRatingDecay(db, combined, input.now)
  // Guard all other-mode inputs too, including missing rows, against concurrent reports.
  const liveByPlayer = Map.groupBy(live, row => row.playerId)
  for (let offset = 0; offset < ids.length; offset += DIVISION_GUARD_PLAYERS) {
    const players = ids.slice(offset, offset + DIVISION_GUARD_PLAYERS)
    const rows = players.flatMap(id => liveByPlayer.get(id) ?? [])
    const expected = JSON.stringify(
      rows.map(row => ({
        playerId: row.playerId,
        mode: row.mode,
        rating: row.publicRating,
        decay: row.publicDecay ? JSON.stringify(row.publicDecay) : null,
        games: row.effectiveGames,
      })),
    )
    guards.push(
      seasonSourceGuard(
        db,
        sql`(select count(*) from player_ratings where player_id in (select value from json_each(${JSON.stringify(players)}))) = ${rows.length}
    and not exists(select 1 from json_each(${expected}) e left join player_ratings r on r.player_id=json_extract(e.value,'$.playerId') and r.mode=json_extract(e.value,'$.mode')
    where r.player_id is null or r.public_rating is not json_extract(e.value,'$.rating')
      or r.public_decay is not json_extract(e.value,'$.decay') or r.effective_games is not json_extract(e.value,'$.games'))`,
      ),
    )
  }
  return (id: string) => {
    const own = projected.filter(row => row.playerId === id)
    const modes: OverallModeStanding[] = own.flatMap<OverallModeStanding>(row =>
      row.publicRating != null &&
      (row.mode === 'duel' || row.mode === 'duo' || row.mode === 'squad' || row.mode === 'ffa')
        ? [
            {
              mode: row.mode,
              rating: row.publicRating,
              effectiveGames: row.effectiveGames,
              proof: (row.proof !== undefined ? row.proof : storedProofs.get(rankProofKey(id, row.mode))) ?? null,
            },
          ]
        : [],
    )
    const result: DivisionResult = resolveOverallRank({ modes })
    if (result.overallRating != null) {
      const times = own
        .filter(row => row.mode !== 'global' && row.publicRating != null)
        .flatMap(row => nextPublicRatingDisplayChangeAt(row.publicRating!, row.publicDecay, input.now) ?? [])
      result.ratingChangeAt = times.length ? Math.min(...times) : null
    }
    return result
  }
}

function divisionStateWrites(
  db: Database,
  input: {
    seasonId: string
    now: number
    guildId: string
    id: string
    state: typeof divisionRankStates.$inferSelect | undefined
    result: DivisionResult
    desiredRoleId: string
  },
): DbBatchItem[] {
  const { id, state, result, desiredRoleId } = input
  const updates: DbBatchItem[] = [
    db
      .insert(divisionRankStates)
      .values({
        guildId: input.guildId,
        playerId: id,
        sourceRevision: sql`coalesce((select revision from division_rank_sources where player_id=${id}),0)`,
        resultJson: JSON.stringify({ playerId: id, ...result }),
        nextCheckAt: result.ratingChangeAt ?? null,
        desiredRoleId,
        pending: state?.appliedRoleId !== desiredRoleId,
        projectionPending: true,
        appliedRoleId: state?.appliedRoleId ?? null,
      })
      .onConflictDoUpdate({
        target: [divisionRankStates.guildId, divisionRankStates.playerId],
        set: {
          sourceRevision: sql`coalesce((select revision from division_rank_sources where player_id=${id}),0)`,
          resultJson: JSON.stringify({ playerId: id, ...result }),
          nextCheckAt: result.ratingChangeAt ?? null,
          desiredRoleId,
          // The saved applied role cannot prove drift or partial delivery was repaired.
          pending: sql`${divisionRankStates.pending} or (${divisionRankStates.appliedRoleId} is not ${desiredRoleId})`,
          projectionPending: true,
          retryAt: 0,
          lastError: null,
        },
      }),
  ]
  // Peaks only rise, so a peak saved earlier in the season is never lowered.
  if (result.band)
    updates.push(
      db
        .insert(seasonPeakDivisionRanks)
        .values({ seasonId: input.seasonId, playerId: id, minimum: result.band.minimum, achievedAt: input.now })
        .onConflictDoUpdate({
          target: [seasonPeakDivisionRanks.seasonId, seasonPeakDivisionRanks.playerId],
          set: { minimum: result.band.minimum, achievedAt: input.now },
          setWhere: sql`${seasonPeakDivisionRanks.minimum}<${result.band.minimum}`,
        }),
      db
        .insert(seasonPeakRanks)
        .values({
          seasonId: input.seasonId,
          playerId: id,
          tier: result.band.tier,
          sourceMode: result.sourceMode,
          achievedAt: input.now,
        })
        .onConflictDoUpdate({
          target: [seasonPeakRanks.seasonId, seasonPeakRanks.playerId],
          set: { tier: result.band.tier, sourceMode: result.sourceMode, achievedAt: input.now },
          setWhere: sql`cast(substr(${seasonPeakRanks.tier},5) as integer)>${Number(result.band.tier.slice(4))}`,
        }),
    )
  return updates
}
