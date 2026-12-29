import type { CombinedGlobalState, CombinedModeState, CombinedRatingMode, ModelPlayer } from '../src/index.ts'
import { describe, expect, test } from 'bun:test'
import {
  applyCombinedReport,
  COMBINED_RANK_POLICY_VERSION,
  combinedGlobalPrior,
  combinedModePrior,
  combinedRank,
  combinedRankIndex,
  combinedRatingDay,
  combinedRatingPoints,
  combinedRP,
  combinedReportSides,
  experienceAdjustment,
  HYBRID_V1_PARAMS,
  hybridModeRank,
  hybridModeRP,
  hybridSkill,
  hybridTeamWinChances,
  hybridWinChance,
  isOverallRankPolicyVersion,
  modelBaseVarianceCap,
  modelModeVarianceCap,
  PUBLIC_RATING_BANDS,
  publicRatingRank,
  resolveCombinedRank,
  SHARED_V1_PARAMS,
  teamWeight,
  updateModel,
} from '../src/index.ts'

const prior = (over: Partial<CombinedGlobalState> = {}): CombinedGlobalState => ({ ...combinedGlobalPrior(), ...over })
const modePrior = (over: Partial<CombinedModeState> = {}): CombinedModeState => ({ ...combinedModePrior(), ...over })
const entry = (playerId: string, placement: number, global = prior(), mode = modePrior()) => ({
  playerId,
  placement,
  global,
  mode,
})
const report = (
  players: ReturnType<typeof entry>[],
  over: { mode?: CombinedRatingMode; day?: number; imported?: boolean } = {},
) => applyCombinedReport({ mode: over.mode ?? 'duel', day: over.day ?? 0, imported: over.imported ?? false, players })
const byId = (rows: ReturnType<typeof report>) => Object.fromEntries(rows.map(row => [row.playerId, row]))
const model = (over: Partial<ModelPlayer> = {}): ModelPlayer => ({ m: 0, v: 2.25, d: 0, w: 0, k: 0, last: 0, ...over })

describe('priors', () => {
  test('shared starts at 0 with variance 2.25; hybrid splits it 95/5', () => {
    expect(combinedGlobalPrior()).toEqual({ m: 0, v: 2.25, k: 0, e: 0, last: 0, bm: 0, bv: 2.25 * (1 - 0.05) })
    expect(combinedGlobalPrior().bv).toBeCloseTo(2.1375, 15)
    expect(combinedModePrior()).toEqual({ d: 0, w: 2.25 * 0.05, e: 0 })
    expect(combinedRP(combinedGlobalPrior())).toBe(750)
  })
})

describe('update', () => {
  test('a duel between newcomers matches the closed form', () => {
    const rows = byId(report([entry('a', 1), entry('b', 2)]))
    const u = 1
    const c = u / Math.sqrt(1 + (Math.PI / 8) * u * u * 4.5)
    const score = c * 0.5
    const D = score * 2.25
    const drift = 0.7 * Math.log1p(1 / 10)
    expect(rows.a!.global.m).toBe(D + drift)
    expect(rows.b!.global.m).toBe(Math.min(-D + drift, -D * 0.1))
    expect(rows.b!.global.m).toBe(-D + drift)
    expect(rows.a!.global.v).toBeCloseTo(2.25 - 2.25 * 2.25 * score * c * 0.5, 15)
    expect(rows.a!.global.v).toBe(rows.b!.global.v)
    expect(rows.a!.global).toMatchObject({ k: 1, e: 1, last: 0 })
    expect(rows.a!.mode.e).toBe(1)
  })

  test('a loss keeps at least a tenth of its raw size after the experience adjustment', () => {
    const out = updateModel(SHARED_V1_PARAMS, {
      day: 0,
      imported: false,
      sides: [[model({ m: 2, v: 0.5, k: 40 })], [model({ v: 0.05 })]],
    })
    const c = 1 / Math.sqrt(1 + (Math.PI / 8) * 0.55)
    const score = c * (1 / (1 + Math.exp(2 * c)))
    expect(out[0]![0]!.m - 2).toBeCloseTo(score * 0.5 + experienceAdjustment(40), 15)
    expect(-score * 0.05 + experienceAdjustment(0)).toBeGreaterThan(0)
    expect(out[1]![0]!.m).toBeCloseTo(-0.1 * score * 0.05, 15)
    expect(out[1]![0]!.m).toBeLessThan(0)
  })

  test('experience adjustment shrinks with games played', () => {
    expect(experienceAdjustment(0)).toBe(0.7 * Math.log1p(1 / 10))
    expect(experienceAdjustment(90)).toBe(0.7 * Math.log1p(1 / 100))
    expect(experienceAdjustment(90)).toBeLessThan(experienceAdjustment(10))
  })

  test('team weight is team size to the power of -0.75', () => {
    expect(teamWeight(1)).toBe(1)
    expect(teamWeight(4)).toBe(4 ** -0.75)
  })

  test('imported reports count half toward effective games and move ratings half as much, but count fully as games', () => {
    const live = byId(report([entry('a', 1), entry('b', 2)]))
    const old = byId(report([entry('a', 1), entry('b', 2)], { imported: true }))
    const drift = experienceAdjustment(0)
    expect(old.a!.global.m - drift).toBeCloseTo((live.a!.global.m - drift) / 2, 15)
    expect(old.a!.global).toMatchObject({ k: 1, e: 0.5 })
    expect(old.a!.mode.e).toBe(0.5)
  })

  test('three or more sides compare every pair with weight 1 / (sides - 1)', () => {
    const sides = [[model()], [model({ m: 0.3 })], [model({ m: -0.2 })]]
    const out = updateModel(SHARED_V1_PARAMS, { day: 0, imported: false, sides })
    const c = 1 / Math.sqrt(1 + (Math.PI / 8) * 4.5)
    const weight = 1 / 2
    const D = [0, 0, 0]
    for (const [a, b] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ] as const) {
      const gap = sides[a]![0]!.m - sides[b]![0]!.m
      const err = 1 / (1 + Math.exp(gap * c))
      D[a] += weight * c * err * 2.25
      D[b] += -weight * c * err * 2.25
    }
    const drift = experienceAdjustment(0)
    expect(out[0]![0]!.m).toBeCloseTo(D[0]! + drift, 15)
    expect(out[2]![0]!.m - -0.2).toBeCloseTo(Math.min(D[2]! + drift, 0.1 * D[2]!), 15)
  })

  test('a two-side FFA updates the same way as a duel', () => {
    const players = [
      entry('a', 2, prior({ m: 0.4, k: 3, last: -2 })),
      entry('b', 1, prior({ m: -0.1, k: 8, last: -5 })),
    ]
    const duel = report(players, { mode: 'duel', day: 1 })
    const ffa = report(players, { mode: 'ffa', day: 1 })
    expect(ffa.map(row => row.global)).toEqual(duel.map(row => row.global))
  })

  test('players are ordered by placement then player ID whatever the input order', () => {
    const players = [entry('c', 2), entry('a', 1, prior({ m: 0.2 })), entry('d', 2, prior({ m: -0.3 })), entry('b', 1)]
    const forward = report(players, { mode: 'duo' })
    const reversed = report(players.toReversed(), { mode: 'duo' })
    expect(forward.map(row => row.playerId)).toEqual(['a', 'b', 'c', 'd'])
    expect(reversed).toEqual(forward)
  })

  test('rejects reports that cannot be rated', () => {
    expect(() => report([entry('a', 1), entry('b', 1)])).toThrow()
    expect(() => report([entry('a', 1), entry('b', 3)])).toThrow()
    expect(() => report([entry('a', 1), entry('b', 2), entry('c', 2)])).toThrow()
    expect(() => report([entry('a', 1), entry('a', 2)])).toThrow()
    expect(() => report([entry('a', 1), entry('b', 2)], { mode: 'red-death' as CombinedRatingMode })).toThrow()
    expect(() => combinedReportSides([])).toThrow()
  })
})

describe('variance restoration', () => {
  test('nothing is restored before the first game', () => {
    const fresh = updateModel(SHARED_V1_PARAMS, {
      day: 50,
      imported: false,
      sides: [[model({ v: 1, last: -100 })], [model({ v: 1, last: -100 })]],
    })
    const same = updateModel(SHARED_V1_PARAMS, {
      day: 50,
      imported: false,
      sides: [[model({ v: 1, last: 50 })], [model({ v: 1, last: 50 })]],
    })
    expect(fresh).toEqual(same)
  })

  test('restores 0.001 per idle day, capped at the starting variance', () => {
    const idle = (v: number, last: number) =>
      updateModel(SHARED_V1_PARAMS, {
        day: 10,
        imported: false,
        sides: [[model({ v, k: 5, last })], [model({ v, k: 5, last })]],
      })
    expect(idle(1, 10)).not.toEqual(idle(1, 0))
    expect(idle(1, 0)).toEqual(idle(1 + 0.001 * 10, 10))
    expect(idle(2.249, -1000)).toEqual(idle(2.25, 10))
    expect(idle(1, 20)).toEqual(idle(1, 10))
  })

  test('the hybrid restores 95% to the base and 5% to the played mode, each with its own cap', () => {
    const base = prior({ k: 3, last: 0, bv: 1, bm: 0.1 })
    const mode = modePrior({ w: 0.05, d: 0.02 })
    const later = report([entry('a', 1, base, mode), entry('b', 2, base, mode)], { day: 100 })
    const now = report(
      [
        entry(
          'a',
          1,
          { ...base, bv: 1 + 0.95 * 0.1, v: Math.min(2.25, base.v + 0.1), last: 100 },
          { ...mode, w: Math.min(0.1125, 0.05 + 0.05 * 0.1) },
        ),
        entry(
          'b',
          2,
          { ...base, bv: 1 + 0.95 * 0.1, v: Math.min(2.25, base.v + 0.1), last: 100 },
          { ...mode, w: Math.min(0.1125, 0.05 + 0.05 * 0.1) },
        ),
      ],
      { day: 100 },
    )
    for (let i = 0; i < 2; i++) {
      expect(later[i]!.global.bm).toBeCloseTo(now[i]!.global.bm, 14)
      expect(later[i]!.global.bv).toBeCloseTo(now[i]!.global.bv, 14)
      expect(later[i]!.mode.d).toBeCloseTo(now[i]!.mode.d, 14)
      expect(later[i]!.mode.w).toBeCloseTo(now[i]!.mode.w, 14)
    }
    const baseCap = modelBaseVarianceCap(HYBRID_V1_PARAMS)
    const modeCap = modelModeVarianceCap(HYBRID_V1_PARAMS)
    const capped = updateModel(HYBRID_V1_PARAMS, {
      day: 1e6,
      imported: false,
      sides: [[model({ v: 1, w: 0.05, k: 1, last: 0 })], [model({ v: baseCap, w: modeCap })]],
    })
    const uncapped = updateModel(HYBRID_V1_PARAMS, {
      day: 0,
      imported: false,
      sides: [[model({ v: baseCap, w: modeCap, k: 1 })], [model({ v: baseCap, w: modeCap })]],
    })
    expect(capped).toEqual(uncapped)
  })

  test('day values come from the season start', () => {
    expect(combinedRatingDay(Date.UTC(2026, 0, 3), Date.UTC(2026, 0, 1))).toBe(2)
    expect(combinedRatingDay(Date.UTC(2025, 11, 31), Date.UTC(2026, 0, 1))).toBe(-1)
  })
})

describe('hybrid modes', () => {
  test('the base gets the experience adjustment; the mode deviation does not', () => {
    const rows = byId(report([entry('a', 1), entry('b', 2)], { mode: 'squad' }))
    expect(rows.a!.mode.d).toBeGreaterThan(0)
    expect(rows.b!.mode.d).toBe(-rows.a!.mode.d)
    expect(rows.b!.global.bm).toBeCloseTo(-(rows.a!.global.bm - experienceAdjustment(0)) + experienceAdjustment(0), 15)
    expect(hybridModeRP(rows.a!.global, rows.a!.mode)).toBe(combinedRatingPoints(rows.a!.global.bm + rows.a!.mode.d))
  })

  test('mode deviations do not affect the combined rating', () => {
    const a = report([entry('a', 1, prior(), modePrior({ d: 1 })), entry('b', 2)])
    const b = report([entry('a', 1), entry('b', 2)])
    expect(a.map(row => [row.global.m, row.global.v])).toEqual(b.map(row => [row.global.m, row.global.v]))
    expect(a[0]!.global.bm).not.toBe(b[0]!.global.bm)
  })

  test('mode rank uses the per-mode game minimums and no recent-wins hold', () => {
    const global = prior({ bm: 4 })
    expect(hybridModeRank(global, modePrior({ e: 3 }))).toBeNull()
    expect(hybridModeRank(global, modePrior({ e: 4 }))).toBe(PUBLIC_RATING_BANDS[3]!)
    expect(hybridModeRank(global, modePrior({ e: 18 }))).toBe(PUBLIC_RATING_BANDS.at(-1)!)
  })
})

describe('RP and combined rank', () => {
  test('RP is 750 + 210 x rating, rounded, never below 0', () => {
    expect(combinedRatingPoints(1)).toBe(960)
    expect(combinedRatingPoints(-10)).toBe(0)
    expect(combinedRatingPoints(0.5 / 210)).toBe(751)
  })

  test('100-RP bands from 500, limited by effective games 4, 16, 30, 50', () => {
    expect(combinedRankIndex(2000, 3.5)).toBe(-1)
    expect(combinedRankIndex(599, 4)).toBe(0)
    expect(combinedRankIndex(600, 4)).toBe(1)
    expect(combinedRankIndex(2000, 4)).toBe(3)
    expect(combinedRankIndex(2000, 15.5)).toBe(3)
    expect(combinedRankIndex(2000, 16)).toBe(6)
    expect(combinedRankIndex(2000, 30)).toBe(9)
    expect(combinedRankIndex(1499, 50)).toBe(9)
    expect(combinedRankIndex(1500, 50)).toBe(10)
    expect(combinedRankIndex(0, 100)).toBe(0)
    for (let rp = 0; rp <= 2000; rp += 7) expect(combinedRank(rp, 100)).toBe(publicRatingRank(rp))
  })

  test('the division result carries the combined RP and policy version', () => {
    const result = resolveCombinedRank({ m: 1, e: 20 })
    expect(result).toEqual({
      policyVersion: 'combined-v1',
      band: PUBLIC_RATING_BANDS[4]!,
      sourceMode: null,
      overallRating: 960,
    })
    expect(isOverallRankPolicyVersion(COMBINED_RANK_POLICY_VERSION)).toBe(true)
  })
})

describe('state storage', () => {
  test('saved states round-trip through JSON exactly', () => {
    const rows = report([entry('a', 1, prior({ m: 0.1234567, v: 1.1, k: 3, e: 2.5, last: -3.25 })), entry('b', 2)], {
      day: 0.123456789,
    })
    for (const row of rows) {
      expect(JSON.parse(JSON.stringify(row.global))).toEqual(row.global)
      expect(JSON.parse(JSON.stringify(row.mode))).toEqual(row.mode)
    }
  })
})

describe('hybrid win chance', () => {
  test('even teams are 50/50 and the chance is symmetric', () => {
    expect(hybridWinChance([hybridSkill()], [hybridSkill()])).toBe(0.5)
    const a = [hybridSkill(prior({ bm: 0.5 }), modePrior({ d: 0.1 })), hybridSkill()]
    const b = [hybridSkill(), hybridSkill(prior({ bm: -0.2 }))]
    expect(hybridWinChance(a, b)).toBeGreaterThan(0.5)
    expect(hybridWinChance(a, b) + hybridWinChance(b, a)).toBeCloseTo(1, 15)
  })

  test('splits three or more teams by their pairwise chances', () => {
    const teams = [[hybridSkill(prior({ bm: 1 }))], [hybridSkill()], [hybridSkill(prior({ bm: -1 }))]]
    const chances = hybridTeamWinChances(teams)
    expect(chances.reduce((sum, chance) => sum + chance, 0)).toBeCloseTo(1, 12)
    expect(chances[0]!).toBeGreaterThan(chances[1]!)
    expect(chances[1]!).toBeGreaterThan(chances[2]!)
    expect(hybridTeamWinChances(teams.slice(0, 2))[0]).toBe(hybridWinChance(teams[0]!, teams[1]!))
  })

  test('matches the chance the update itself uses', () => {
    const a = prior({ bm: 0.7, bv: 0.4 })
    const b = prior({ bm: -0.1, bv: 1.2 })
    const ma = modePrior({ d: 0.03, w: 0.02 })
    const mb = modePrior()
    const u = 1
    const c = u / Math.sqrt(1 + (Math.PI / 8) * (0.4 + 0.02 + 1.2 + 0.1125))
    expect(hybridWinChance([hybridSkill(a, ma)], [hybridSkill(b, mb)])).toBeCloseTo(
      1 / (1 + Math.exp(-(0.73 + 0.1) * c)),
      15,
    )
  })
})
