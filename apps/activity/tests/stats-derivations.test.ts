import type { PublicRatingHistory } from '../src/client/components/stats/profile-data'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import { describe, expect, test } from 'vitest'
import { PUBLIC_RATING_BANDS } from '@civup/rating'
import { canonicalAnalysisView, keyMoments, netGoldTurns } from '../src/client/client/analysis-view'
import { buildSteps, buildSummary, MAX_DISTRICTS } from '../src/client/components/stats/build-order'
import { civHash } from '../src/client/components/stats/game-types'
import { bandSegments, gameTicks, ratingPath, ratingScale } from '../src/client/components/stats/rank-graph'

type Report = Pick<PublicGameAnalysis, 'coverage' | 'players' | 'events'>
type Event = Report['events'][number]

function event(playerId: string, turn: number, type: string, details: Event['details'] = {}): Event {
  return { playerId, turn, previousTurn: turn - 1, type, evidence: 'snapshot-difference', details } as Event
}

const district = (playerId: string, turn: number, type: string, cityId: number) =>
  event(playerId, turn, 'districtBuilt', { districtType: civHash(type), cityId })

/** One player's recorded turns, each with the given metric values. */
function player(playerId: string, turns: readonly number[], values: (turn: number) => Record<string, number>) {
  return {
    playerId,
    turns: turns.map(turn => ({ turn, coverage: 'observed', values: values(turn) })),
  } as unknown as Report['players'][number]
}

function report(turns: readonly number[], players: Report['players'], events: Event[] = []): Report {
  return {
    coverage: { state: 'partial', wholeMatch: 'unknown', turns: [...turns], gaps: [], failedCaptures: 0 },
    players,
    events,
  }
}

const every = (step: number, last: number) => Array.from({ length: last / step + 1 }, (_, index) => index * step)

describe('build order', () => {
  test('lists districts by turn, once per city, for one player only', () => {
    const steps = buildSteps(
      [
        district('ana', 40, 'DISTRICT_HARBOR', 2),
        district('ana', 30, 'DISTRICT_CAMPUS', 1),
        district('ana', 31, 'DISTRICT_CAMPUS', 1),
        district('ana', 50, 'DISTRICT_CAMPUS', 3),
        district('ana', 55, 'DISTRICT_CITY_CENTER', 4),
        district('bob', 20, 'DISTRICT_THEATER', 9),
      ],
      'ana',
    )
    expect(steps.map(step => [step.turn, step.item?.type])).toEqual([
      [30, 'DISTRICT_CAMPUS'],
      [40, 'DISTRICT_HARBOR'],
      [50, 'DISTRICT_CAMPUS'],
    ])
  })

  test('counts each governor once and skips assignments that do not name one', () => {
    const educator = civHash('GOVERNOR_THE_EDUCATOR')
    const steps = buildSteps(
      [
        event('ana', 20, 'governorAssigned', { governorType: educator }),
        event('ana', 35, 'governorAssigned', { governorType: educator }),
        event('ana', 36, 'governorAssigned'),
        event('ana', 40, 'governorPromoted', { governorType: educator }),
        event('ana', 60, 'governorAssigned', { governorType: civHash('GOVERNOR_THE_DEFENDER') }),
      ],
      'ana',
    )
    expect(steps.map(step => [step.kind, step.turn, step.item?.type])).toEqual([
      ['governor', 20, 'GOVERNOR_THE_EDUCATOR'],
      ['promotion', 40, 'GOVERNOR_THE_EDUCATOR'],
      ['governor', 60, 'GOVERNOR_THE_DEFENDER'],
    ])
  })

  test('marks an age only when it begins', () => {
    const steps = buildSteps(
      [
        event('ana', 60, 'ageChanged', { currentHasGoldenAge: true, previousHasGoldenAge: false }),
        event('ana', 90, 'ageChanged', { currentHasGoldenAge: true, previousHasGoldenAge: true }),
        event('ana', 120, 'ageChanged', { currentHasDarkAge: true, previousHasDarkAge: false }),
      ],
      'ana',
    )
    expect(steps.map(step => [step.kind, step.turn])).toEqual([
      ['golden-age', 60],
      ['dark-age', 120],
    ])
  })

  test('summarises districts up to the row limit, the most cities and the governors', () => {
    const districts = Array.from({ length: MAX_DISTRICTS + 3 }, (_, index) =>
      district('ana', 20 + index, 'DISTRICT_CAMPUS', index),
    )
    const summary = buildSummary(
      report(
        [10, 20, 30],
        [player('ana', [10, 20, 30], turn => ({ cities: turn === 20 ? 9 : 7 }))],
        [...districts, event('ana', 25, 'governorAssigned', { governorType: civHash('GOVERNOR_THE_EDUCATOR') })],
      ),
      'ana',
    )
    expect(summary?.districts).toHaveLength(MAX_DISTRICTS)
    expect(summary?.maxCities).toBe(9)
    expect(summary?.governors).toEqual(['GOVERNOR_THE_EDUCATOR'])
    expect(buildSummary(report([], []), 'ana')).toBeNull()
  })
})

describe('rank graph', () => {
  const bands = PUBLIC_RATING_BANDS.map(band => ({
    tier: band.tier,
    divisionMinimum: band.minimum,
    label: band.label,
  }))

  test('clips the rating bands to the scale, highest first', () => {
    expect(
      bandSegments(bands, { min: 950, max: 1350 }).map(band => [band.divisionMinimum, band.lower, band.upper]),
    ).toEqual([
      [1300, 1300, 1350],
      [1200, 1200, 1300],
      [1100, 1100, 1200],
      [1000, 1000, 1100],
      [900, 950, 1000],
    ])
  })

  test('stretches the lowest band down to the bottom of the scale', () => {
    expect(
      bandSegments(bands, { min: 400, max: 750 }).map(band => [band.divisionMinimum, band.lower, band.upper]),
    ).toEqual([
      [700, 700, 750],
      [600, 600, 700],
      [0, 400, 600],
    ])
  })

  const history = (start: number | null, points: [rating: number, change: number, decay: number][]) =>
    ({
      system: 'rp' as const,
      start,
      points: points.map(([rating, change, decay], index) => ({
        matchId: `m-${index}`,
        at: (index + 1) * 1000,
        rating,
        change,
        decay,
        leaderId: null,
        result: change >= 0 ? ('win' as const) : ('loss' as const),
        placement: null,
      })),
    }) satisfies Pick<PublicRatingHistory, 'system' | 'start' | 'points'>

  test('pads the scale to round values around the ratings', () => {
    expect(
      ratingScale(
        history(1000, [
          [1010, 10, 0],
          [990, -20, 0],
        ]),
      ),
    ).toEqual({ min: 800, max: 1200 })
  })

  test('draws inactivity between two games, from the rating before the match', () => {
    const path = ratingPath(
      history(1000, [
        [1020, 20, 0],
        [990, 10, -40],
      ]),
    )
    expect(path.map(point => [point.x, point.rating, point.index])).toEqual([
      [0, 1000, null],
      [1, 1020, 0],
      [1.5, 980, null],
      [2, 990, 1],
    ])
  })

  test('draws RP from other modes inside the line between two games without calling it inactivity', () => {
    const base = history(1000, [
      [1010, 10, 0],
      [1025, 10, 0],
    ])
    const path = ratingPath({ ...base, points: [base.points[0]!, { ...base.points[1]!, otherModes: 5 }] })
    expect(path.map(point => [point.x, point.rating, point.index])).toEqual([
      [0, 1000, null],
      [1, 1010, 0],
      [2, 1025, 1],
    ])
  })

  test('ends the game ticks on the last game without crowding it', () => {
    expect(gameTicks(4)).toEqual([0, 1, 2, 3, 4])
    expect(gameTicks(47)).toEqual([0, 10, 20, 30, 40, 47])
    expect(gameTicks(44)).toEqual([0, 10, 20, 30, 44])
  })
})

describe('key moments', () => {
  const turns = every(5, 100)

  test('names the first player to reach the most cities anyone reached', () => {
    const moments = keyMoments(
      report(turns, [
        player('ana', turns, turn => ({ cities: turn >= 80 ? 10 : 6 })),
        player('bob', turns, turn => ({ cities: turn >= 90 ? 10 : 5 })),
      ]),
    )
    expect(moments).toContainEqual(
      expect.objectContaining({ kind: 'cities-first', playerId: 'ana', turn: 80, value: 10, turns: 10 }),
    )
  })

  test('skips a city race decided by fewer than three turns', () => {
    const tight = [...turns, 81].sort((a, b) => a - b)
    const moments = keyMoments(
      report(tight, [
        player('ana', tight, turn => ({ cities: turn >= 80 ? 10 : 6 })),
        player('bob', tight, turn => ({ cities: turn >= 81 ? 10 : 5 })),
      ]),
    )
    expect(moments.some(moment => moment.kind === 'cities-first')).toBe(false)
  })

  test('counts a yield lead only when it was held for ten turns to the end', () => {
    const moments = keyMoments(
      report(turns, [
        player('ana', turns, turn => ({ science: turn >= 60 ? 100 : 10, culture: turn >= 95 ? 50 : 10 })),
        player('bob', turns, () => ({ science: 40, culture: 30 })),
      ]),
    )
    expect(moments).toContainEqual(expect.objectContaining({ kind: 'science-lead', playerId: 'ana', turn: 60 }))
    expect(moments.some(moment => moment.kind === 'culture-lead')).toBe(false)
  })

  test('keeps at most six moments by rule order, then sorts them by turn', () => {
    const moments = keyMoments(
      report(
        turns,
        [
          player('ana', turns, turn => ({ cities: turn >= 70 ? 8 : 4, science: 90, culture: 10 })),
          player('bob', turns, () => ({ cities: 4, science: 20, culture: 60 })),
        ],
        [
          event('bob', 5, 'governmentChanged', { currentGovernment: civHash('GOVERNMENT_CHIEFDOM') }),
          event('ana', 50, 'ageChanged', { currentHasGoldenAge: true, previousHasGoldenAge: false }),
          event('bob', 42, 'cityBuiltItemCompleted', { itemHash: civHash('BUILDING_PYRAMIDS') }),
          event('ana', 64, 'cityOwnerChanged'),
        ],
      ),
    )
    expect(moments.map(moment => [moment.kind, moment.turn])).toEqual([
      ['science-lead', 0],
      ['culture-lead', 0],
      ['first-wonder', 42],
      ['first-golden-age', 50],
      ['first-capture', 64],
      ['cities-first', 70],
    ])
    expect(moments.find(moment => moment.kind === 'first-wonder')?.item).toBe('BUILDING_PYRAMIDS')
  })
})

describe('gold after upkeep', () => {
  const turn = (goldIncome: number | null, maintenance: number | null) => ({
    turn: 1,
    coverage: 'observed' as const,
    values: { goldIncome, maintenance } as PublicGameAnalysis['players'][number]['turns'][number]['values'],
  })

  test('takes upkeep off the same turn, also below zero, and is empty when either is missing', () => {
    const turns = [turn(200, 196), turn(10, 38), turn(200, null), turn(null, 5)]
    expect(netGoldTurns(turns).map(point => point.values.goldIncome)).toEqual([4, -28, null, null])
  })

  test('changes only what is shown, not the report that models read', () => {
    const source = {
      coverage: { turns: [1] },
      players: [{ playerId: 'p', slot: 0, turns: [turn(200, 196)] }],
      events: [],
    } as unknown as PublicGameAnalysis
    const view = canonicalAnalysisView(source, [{ playerId: 'p', displayName: 'Ana', team: null } as never])
    expect(view.subjects[0]!.turns[0]!.values.goldIncome).toBe(4)
    expect(source.players[0]!.turns[0]!.values.goldIncome).toBe(200)
  })
})
