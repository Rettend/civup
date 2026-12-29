import type { Env } from '../../env.ts'
import type { LobbyState } from '../lobby/index.ts'
import type { MatchReporterIdentity, ReportResult } from './types.ts'
import type { Database } from '@civup/db'
import { and, eq, isNull } from 'drizzle-orm'
import { heldMatchReports } from '@civup/db'
import { requestPendingRankDelivery } from '../../maintenance/maintenance-client.ts'
import { queueSessionReportedDiscordSync } from '../../session-runtime/session-do-client.ts'
import { markResultLeaderboardsChanged } from '../leaderboard/message.ts'
import { refreshPlayerSummariesForMatch } from '../player-summary/projection.ts'
import { refreshTournamentLeaderboard } from '../tournament/index.ts'
import { getStoredGameModeContext } from './draft-data.ts'
import { syncReportedMatchDiscordMessages } from './report-discord.ts'
import { releaseReportedMatchProcessingClaim } from './report.ts'

export async function publishReportedMatch(
  env: Env['Bindings'],
  db: Database,
  kv: KVNamespace,
  result: Exclude<ReportResult, { error: string }>,
  lobby: LobbyState | null,
  reporter: MatchReporterIdentity,
  draining?: typeof heldMatchReports.$inferSelect,
) {
  const { match, participants, reportClaim, tournamentLinked, historicalSeason, held, idempotent } = result
  const matchId = match.id
  if (held && idempotent) return
  const context = getStoredGameModeContext(match.gameMode, match.draftData)
  let errors: string[] = []
  let pending: typeof heldMatchReports.$inferSelect | undefined
  try {
    if (!context) throw new Error(`Unknown game mode for match ${matchId}`)
    if (held) {
      // Don't let an in-flight pending edit overwrite a final result during reopening.
      ;[pending] = await db
        .update(heldMatchReports)
        .set({ lastAttemptAt: Date.now() })
        .where(
          and(
            eq(heldMatchReports.matchId, matchId),
            eq(heldMatchReports.attempts, 0),
            isNull(heldMatchReports.lastAttemptAt),
          ),
        )
        .returning()
      if (!pending) return
    }
    const sync = await syncReportedMatchDiscordMessages({
      db,
      kv,
      token: env.DISCORD_TOKEN,
      matchId,
      reportedMode: context.mode,
      reportedRedDeath: context.redDeath,
      reportedCivBlitz: context.civBlitz,
      participants,
      matchDraftData: match.draftData,
      lobby:
        !draining && idempotent && lobby?.channelId && !['open', 'drafting', 'active'].includes(lobby.status)
          ? null
          : lobby,
      sessionNamespace: env.SessionDO,
      reporter: idempotent ? null : reporter,
      archivePolicy: idempotent || draining ? 'if-missing' : 'always',
      archiveChannelType: tournamentLinked ? 'tournament-archive' : 'archive',
      pending: held,
      heldReport: pending ?? draining,
    })
    errors = sync.errors
  } catch (error) {
    console.error('Failed to sync reported Discord messages', { matchId }, error)
    errors = ['Discord result update failed']
  } finally {
    if (pending) {
      await db
        .update(heldMatchReports)
        .set({ lastAttemptAt: null })
        .where(and(eq(heldMatchReports.id, pending.id), eq(heldMatchReports.attempts, pending.attempts)))
        .catch(error => console.error('[held-report] pending edit cleanup failed', { matchId }, error))
    }
    if (reportClaim) {
      await releaseReportedMatchProcessingClaim(env.SessionDO, reportClaim).catch(error => {
        console.error(`Failed to release report claim for match ${matchId}:`, error)
      })
    }
  }
  if (held || !context) return
  if (errors.length && !draining) {
    await queueSessionReportedDiscordSync(env.SessionDO, matchId, { matchId, reason: errors.join('; ') }).catch(
      error => {
        console.error(`[match-report] failed to queue reported Discord repair for ${matchId}:`, error)
      },
    )
  }
  await refreshPlayerSummariesForMatch(db, matchId).catch(error => {
    console.error(`Failed to refresh player summaries after report ${matchId}:`, error)
    if (draining) throw error
  })
  if (tournamentLinked) {
    await refreshTournamentLeaderboard(db, kv, env.DISCORD_TOKEN).catch(error => {
      console.error(`Failed to refresh tournament leaderboard after report ${matchId}:`, error)
    })
  } else if (!historicalSeason) {
    await markResultLeaderboardsChanged(db, kv, `activity-report:${matchId}`, context).catch(error => {
      console.error(`Failed to mark leaderboards dirty after match ${matchId}:`, error)
      if (draining) throw error
    })
    await requestPendingRankDelivery(env.MaintenanceDO)
  }
  if (errors.length && draining) throw new Error('Discord result update failed')
}
