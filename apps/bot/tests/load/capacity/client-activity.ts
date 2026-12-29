import type { DailyUsage } from './model.ts'

/** Synthetic sensitivity input, not observed game length or player behavior. */
export const CLIENT_ACTIVITY_SCENARIO = {
  selectedRetentionMinutes: 240,
  foregroundMinutes: 120,
  transport: 'activity-proxy' as 'activity-proxy' | 'native',
}

export function clientActivityUsage(
  viewers: number,
  players: number,
  scenario: typeof CLIENT_ACTIVITY_SCENARIO = CLIENT_ACTIVITY_SCENARIO,
) {
  for (const value of [viewers, players, scenario.selectedRetentionMinutes, scenario.foregroundMinutes])
    if (!Number.isFinite(value) || value < 0) throw new Error('Expected nonnegative finite scenario inputs')
  if (!Number.isInteger(viewers) || !Number.isInteger(players) || players > viewers)
    throw new Error('Expected whole viewer/player counts, with players no greater than viewers')
  if (scenario.foregroundMinutes > scenario.selectedRetentionMinutes)
    throw new Error('Foreground time must fit within selected retention')
  // One immediate foreground update, then every 60s strictly before the interval ends.
  // No extra context/focus changes, retries or background leave are assumed.
  // Retaining settled active-game sockets adds no heartbeat/alarm; the client's
  // one-second watchdog is local. Only the existing SocialRuntime cadence adds traffic here.
  const ticksPerViewer = Math.ceil(scenario.foregroundMinutes)
  const ticks = viewers * ticksPerViewer
  const recordReads = players * ticksPerViewer
  const botWorkerRequests = ticks * 2 // presence POST + inbox/counts GET
  const activityWorkerRequests = scenario.transport === 'activity-proxy' ? botWorkerRequests : 0
  const usage: DailyUsage = {
    workersRequests: botWorkerRequests + activityWorkerRequests,
    botWorkerRequests,
    activityWorkerRequests,
    // Warm social profiles, empty inbox: two registerSocialActor lookups and
    // two count aggregates per tick. SQLite returned-row accounting, not D1 scan telemetry.
    d1RowsRead: ticks * 4,
    d1RowsWritten: ticks, // touchSocialPresence, 60s apart
    doSqliteRowsRead: recordReads, // one canonical /record read for each selected participant
    doSqliteRowsWritten: 0,
    kvReads: 0,
    kvWrites: 0,
    kvDeletes: 0,
    kvLists: 0,
    doRequests: recordReads,
    doRequestsRaw: recordReads,
    doDurationGbSeconds: 0, // caller applies the same explicit event-duration scalar
  }
  return {
    socketSeconds: viewers * scenario.selectedRetentionMinutes * 60,
    ticks,
    recordReads,
    // Four D1 statements read per tick, plus one presence UPDATE.
    d1Statements: ticks * 5,
    usage,
  }
}
