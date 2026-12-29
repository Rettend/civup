import type { OpeningRound } from '../../src/services/season/combined-opening.ts'
import { expect, test } from 'bun:test'
import { combinedRP, placementRP } from '@civup/rating'
import { placementHistory, placementReplay, replayOpeningRounds } from '../../src/services/season/combined-opening.ts'

const DAY = 86_400_000
const START = 400 * DAY

function duel(id: string, day: number, winner: string, loser: string, imported = false): OpeningRound {
  return {
    matchId: id,
    mode: 'duel',
    at: START + day * DAY,
    imported,
    players: [
      { playerId: winner, placement: 1 },
      { playerId: loser, placement: 2 },
    ],
  }
}

const rounds: OpeningRound[] = [
  // Early regulars: Placement treats them as experienced and starts them near 1275.
  ...Array.from({ length: 6 }, (_, i) =>
    duel(`regular-${i}`, -200 + i, i % 2 ? 'early-b' : 'early-a', i % 2 ? 'early-a' : 'early-b', i === 5),
  ),
  // An early debut with too few games for its own credit.
  duel('short-0', -199, 'short', 'early-b'),
  duel('short-1', -198, 'early-a', 'short'),
  // Late newcomers start at 750 in both.
  duel('late-0', -1, 'late-a', 'late-b'),
]

test('the switch to Placement caps each Overall opening at the shared closing score plus 100 RP', () => {
  const uncapped = placementReplay(rounds, START)
  const history = placementHistory(rounds, START)
  const shared = replayOpeningRounds(rounds, START).global
  expect([...history.global.keys()].sort()).toEqual([...uncapped.global.keys()].sort())
  for (const [playerId, state] of history.global) {
    const before = uncapped.global.get(playerId)!
    const closing = shared.get(playerId)!.m
    expect(state).toEqual({ ...before, m: Math.min(before.m, closing + (750 - 1275) / 210 + 100 / 210) })
    expect(placementRP(state)).toBeLessThanOrEqual(combinedRP({ m: closing }) + 100)
  }
  for (const playerId of ['early-a', 'early-b']) {
    expect(placementRP(uncapped.global.get(playerId)!)).toBeGreaterThan(1100)
    expect(history.global.get(playerId)!.m).toBeLessThan(uncapped.global.get(playerId)!.m)
  }
  for (const playerId of ['late-a', 'late-b'])
    expect(history.global.get(playerId)).toEqual(uncapped.global.get(playerId))
  // Modes, last games and counts are not converted.
  expect(history.modes).toEqual(uncapped.modes)
  expect(history.lastPlayedAt).toEqual(uncapped.lastPlayedAt)
  expect(placementRP(history.modes.get('early-a:duel')!)).toBeGreaterThan(1100)
})
