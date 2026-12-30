import type { RankProofGame } from '../src/overall-rank.ts'
import { expect, test } from 'bun:test'
import {
  isOverallRankPolicyVersion,
  OVERALL_RANK_POLICY_VERSION,
  resolveModeRank,
  resolveOverallRank,
  summarizeRankProof,
} from '../src/overall-rank.ts'

test('the overall rank is the natural rank of the best mode, with no uplift', () => {
  const result = resolveOverallRank({
    modes: [
      { mode: 'duel', rating: 1102, effectiveGames: 64, proof: null },
      { mode: 'duo', rating: 700, effectiveGames: 20, proof: null },
      { mode: 'squad', rating: 1199, effectiveGames: 64, proof: null },
    ],
  })
  expect(result).toEqual({
    policyVersion: OVERALL_RANK_POLICY_VERSION,
    band: expect.objectContaining({ minimum: 1100 }),
    sourceMode: 'squad',
    overallRating: null,
  })
})

test.each([
  [3, null],
  [4, 800],
  [5, 800],
  [6, 1100],
  [15, 1100],
  [16, 1400],
  [17, 1400],
  [18, 1500],
])('a mode with %i effective games counts only up to the highest band those games allow', (effectiveGames, minimum) => {
  const result = resolveOverallRank({ modes: [{ mode: 'duel', rating: 1600, effectiveGames, proof: null }] })
  expect(result.band?.minimum ?? null).toBe(minimum)
  expect(result.overallRating ?? null).toBe(minimum === 1500 ? 1600 : null)
})

test('a mode with too few games cannot beat a lower mode that has enough', () => {
  const result = resolveOverallRank({
    modes: [
      { mode: 'squad', rating: 1437, effectiveGames: 150, proof: null },
      { mode: 'ffa', rating: 1600, effectiveGames: 3, proof: null },
    ],
  })
  expect(result.band?.minimum).toBe(1400)
  expect(result.sourceMode).toBe('squad')
  expect(resolveOverallRank({ modes: [{ mode: 'duel', rating: 1500, effectiveGames: 3, proof: null }] })).toEqual({
    policyVersion: OVERALL_RANK_POLICY_VERSION,
    band: null,
    sourceMode: null,
  })
})

test('ties use the higher rating, then the mode name, and the top band reports that rating', () => {
  const elite = resolveOverallRank({
    modes: [
      { mode: 'duel', rating: 1600, effectiveGames: 50, proof: null },
      { mode: 'squad', rating: 1640, effectiveGames: 18, proof: null },
      { mode: 'ffa', rating: 1800, effectiveGames: 3, proof: null },
    ],
  })
  expect(elite.band?.minimum).toBe(1500)
  expect(elite.overallRating).toBe(1640)
  expect(elite.sourceMode).toBe('squad')
  expect(
    resolveOverallRank({
      modes: [
        { mode: 'squad', rating: 1000, effectiveGames: 20, proof: null },
        { mode: 'duo', rating: 1000, effectiveGames: 20, proof: null },
      ],
    }).sourceMode,
  ).toBe('duo')
})

test('duplicate modes and invalid game counts are rejected', () => {
  const mode = { mode: 'duel' as const, rating: 1000, effectiveGames: 20, proof: null }
  expect(() => resolveOverallRank({ modes: [mode, mode] })).toThrow('Duplicate')
  expect(() => resolveOverallRank({ modes: [{ ...mode, effectiveGames: -1, proof: null }] })).toThrow('effective games')
})

test('policies and results saved under earlier versions are still accepted', () => {
  for (const version of [
    OVERALL_RANK_POLICY_VERSION,
    'best-mode-v3',
    'best-mode-one-division-v2',
    'best-mode-quality-v1',
  ])
    expect(isOverallRankPolicyVersion(version)).toBe(true)
  expect(OVERALL_RANK_POLICY_VERSION).toBe('recent-wins-v4')
  for (const version of ['best-mode-v4', '', null, undefined]) expect(isOverallRankPolicyVersion(version)).toBe(false)
})

const loss: RankProofGame = { won: false, teamSize: 1, opponentRating: 1600 }
const win = (opponentRating: number, teamSize = 1): RankProofGame => ({ won: true, teamSize, opponentRating })
const games = (count: number, ...latest: RankProofGame[]) => [...Array(count - latest.length).fill(loss), ...latest]
const held = (rating: number, history: RankProofGame[]) =>
  resolveModeRank({ rating, effectiveGames: 100, proof: summarizeRankProof(history) })

test('wins count 1 / team size, by the strongest opponent, within the latest 30 games', () => {
  expect(summarizeRankProof([win(1500, 4), win(1300, 2), win(950), win(800), { ...win(1600), won: false }])).toEqual({
    seasonGames: 5,
    tier1: 0.25,
    tier2: 0.75,
    tier3: 1.75,
  })
  expect(summarizeRankProof([win(1600), ...games(30)]).tier1).toBe(0)
  expect(summarizeRankProof([win(1600), ...games(29)]).tier1).toBe(1)
  expect(summarizeRankProof([{ won: true, teamSize: 2, opponentRating: null }]).tier3).toBe(0)
  expect(() => summarizeRankProof([win(1600, 0)])).toThrow('team size')
})

test('Elite needs a full Elite win and otherwise stops at the top Legion division', () => {
  expect(held(1600, games(12, win(1500)))).toEqual({ band: expect.objectContaining({ minimum: 1500 }), heldBy: null })
  expect(held(1600, games(12, win(1300), win(1550, 4), win(1500, 4)))).toEqual({
    band: expect.objectContaining({ minimum: 1400 }),
    heldBy: 'tier1',
  })
  expect(held(1600, games(12, win(1500, 4), win(1500, 4), win(1500, 4), win(1500, 4))).heldBy).toBeNull()
  // Strong wins also count toward the lower checks, which still apply.
  expect(held(1600, games(12, win(1500, 4), win(1500, 4), win(1500, 4))).band?.minimum).toBe(1000)
})

test('Legion and Gladiator unlock one division per third of a win', () => {
  // A full Gladiator win keeps the Gladiator check from lowering the rank further.
  const legion = (...wins: RankProofGame[]) => held(1450, games(20, win(1000), ...wins)).band?.minimum
  expect(legion()).toBe(1100)
  expect(legion(win(1200, 4))).toBe(1100)
  expect(legion(win(1200, 4), win(1300, 4))).toBe(1200)
  expect(legion(win(1200, 4), win(1300, 4), win(1500, 4))).toBe(1300)
  expect(legion(win(1200, 2), win(1200, 2))).toBe(1400)
  expect(legion(win(1250))).toBe(1400)
  // Gladiator wins also count toward the Gladiator check when the Legion check fails.
  expect(held(1450, games(12, win(950)))).toEqual({ band: expect.objectContaining({ minimum: 1100 }), heldBy: 'tier2' })
  expect(held(1450, games(12))).toEqual({ band: expect.objectContaining({ minimum: 800 }), heldBy: 'tier3' })
  expect(held(1050, games(12, win(900, 2)))).toEqual({
    band: expect.objectContaining({ minimum: 900 }),
    heldBy: 'tier3',
  })
})

test('the check waits for 10 games this season and never raises a rank', () => {
  expect(held(1600, games(9)).band?.minimum).toBe(1500)
  expect(held(1600, games(10)).band?.minimum).toBe(800)
  expect(held(1250, games(10, win(1200, 2), win(1200, 2), win(1200, 2))).band?.minimum).toBe(1200)
  expect(held(700, games(10))).toEqual({ band: expect.objectContaining({ minimum: 700 }), heldBy: null })
  expect(
    resolveModeRank({ rating: 1600, effectiveGames: 10, proof: summarizeRankProof(games(10)) }).band?.minimum,
  ).toBe(800)
})

test('the overall rank uses each mode after its recent-wins check', () => {
  const result = resolveOverallRank({
    modes: [
      { mode: 'squad', rating: 1589, effectiveGames: 51, proof: summarizeRankProof(games(34, win(1250, 4))) },
      {
        mode: 'duo',
        rating: 1048,
        effectiveGames: 38,
        proof: summarizeRankProof(games(20, win(1000, 2), win(950, 2))),
      },
    ],
  })
  expect(result.band?.minimum).toBe(1000)
  expect(result.sourceMode).toBe('duo')
})
