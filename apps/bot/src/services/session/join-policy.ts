import type { SessionRecord } from '../../session-runtime/session-record.ts'
import type { StandaloneAdmissionInput } from '../../session-runtime/standalone-admission.ts'
import type { Database } from '@civup/db'
import { and, eq, isNotNull, or, sql } from 'drizzle-orm'
import { divisionRankPolicies, divisionRankSources, divisionRankStates, seasons } from '@civup/db'
import { isCompetitiveTier } from '@civup/game'
import { buildLobbyProjectionFromSessionRecord } from '../../session-runtime/session-record.ts'
import { eligibilityUnavailableResponse } from '../../session-runtime/standalone-admission-failure.ts'
import { getLobbyRankGateError } from '../lobby/rank-gate.ts'
import { divisionAssignment } from '../ranked/division-projection.ts'
import { loadHeldRanks } from '../ranked/player-ranks.ts'
import { resolveRankGuildId } from '../ranked/rank-source.ts'
import { readCachedRankedRoleDisplay } from '../ranked/role-display.ts'
import { emptyRankedRoleConfig, getRankedRoleConfig } from '../ranked/roles.ts'
import {
  getTournamentMatchBySessionId,
  updateTournamentMatchRoster,
  validateTournamentLobbyJoin,
} from '../tournament/index.ts'

export async function validateSessionJoin(
  db: Database,
  kv: KVNamespace,
  record: SessionRecord,
  actor: StandaloneAdmissionInput['actor'],
): Promise<Response | null> {
  if (record.roster.participants.some(member => member.playerId === actor.userId)) return null
  const lobby = buildLobbyProjectionFromSessionRecord(record)
  if (lobby.minRole || lobby.maxRole) {
    const rankGuildId = await resolveRankGuildId(db, kv, record.guildId)
    const config = rankGuildId ? await getRankedRoleConfig(kv, rankGuildId) : emptyRankedRoleConfig()
    let assigned: string | null
    if (config.divisionPolicy) {
      // Local and shared competitive results must meet the same freshness checks.
      // Discord/KV delivery may lag, but a present local row is not authoritative.
      const rows = await db
        .select({ state: divisionRankStates })
        .from(divisionRankStates)
        .innerJoin(divisionRankPolicies, eq(divisionRankPolicies.guildId, divisionRankStates.guildId))
        .innerJoin(seasons, eq(seasons.id, divisionRankPolicies.seasonId))
        .leftJoin(divisionRankSources, eq(divisionRankSources.playerId, divisionRankStates.playerId))
        .where(
          and(
            eq(divisionRankStates.playerId, actor.userId),
            eq(divisionRankPolicies.version, config.divisionPolicy.version),
            eq(divisionRankPolicies.phase, 'active'),
            // Ranks stay in place between seasons: with no season running, the latest ended season's ranks still count.
            or(
              eq(seasons.active, true),
              and(
                sql`not exists(select 1 from seasons running where running.active = 1)`,
                isNotNull(seasons.endsAt),
                sql`${seasons.seasonNumber} = (select max(latest.season_number) from seasons latest
                  where latest.rating_system = 'rp' and latest.public_reads_enabled = 1 and latest.ends_at is not null)`,
              ),
            ),
            eq(seasons.publicReadsEnabled, true),
            eq(seasons.ratingSystem, 'rp'),
            sql`${divisionRankStates.sourceRevision} = coalesce(${divisionRankSources.revision}, 0)`,
            isNotNull(divisionRankStates.resultJson),
            sql`json_extract(${divisionRankStates.resultJson}, '$.policyVersion') = ${config.divisionPolicy.version}`,
          ),
        )
      const tiers = new Set(
        rows.map(({ state }) => {
          const assignment = divisionAssignment(state)
          return assignment && !assignment.unranked ? assignment.tier : null
        }),
      )
      // Missing evidence is not a confirmed unranked result. Consider every
      // eligible candidate before accepting either a local or shared assignment.
      if (tiers.size !== 1 || [...tiers].some(tier => tier !== null && !isCompetitiveTier(tier)))
        return eligibilityUnavailableResponse('Could not check your rank right now. Try again shortly.')
      assigned = [...tiers][0] ?? null
    } else {
      const held = (await loadHeldRanks(db, kv, [actor.userId])).get(actor.userId)
      assigned = held && !held.unranked ? held.tier : null
    }
    const tier = assigned && isCompetitiveTier(assigned) ? assigned : null
    if (getLobbyRankGateError(lobby, config, tier)) {
      const display = rankGuildId ? await readCachedRankedRoleDisplay(kv, rankGuildId) : undefined
      return Response.json({ error: getLobbyRankGateError(lobby, config, tier, display) }, { status: 403 })
    }
  }
  const tournament = await validateTournamentLobbyJoin(db, lobby, {
    userId: actor.userId,
    displayName: actor.displayName ?? actor.userId,
    avatarUrl: actor.avatarUrl,
  })
  return tournament.ok ? null : Response.json({ error: tournament.error }, { status: 403 })
}

export async function synchronizeSessionJoinRoster(db: Database, record: SessionRecord): Promise<void> {
  if (!(await getTournamentMatchBySessionId(db, record.id))) return
  await updateTournamentMatchRoster(
    db,
    record.id,
    record.roster.participants.map(member => member.playerId),
  )
}
