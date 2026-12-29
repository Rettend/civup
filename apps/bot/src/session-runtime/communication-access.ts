export function canModerateMatchCommunication(
  context: { hostId: string; participants: readonly string[] },
  actor: string,
  target: string,
  moderator: boolean,
) {
  const participant = context.participants.includes(actor)
  const targetParticipant = context.participants.includes(target) || context.hostId === target
  return actor !== target && (moderator || context.hostId === actor || (participant && !targetParticipant))
}
