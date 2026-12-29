import type { ParticipantRow } from '../services/match/types.ts'
import type { AutomaticResultCommand } from './automatic-results.ts'
import type { SessionRecord } from './session-record.ts'
import type { AutomaticMatchResultRequest } from '@civup/session/game-results'
import { currentAttempt, gameCaptureContext } from '../services/game-archive.ts'
import { normalizeAutomaticPlacements } from './automatic-result-normalization.ts'

/** Invoke only inside the same SessionDO queue that approves/replaces archive attempts. */
export async function admitAutomaticArchiveResult(
  db: D1Database,
  command: Omit<AutomaticResultCommand, 'result'>,
  input: AutomaticMatchResultRequest,
  record: SessionRecord,
  participants: ParticipantRow[],
): Promise<{ placements: Record<string, 1 | 2> } | { error: string }> {
  const context = await gameCaptureContext(db, record, command.actorId, command.accountId)
  if (context.status !== 'associated')
    return { error: 'Confirm the current game players and settings before reporting automatically.' }
  if (
    context.accountId !== command.accountId ||
    context.playerId !== command.actorId ||
    context.sessionId !== command.sessionId ||
    context.matchId !== record.matchId ||
    context.phase !== 'active'
  )
    return { error: 'This game no longer matches the active match. Check the match and report it manually.' }
  if (context.attemptId !== command.attemptId || context.revision !== input.attemptRevision)
    return { error: 'This result belongs to an earlier game. Check the current game before reporting again.' }
  const attempt = await currentAttempt(db, record.id)
  if (
    !attempt ||
    attempt.id !== context.attemptId ||
    attempt.session_version !== input.attemptRevision ||
    attempt.approved_by !== record.hostId
  )
    return { error: 'Confirm the current game players before reporting automatically.' }
  if (input.evidence.observedAt < attempt.created_at) {
    return {
      error: 'This result was observed before the current game was confirmed. Check the result and report it manually.',
    }
  }
  if (
    context.slots.length !== participants.length ||
    !context.slots.every(slot =>
      participants.some(player => player.playerId === slot.playerId && player.team === slot.team),
    )
  )
    return { error: 'The players changed. Check the player list and report the result again.' }
  return normalizeAutomaticPlacements(
    input,
    new Map(context.slots.map(slot => [slot.slot, { playerId: slot.playerId, team: slot.team }])),
  )
}
