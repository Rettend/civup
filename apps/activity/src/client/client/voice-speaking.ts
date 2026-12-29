import type { DiscordSnapshot } from '../platform/native-voice'

/** Callers supply identity-owned state, never another account's native snapshot. */
export function isVoiceSpeaking(
  snapshot: DiscordSnapshot | null | undefined,
  playerId: string | null | undefined,
  sessionId: string | null | undefined,
): boolean {
  if (
    !snapshot ||
    !snapshot.available ||
    !playerId ||
    !sessionId ||
    snapshot.sessionId !== sessionId ||
    snapshot.status !== 'ready' ||
    snapshot.callStatus !== 'connected' ||
    !snapshot.capabilities.voice ||
    !snapshot.roomKey
  )
    return false
  if (playerId === snapshot.playerId && (snapshot.selfMuted || snapshot.selfDeafened)) return false
  const member = snapshot.rooms
    .find(room => room.key === snapshot.roomKey)
    ?.members.find(candidate => candidate.playerId === playerId)
  return member?.speaking === true && member.selfMuted !== true && member.selfDeafened !== true
}
