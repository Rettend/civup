import type { AutomaticMatchResultRequest } from '@civup/session/game-results'
import { describe, expect, test } from 'bun:test'
import {
  normalizeAutomaticPlacements,
  parseAutomaticMatchResult,
} from '../../src/session-runtime/automatic-result-normalization.ts'

function input(): AutomaticMatchResultRequest {
  return {
    requestId: 'result-1',
    expectedVersion: 7,
    expectedRevision: 0,
    attemptRevision: 3,
    slots: [
      { slot: 0, playerId: 'p1', gameTeam: 8 },
      { slot: 1, playerId: 'p2', gameTeam: 9 },
    ],
    evidence: {
      source: 'native-host',
      stream: 'stream-1',
      sequence: 12,
      observedAt: 1000,
      outcome: { type: 'victory', victoryType: 'science', winner: { team: 8 } },
    },
  }
}
const duel = () =>
  new Map([
    [0, { playerId: 'p1', team: 0 }],
    [1, { playerId: 'p2', team: 1 }],
  ])

describe('automatic first-result normalization', () => {
  test('parses a bounded immutable observation and canonicalizes complete slot order', () => {
    const body = input()
    body.slots.reverse()
    expect(parseAutomaticMatchResult(body)).toEqual(input())
    expect(parseAutomaticMatchResult({ ...body, reporterId: 'someone' })).toBeNull()
    expect(parseAutomaticMatchResult({ ...body, evidence: { ...body.evidence, rawChat: 'winner' } })).toBeNull()
    for (const value of [-1, 1.1, Number.MAX_SAFE_INTEGER + 1])
      expect(parseAutomaticMatchResult({ ...body, expectedRevision: value })).toBeNull()
    expect(parseAutomaticMatchResult({ ...body, slots: [body.slots[0], body.slots[0]] })).toBeNull()
    expect(parseAutomaticMatchResult({ ...body, evidence: { ...body.evidence, source: 'parser' } })).toBeNull()
    expect(
      parseAutomaticMatchResult({
        ...body,
        evidence: { ...body.evidence, outcome: { type: 'victory', victoryType: 'custom', winner: { team: 8 } } },
      }),
    ).toBeNull()
    expect(
      parseAutomaticMatchResult({
        ...body,
        evidence: {
          ...body.evidence,
          outcome: { type: 'victory', victoryType: 'science', winner: { slot: 0, team: 8 } },
        },
      }),
    ).toBeNull()
  })

  test('derives a placement for every canonical teammate from either victory or concession', () => {
    const body = input()
    body.slots.push({ slot: 2, playerId: 'p3', gameTeam: 8 }, { slot: 3, playerId: 'p4', gameTeam: 9 })
    const mapping = duel().set(2, { playerId: 'p3', team: 0 }).set(3, { playerId: 'p4', team: 1 })
    expect(normalizeAutomaticPlacements(body, mapping)).toEqual({ placements: { p1: 1, p2: 2, p3: 1, p4: 2 } })
    body.evidence.outcome = { type: 'concession', losingTeam: 8 }
    expect(normalizeAutomaticPlacements(body, mapping)).toEqual({ placements: { p1: 2, p2: 1, p3: 2, p4: 1 } })
    body.evidence.outcome = { type: 'concession', losingTeam: 8, winningTeam: 8 }
    expect(normalizeAutomaticPlacements(body, mapping)).toHaveProperty('error')
  })

  test('-1 and null are no team: two unteamed players can have a slot winner, never a shared team winner', () => {
    const body = input()
    body.slots[0]!.gameTeam = -1
    body.slots[1]!.gameTeam = null
    const mapping = new Map([
      [0, { playerId: 'p1', team: -1 }],
      [1, { playerId: 'p2', team: null }],
    ])
    body.evidence.outcome = { type: 'victory', victoryType: 'culture', winner: { slot: 1 } }
    expect(normalizeAutomaticPlacements(body, mapping)).toEqual({ placements: { p1: 2, p2: 1 } })
    body.evidence.outcome = { type: 'victory', victoryType: 'culture', winner: { team: -1 } }
    expect(normalizeAutomaticPlacements(body, mapping)).toHaveProperty('error')
  })

  test('rejects winner-only multi-side FFA rather than assigning the rest equal last place', () => {
    const body = input()
    body.slots.push({ slot: 2, playerId: 'p3', gameTeam: -1 })
    const mapping = new Map([
      [0, { playerId: 'p1', team: null }],
      [1, { playerId: 'p2', team: null }],
      [2, { playerId: 'p3', team: null }],
    ])
    expect(normalizeAutomaticPlacements(body, mapping)).toHaveProperty('error')
  })

  test('rejects stale full mapping and ambiguous or mismatched game teams', () => {
    const body = input()
    expect(normalizeAutomaticPlacements(body, duel().set(1, { playerId: 'substitute', team: 1 }))).toHaveProperty(
      'error',
    )
    expect(normalizeAutomaticPlacements(body, new Map([[0, { playerId: 'p1', team: 0 }]]))).toHaveProperty('error')
    body.slots[1]!.gameTeam = 8
    expect(normalizeAutomaticPlacements(body, duel())).toHaveProperty('error')
    body.slots[1]!.gameTeam = 9
    body.evidence.outcome = { type: 'victory', victoryType: 'domination', winner: { team: 30 } }
    expect(normalizeAutomaticPlacements(body, duel())).toHaveProperty('error')
  })
})
