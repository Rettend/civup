import type { AutomaticMatchOutcome, AutomaticMatchResultRequest } from '@civup/session/game-results'

const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max
const id = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && /^[\w-]+$/.test(value)
const record = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value)
const keys = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every(key => allowed.includes(key))
const victories = new Set(['science', 'culture', 'domination', 'religious', 'diplomatic', 'score'])

export function parseAutomaticMatchResult(value: unknown): AutomaticMatchResultRequest | null {
  if (
    !record(value) ||
    !keys(value, ['requestId', 'expectedVersion', 'expectedRevision', 'attemptRevision', 'slots', 'evidence'])
  )
    return null
  if (
    !id(value.requestId, 80) ||
    !integer(value.expectedVersion, 0) ||
    !integer(value.expectedRevision, 0) ||
    !integer(value.attemptRevision, 0) ||
    !Array.isArray(value.slots) ||
    value.slots.length < 2 ||
    value.slots.length > 12
  )
    return null
  const slots: AutomaticMatchResultRequest['slots'] = []
  for (const slot of value.slots) {
    if (
      !record(slot) ||
      !keys(slot, ['slot', 'playerId', 'gameTeam']) ||
      !integer(slot.slot, 0, 61) ||
      !id(slot.playerId, 128) ||
      !(slot.gameTeam === null || integer(slot.gameTeam, -1, 63))
    )
      return null
    slots.push({ slot: slot.slot, playerId: slot.playerId, gameTeam: slot.gameTeam })
  }
  if (
    new Set(slots.map(slot => slot.slot)).size !== slots.length ||
    new Set(slots.map(slot => slot.playerId)).size !== slots.length
  )
    return null
  const evidence = value.evidence
  if (
    !record(evidence) ||
    !keys(evidence, ['source', 'stream', 'sequence', 'observedAt', 'outcome']) ||
    evidence.source !== 'native-host' ||
    !id(evidence.stream, 80) ||
    !integer(evidence.sequence, 1) ||
    !integer(evidence.observedAt, 0)
  )
    return null
  const o = evidence.outcome
  if (!record(o)) return null
  let outcome: AutomaticMatchOutcome
  if (o.type === 'victory') {
    if (
      !keys(o, ['type', 'victoryType', 'winner']) ||
      typeof o.victoryType !== 'string' ||
      !victories.has(o.victoryType) ||
      !record(o.winner) ||
      Object.keys(o.winner).length !== 1
    )
      return null
    const winner = integer(o.winner.slot, 0, 61)
      ? { slot: o.winner.slot }
      : integer(o.winner.team, 0, 63)
        ? { team: o.winner.team }
        : null
    if (!winner) return null
    outcome = {
      type: 'victory',
      victoryType: o.victoryType as Extract<AutomaticMatchOutcome, { type: 'victory' }>['victoryType'],
      winner,
    }
  } else if (o.type === 'concession') {
    if (
      !keys(o, ['type', 'losingTeam', 'winningTeam']) ||
      !integer(o.losingTeam, 0, 63) ||
      !(o.winningTeam === undefined || integer(o.winningTeam, 0, 63)) ||
      o.winningTeam === o.losingTeam
    )
      return null
    outcome = {
      type: 'concession',
      losingTeam: o.losingTeam,
      ...(o.winningTeam === undefined ? {} : { winningTeam: o.winningTeam }),
    }
  } else {
    return null
  }
  return {
    requestId: value.requestId,
    expectedVersion: value.expectedVersion,
    expectedRevision: value.expectedRevision,
    attemptRevision: value.attemptRevision,
    slots: slots.sort((a, b) => a.slot - b.slot),
    evidence: {
      source: 'native-host',
      stream: evidence.stream,
      sequence: evidence.sequence,
      observedAt: evidence.observedAt,
      outcome,
    },
  }
}

/** Mapping is supplied only by the approved archive authority inside the SessionDO queue. */
export function normalizeAutomaticPlacements(
  input: AutomaticMatchResultRequest,
  mapping: ReadonlyMap<number, { playerId: string; team: number | null }>,
): { placements: Record<string, 1 | 2> } | { error: string } {
  if (
    mapping.size !== input.slots.length ||
    input.slots.some(slot => mapping.get(slot.slot)?.playerId !== slot.playerId)
  )
    return { error: 'The players changed. Check the player list and report the result again.' }
  const side = (slot: number): string => {
    const player = mapping.get(slot)!
    return player.team != null && player.team >= 0 ? `team:${player.team}` : `player:${player.playerId}`
  }
  const sides = new Set(input.slots.map(slot => side(slot.slot)))
  if (sides.size !== 2)
    return { error: 'Report this result manually. Automatic reporting needs exactly two teams or two players.' }
  // No team (-1/null) is a separate player, not a shared team of all unteamed players.
  const observedSide = (slot: AutomaticMatchResultRequest['slots'][number]) =>
    slot.gameTeam != null && slot.gameTeam >= 0 ? `team:${slot.gameTeam}` : `slot:${slot.slot}`
  const canonicalToObserved = new Map<string, string>()
  const observedToCanonical = new Map<string, string>()
  for (const slot of input.slots) {
    const canonical = side(slot.slot)
    const observed = observedSide(slot)
    if (
      (canonicalToObserved.has(canonical) && canonicalToObserved.get(canonical) !== observed) ||
      (observedToCanonical.has(observed) && observedToCanonical.get(observed) !== canonical)
    )
      return { error: 'The game teams do not match this match. Check the teams and report the result manually.' }
    canonicalToObserved.set(canonical, observed)
    observedToCanonical.set(observed, canonical)
  }
  const outcome = input.evidence.outcome
  let winner: string | undefined
  if (outcome.type === 'victory') {
    winner =
      'slot' in outcome.winner
        ? mapping.has(outcome.winner.slot)
          ? side(outcome.winner.slot)
          : undefined
        : observedToCanonical.get(`team:${outcome.winner.team}`)
  } else {
    const loser = observedToCanonical.get(`team:${outcome.losingTeam}`)
    if (loser) winner = [...sides].find(candidate => candidate !== loser)
    if (outcome.winningTeam !== undefined && observedToCanonical.get(`team:${outcome.winningTeam}`) !== winner)
      winner = undefined
  }
  if (!winner) return { error: 'The winner is unclear. Check the result and report it manually.' }
  return {
    placements: Object.fromEntries(input.slots.map(slot => [slot.playerId, side(slot.slot) === winner ? 1 : 2])),
  }
}
