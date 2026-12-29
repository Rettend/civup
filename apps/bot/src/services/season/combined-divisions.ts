import type { DbBatchItem } from '../db/batch.ts'
import type { SeasonGlobalState } from './combined-state.ts'
import type { Database } from '@civup/db'
import { and, eq, sql } from 'drizzle-orm'
import {
  divisionRankPolicies,
  divisionRankSources,
  divisionRankStates,
  seasonOpeningDivisions,
  seasonPeakDivisionRanks,
  seasonPeakRanks,
} from '@civup/db'
import { PUBLIC_RATING_BANDS } from '@civup/rating'
import { inJson as inArray } from '../db/in-json.ts'
import { seasonRank } from './combined-state.ts'
import { seasonSourceGuard } from './report.ts'

export interface CombinedDivisionInput {
  playerId: string
  /** The player's global engine state. Only players with games this season belong here. */
  restoreOpening?: boolean
  global: SeasonGlobalState
  /** Best division index reached this season and when, from a replay. Left out, the current division counts. */
  peak?: { index: number; achievedAt: number } | null
}

/**
 * Saved overall division and season peak for each player, from the combined rank. Players with no games this
 * season are left out by the caller and keep their saved division. Peaks only ever rise.
 */
export async function prepareCombinedDivisionUpdates(
  db: Database,
  input: { seasonId: string; now: number; players: CombinedDivisionInput[] },
): Promise<{ guards: DbBatchItem[]; updates: DbBatchItem[] }> {
  const policies = await db
    .select()
    .from(divisionRankPolicies)
    .where(and(eq(divisionRankPolicies.seasonId, input.seasonId), eq(divisionRankPolicies.phase, 'active')))
  if (!policies.length || !input.players.length) return { guards: [], updates: [] }
  const ids = input.players.map(row => row.playerId)
  if (new Set(ids).size !== ids.length) throw new Error('A player appears twice in the division update.')
  const sources = new Map<string, number>()
  for (let offset = 0; offset < ids.length; offset += 400)
    for (const row of await db
      .select()
      .from(divisionRankSources)
      .where(inArray(divisionRankSources.playerId, ids.slice(offset, offset + 400))))
      sources.set(row.playerId, row.revision)
  const guards: DbBatchItem[] = []
  const updates: DbBatchItem[] = []
  for (const policy of policies) {
    const stored = JSON.parse(policy.configJson) as {
      preparation: { roleIdsByMinimum: Record<string, string>; unrankedRoleId: string }
    }
    const states = new Map<string, typeof divisionRankStates.$inferSelect>()
    for (let offset = 0; offset < ids.length; offset += 400)
      for (const row of await db
        .select()
        .from(divisionRankStates)
        .where(
          and(
            eq(divisionRankStates.guildId, policy.guildId),
            inArray(divisionRankStates.playerId, ids.slice(offset, offset + 400)),
          ),
        ))
        states.set(row.playerId, row)
    guards.push(
      seasonSourceGuard(
        db,
        sql`exists(select 1 from division_rank_policies where guild_id=${policy.guildId} and version=${policy.version} and phase='active' and config_json=${policy.configJson})`,
      ),
    )
    const returning = input.players.filter(player => player.restoreOpening).map(player => player.playerId)
    const openings = new Map(
      returning.length
        ? (
            await db
              .select()
              .from(seasonOpeningDivisions)
              .where(
                and(
                  eq(seasonOpeningDivisions.seasonId, input.seasonId),
                  eq(seasonOpeningDivisions.guildId, policy.guildId),
                  inArray(seasonOpeningDivisions.playerId, returning),
                ),
              )
          ).map(row => [row.playerId, row] as const)
        : [],
    )
    for (const player of input.players) {
      const id = player.playerId
      const state = states.get(id)
      const revision = sources.get(id) ?? 0
      guards.push(
        seasonSourceGuard(
          db,
          sql`coalesce((select revision from division_rank_sources where player_id=${id}),0)=${revision}
        and (select result_json from division_rank_states where guild_id=${policy.guildId} and player_id=${id}) is ${state?.resultJson ?? null}`,
        ),
      )
      const result = seasonRank(player.global)
      const opening = openings.get(id)
      const resultJson =
        opening?.resultJson ??
        JSON.stringify({
          playerId: id,
          ...result,
          ...(player.restoreOpening ? { band: null, overallRating: null } : {}),
          ratingChangeAt: null,
        })
      const desiredRoleId =
        opening?.desiredRoleId ??
        (result.band && !player.restoreOpening
          ? stored.preparation.roleIdsByMinimum[result.band.minimum]
          : stored.preparation.unrankedRoleId)
      if (!desiredRoleId) throw new Error('Overall division role mapping is incomplete.')
      updates.push(
        db
          .insert(divisionRankStates)
          .values({
            guildId: policy.guildId,
            playerId: id,
            sourceRevision: sql`coalesce((select revision from division_rank_sources where player_id=${id}),0)`,
            resultJson,
            nextCheckAt: null,
            desiredRoleId,
            pending: state?.appliedRoleId !== desiredRoleId,
            projectionPending: true,
            appliedRoleId: state?.appliedRoleId ?? null,
          })
          .onConflictDoUpdate({
            target: [divisionRankStates.guildId, divisionRankStates.playerId],
            set: {
              sourceRevision: sql`coalesce((select revision from division_rank_sources where player_id=${id}),0)`,
              resultJson,
              nextCheckAt: null,
              desiredRoleId,
              pending: sql`${divisionRankStates.pending} or (${divisionRankStates.appliedRoleId} is not ${desiredRoleId})`,
              projectionPending: true,
              retryAt: 0,
              lastError: null,
            },
          }),
      )
      if (player.restoreOpening) continue
      const current = result.band ? PUBLIC_RATING_BANDS.indexOf(result.band) : -1
      const peak =
        player.peak === undefined
          ? current >= 0
            ? { index: current, achievedAt: input.now }
            : null
          : player.peak && player.peak.index >= 0
            ? player.peak
            : null
      if (peak) {
        const band = PUBLIC_RATING_BANDS[peak.index]
        if (!band) throw new Error('A season peak has no division.')
        updates.push(
          db
            .insert(seasonPeakDivisionRanks)
            .values({ seasonId: input.seasonId, playerId: id, minimum: band.minimum, achievedAt: peak.achievedAt })
            .onConflictDoUpdate({
              target: [seasonPeakDivisionRanks.seasonId, seasonPeakDivisionRanks.playerId],
              set: { minimum: band.minimum, achievedAt: peak.achievedAt },
              setWhere: sql`${seasonPeakDivisionRanks.minimum}<${band.minimum}`,
            }),
          db
            .insert(seasonPeakRanks)
            .values({
              seasonId: input.seasonId,
              playerId: id,
              tier: band.tier,
              sourceMode: null,
              achievedAt: peak.achievedAt,
            })
            .onConflictDoUpdate({
              target: [seasonPeakRanks.seasonId, seasonPeakRanks.playerId],
              set: { tier: band.tier, sourceMode: null, achievedAt: peak.achievedAt },
              setWhere: sql`cast(substr(${seasonPeakRanks.tier},5) as integer)>${Number(band.tier.slice(4))}`,
            }),
        )
      }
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
