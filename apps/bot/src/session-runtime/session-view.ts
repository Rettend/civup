import type { SessionRecord } from './session-record.ts'
import type { SessionPublicPlayer, SessionStateSnapshot } from '@civup/session'
import { buildSessionSummary } from './session-summary.ts'

export function buildPublicPlayers(participants: SessionRecord['roster']['participants']): SessionPublicPlayer[] {
  return participants.map(member => ({
    playerId: member.playerId,
    displayName: member.displayName,
    avatarUrl: member.avatarUrl,
    slotIndex: member.slotIndex,
  }))
}

export function buildSessionStateSnapshot(record: SessionRecord): SessionStateSnapshot {
  return {
    terminalPending: record.terminalSync != null,
    session: buildSessionSummary(record),
    roster: buildPublicPlayers(record.roster.participants),
  }
}
