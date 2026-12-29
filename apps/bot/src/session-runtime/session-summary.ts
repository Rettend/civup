import type { SessionRecord } from './session-record.ts'
import type { SessionSummary } from '@civup/session'

export function buildSessionSummary(
  record: Pick<
    SessionRecord,
    | 'id'
    | 'matchId'
    | 'phase'
    | 'mode'
    | 'hostId'
    | 'version'
    | 'roster'
    | 'config'
    | 'createdAt'
    | 'updatedAt'
    | 'scoutingEnabled'
  >,
): SessionSummary {
  // A draft already in progress during an upgrade must not gain scouting.
  const scoutingEnabled = record.scoutingEnabled ?? (record.phase === 'open' ? undefined : false)
  return {
    sessionId: record.id,
    matchId: record.matchId,
    phase: record.phase,
    mode: record.mode,
    hostId: record.hostId,
    version: record.version,
    participantCount: record.roster.slots.filter(Boolean).length,
    targetSize: record.roster.slots.length,
    closed: record.config.closed === true,
    ...(scoutingEnabled === undefined ? {} : { scoutingEnabled }),
    ...(record.config.gameSettings ? { gameSettings: record.config.gameSettings } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}
