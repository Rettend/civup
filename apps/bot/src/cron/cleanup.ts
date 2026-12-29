import type { Env } from '../env.ts'
import { createDb } from '@civup/db'
import {
  requestLeaderboardMaintenance,
  requestPlayerSummaryDrain,
  requestRankedRoleMaintenance,
} from '../maintenance/maintenance-client.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { pruneInactiveOpenLobbies } from '../services/lobby/index.ts'
import { ingestPendingAnalysis } from '../services/local-analysis.ts'
import { sendMatchVoiceEvent } from '../services/match-voice/client.ts'
import { matchVoiceGuildsWithWork } from '../services/match-voice/index.ts'
import { drainHeldReports } from '../services/match/held.ts'
import { pruneAbandonedMatches, sendOverdueHostReportReminders } from '../services/match/index.ts'
import { refreshHistoricalStandings } from '../services/season/standings.ts'
import { runSeasonLifecycleTick } from '../services/season/tick.ts'
import { resolveExpiredInboxActions, SOCIAL_INBOX_EXPIRY_BATCH_SIZE } from '../services/social/inbox.ts'
import { parseRecoveredAutosaveUploadMetadata } from '../services/uploads/metadata.ts'
import { recoverStaleAutosaveUploads } from '../services/uploads/multipart.ts'
import { factory } from '../setup.ts'

export const cron_cleanup = factory.cron(
  '0 * * * *', // every hour
  async c => {
    await Promise.all([
      c.env.AUTOSAVE_UPLOADS &&
        ingestPendingAnalysis(c.env.DB, c.env.AUTOSAVE_UPLOADS).catch(error => {
          console.error('[cron] Failed to process match analysis:', error)
        }),
      drainHeldReports(c.env).catch(error => {
        console.error('[cron] Failed to apply held reports:', error)
      }),
      runHourlyCleanup(c.env).catch(error => {
        console.error('[cron] Failed to clean up inactive sessions:', error)
      }),
      runHourlyRankedRoles(c.env).catch(error => {
        console.error('[cron] Failed to update queued ranked roles:', error)
      }),
      runHourlySeasonLifecycle(c.env).catch(error => {
        console.error('[cron] Failed to run the season check:', error)
      }),
    ])
  },
)

/** Ends the follow-up of a finished season, finalizes it once its reporting window closes, and starts a scheduled season. */
async function runHourlySeasonLifecycle(env: Env['Bindings']): Promise<void> {
  const tick = await runSeasonLifecycleTick(createDb(env.DB), {
    kv: getKvStore(env),
    token: env.DISCORD_TOKEN,
    guildId: env.ALLOWED_DISCORD_GUILD_ID,
    sessionNamespace: env.SessionDO,
  })
  if (tick.started || tick.endFollowUp || tick.finalization === 'finalized')
    await requestLeaderboardMaintenance(env.MaintenanceDO)
}

async function runHourlyCleanup(env: Env['Bindings']): Promise<void> {
  const kv = getKvStore(env)
  const db = createDb(env.DB)

  try {
    const uploadRecovery = await recoverStaleAutosaveUploads(env)
    await parseRecoveredAutosaveUploadMetadata(env, uploadRecovery.completed)
    if (uploadRecovery.cleaned > 0 || uploadRecovery.completed.length > 0 || uploadRecovery.pending > 0) {
      // eslint-disable-next-line no-console
      console.log(
        `[cron] Recovered ${uploadRecovery.cleaned} abandoned upload(s), completed ${uploadRecovery.completed.length}, pending ${uploadRecovery.pending}`,
      )
    }
  } catch (error) {
    console.error('[cron] Failed to recover saved-game uploads:', error)
  }

  const removed = await pruneInactiveOpenLobbies(kv, env.DISCORD_TOKEN, { db, sessionNamespace: env.SessionDO })
  const prunedMatches = await pruneAbandonedMatches(db, kv, { sessionNamespace: env.SessionDO })
  const reminderResult = await sendOverdueHostReportReminders(db, kv, env.DISCORD_TOKEN)

  if (removed.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`[cron] Pruned ${removed.length} inactive open lobbies`)
  }

  if (prunedMatches.removedMatchIds.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`[cron] Pruned ${prunedMatches.removedMatchIds.length} abandoned matches`)
  }

  if (prunedMatches.scrubbedMatchIds.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`[cron] Scrubbed ${prunedMatches.scrubbedMatchIds.length} unreported match(es)`)
  }

  if (prunedMatches.clearedLiveLobbyMatchIds.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`[cron] Cleared ${prunedMatches.clearedLiveLobbyMatchIds.length} inconsistent live lobby(s)`)
  }

  if (reminderResult.sentCount > 0) {
    // eslint-disable-next-line no-console
    console.log(`[cron] Sent ${reminderResult.sentCount} host report reminder DM(s)`)
  }
}

export const cron_match_voice = factory.cron(
  '*/5 * * * *', // every 5 minutes
  async c => {
    const namespace = c.env.MatchVoiceCoordinator
    if (!namespace) return
    try {
      // Each server's coordinator does the work; this also wakes one whose alarm was lost.
      for (const guildId of await matchVoiceGuildsWithWork(c.env.DB)) {
        try {
          await sendMatchVoiceEvent(namespace, guildId, { type: 'maintain' }, c.env.MATCH_VOICE_LOCATION_HINT)
        } catch (error) {
          console.error('[cron] Failed to clean up match voice channels', { guildId }, error)
        }
      }
    } catch (error) {
      console.error('[cron] Failed to clean up match voice channels:', error)
    }
  },
)

/**
 * Each drain request stops starting batches after 10 seconds and makes at most 800 D1 queries, so
 * the tick stays far inside the 15-minute cron limit.
 */
const PLAYER_SUMMARY_DRAIN_REQUESTS_PER_TICK = 6

export const cron_leaderboards = factory.cron(
  '*/15 * * * *', // every 15 minutes
  async c => {
    try {
      // At most 2,000 actions per tick; the expiry index resumes at the next oldest row.
      for (let batch = 0; batch < 4; batch++)
        if ((await resolveExpiredInboxActions(c.env.DB)) < SOCIAL_INBOX_EXPIRY_BATCH_SIZE) break
    } catch (error) {
      console.error('[cron] Failed to resolve expired inbox actions:', error)
    }
    try {
      await refreshHistoricalStandings(createDb(c.env.DB))
    } catch (error) {
      console.error('[cron] Failed to refresh historical standings:', error)
    }
    try {
      const result = await requestLeaderboardMaintenance(c.env.MaintenanceDO)
      if (result.refreshed) {
        // eslint-disable-next-line no-console
        console.log('[cron] Refreshed dirty leaderboards')
      }
    } catch (error) {
      console.error('[cron] Failed to refresh dirty leaderboards:', error)
    }
    try {
      // Each request is its own invocation with its own D1 query limit. Reports refresh their own
      // summaries, so this usually finds nothing; after the migration it works through the backfill.
      let processed = 0
      for (let request = 0; request < PLAYER_SUMMARY_DRAIN_REQUESTS_PER_TICK; request++) {
        const result = await requestPlayerSummaryDrain(c.env.MaintenanceDO)
        processed += result.processed
        if (!result.more) break
      }
      if (processed > 0) {
        // eslint-disable-next-line no-console
        console.log(`[cron] Refreshed player summaries for ${processed} match(es)`)
      }
    } catch (error) {
      console.error('[cron] Failed to refresh player summaries:', error)
    }
  },
)

async function runHourlyRankedRoles(env: Env['Bindings']): Promise<void> {
  const result = await requestRankedRoleMaintenance(env.MaintenanceDO, 'hourly')
  if (
    result.attemptedDiscordChanges > 0 ||
    result.appliedDiscordChanges > 0 ||
    result.pendingDiscordChanges > 0 ||
    result.pendingDivisionCalculations > 0 ||
    result.pendingDivisionProjections > 0 ||
    result.blockedGuilds.length > 0
  ) {
    // eslint-disable-next-line no-console
    console.log(
      `[cron] Attempted ${result.attemptedDiscordChanges} ranked role Discord member(s); applied ${result.appliedDiscordChanges} change(s); ${result.pendingDiscordChanges} pending; calculations ${result.pendingDivisionCalculations}, publications ${result.pendingDivisionProjections}, blocked guilds ${result.blockedGuilds.length}; ${result.elapsedMs}ms`,
    )
  }
}
