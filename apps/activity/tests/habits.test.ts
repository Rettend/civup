import type { AcceptedGoal, Habit, OwnGame } from '../src/client/client/habit-model'
import type { BenchmarkData } from '../src/client/client/pace-review'
import type { CivupPaceSection } from '@civup/analyzer/pace'
import { describe, expect, test } from 'vite-plus/test'
import {
  comparableGames,
  findHabits,
  goalProgress,
  goalTarget,
  judgeGame,
  ownGame,
  proposeGoals,
} from '../src/client/client/habit-model'
import { recordedGame } from '../src/client/client/habit-store'

const speed = 'GAMESPEED_ONLINE'
const reference = (metric: string, turn: number | null, p50: number, n = 20, leader = 'LEADER_SAMPLE') => ({
  cohort: { leader, mode: 'squad' as const, rankBand: null, speed, source: 'archive' as const },
  metric,
  turn,
  n,
  p25: p50,
  p50,
  p75: p50,
})
const data: BenchmarkData = {
  benchmarks: [
    {
      cohort: { leader: 'LEADER_FAST', mode: 'squad', rankBand: null, speed, source: 'archive' },
      metric: 'production',
      points: [{ turn: 50, n: 12, p25: 90, p50: 100, p75: 110 }],
    },
    {
      cohort: { leader: '*', mode: 'squad', rankBand: null, speed, source: 'archive' },
      metric: 'production',
      points: [{ turn: 50, n: 40, p25: 40, p50: 50, p75: 60 }],
    },
  ],
  references: [
    reference('secondCity', null, 25),
    reference('campus', null, 40),
    reference('mines', 50, 10),
    reference('mines', 60, 20),
    reference('library', null, 50, 9),
    reference('university', null, 50, 20, '*'),
    {
      ...reference('feudalism', null, 42),
      cohort: { leader: 'LEADER_SAMPLE', mode: 'team', rankBand: null, speed, source: 'civgg' },
    },
  ],
}
const game = (index: number, values: OwnGame['values'], extra: Partial<OwnGame> = {}): OwnGame => ({
  id: String(index),
  key: `game-${index}`,
  at: index,
  leader: 'LEADER_SAMPLE',
  mode: 'squad',
  speed,
  values,
  ...extra,
})
const habits = (games: OwnGame[]) => findHabits(comparableGames(games).map(entry => judgeGame(entry, data)))
const secondCity = (turns: (number | null)[]) =>
  turns.map((turn, index) => game(index, turn == null ? [] : [['secondCity', null, turn]]))

describe('habits', () => {
  test('needs five games with the measure, and half of them the same way', () => {
    expect(habits(secondCity([32, 32, 32, 32]))).toEqual([])
    expect(habits(secondCity([32, 32, 32, 32, null, null]))).toEqual([])
    expect(habits(secondCity([32, 32, 25, 25, 25]))).toEqual([])
    const [habit] = habits(secondCity([32, 33, 34, 25, null, 25]))
    expect(habit).toMatchObject({ id: 'secondCity', tone: 'bad', games: 5, hits: 3, value: 32, median: 25 })
    expect(habit!.marks.map(mark => mark?.tone ?? null)).toEqual(['bad', 'bad', 'bad', 'even', null, 'even'])
  })

  test('includes good habits after bad ones and keeps one per measure', () => {
    const rows = Array.from({ length: 6 }, (_, index) =>
      game(index, [
        ['campus', null, 30],
        ['mines', 50, 8],
        ['mines', 60, 5],
      ]),
    )
    expect(habits(rows).map(habit => [habit.id, habit.tone])).toEqual([
      ['mines:60', 'bad'],
      ['campus', 'good'],
    ])
  })

  test('judges team games only against the same leader', () => {
    const value: OwnGame['values'] = [['production', 50, 80]]
    expect(judgeGame(game(0, value, { leader: 'LEADER_FAST' }), data).marks.get('production:50')!.tone).toBe('bad')
    expect(judgeGame(game(0, value), data).marks.size).toBe(0)
    expect(judgeGame(game(0, [['university', null, 90]]), data).marks.size).toBe(0)
    const feudalism: OwnGame['values'] = [['feudalism', null, 50]]
    for (const mode of ['duo', 'squad'] as const)
      expect(judgeGame(game(0, feudalism, { mode }), data).marks.get('feudalism')!.tone).toBe('bad')
    expect(judgeGame(game(0, feudalism, { mode: 'duel' }), data).marks.size).toBe(0)
  })

  test('does not judge against fewer than ten games', () => {
    expect(judgeGame(game(0, [['library', null, 90]]), data).marks.size).toBe(0)
    expect(judgeGame(game(0, [['secondCity', null, 90]], { mode: 'duel' }), data).marks.size).toBe(0)
  })

  test('uses the last twenty games of the most played mode and counts a game once', () => {
    const rows = Array.from({ length: 25 }, (_, index) => game(index, []))
    const duels = Array.from({ length: 3 }, (_, index) => game(100 + index, [], { mode: 'duel' }))
    const recent = comparableGames([...rows, ...duels, game(200, [], { key: 'game-24' })])
    expect(recent).toHaveLength(20)
    expect(recent[0]).toMatchObject({ key: 'game-24', at: 24 })
  })
})

describe('recorded games', () => {
  const player = (slot: number, isHuman: boolean, mines: number | null = null) => ({
    slot,
    leader: `LEADER_SAMPLE_${slot}`,
    isHuman,
    log: [],
    turns: [
      {
        turn: 50,
        mines,
        buildersBuilt: null,
        builderChargesUsed: null,
        productionPerCitizen: null,
        productionSource: null,
      },
    ],
    timings: { secondCity: 20 + slot, eraChange1: 30 },
  })
  const section = (humans: boolean[]): CivupPaceSection => ({
    speed,
    mode: 'duel',
    players: humans.map((human, slot) => player(slot, human, slot === 0 ? null : 4)),
  })

  test('leaves out missing mines and games against the AI', () => {
    expect(ownGame('a', 1, section([true, true]), 0)!.values).toEqual([['secondCity', null, 20]])
    expect(ownGame('a', 1, section([true, true]), 1)!.values).toContainEqual(['mines', 50, 4])
    expect(ownGame('a', 1, section([true, false]), 0)).toBeNull()
  })

  test('leaves out games that end before turn ten or before the first city', () => {
    const recording = (last: number, founded: number) => {
      const base = section([true, true])
      const turns = Array.from({ length: last }, (_, index) => index + 1)
      const own = {
        ...base.players[0]!,
        log: turns.map(turn => ({ turn, metrics: { cities: Number(turn >= founded), production: turn } })),
        turns: turns.map(turn => ({ ...base.players[0]!.turns[0]!, turn })),
        timings: {},
      }
      return ownGame('a', 1, { ...base, players: [own, base.players[1]!] }, 0)
    }
    expect(recording(1, 2)).toBeNull()
    expect(recording(9, 1)).toBeNull()
    expect(recording(12, 99)).toBeNull()
    expect(recording(10, 1)!.values).toEqual([['production', 10, 10]])
    expect(recording(20, 11)!.values).toEqual([['production', 20, 20]])
  })

  test('uses the Steam seat across name changes, even when a rival takes the old name', () => {
    const report = (names: string[]) => ({
      pace: section([true, true]),
      players: names.map((playerName, slot) => ({ slot, identities: [{ playerName }] })),
    })
    expect(recordedGame('a', 1, report(['Bo', 'Ana']), 1)?.leader).toBe('LEADER_SAMPLE_1')
    expect(recordedGame('b', 2, report(['Ana', 'Cy']), 1)?.leader).toBe('LEADER_SAMPLE_1')
    expect(recordedGame('c', 3, report(['Ana', 'Cy']), null)).toBeNull()
  })
})

describe('goals', () => {
  const habit = (metric: string, gap: number, value: number, median: number, turn: number | null = null): Habit => ({
    id: turn == null ? metric : `${metric}:${turn}`,
    metric,
    turn,
    tone: gap < 0 ? 'bad' : 'good',
    marks: [],
    games: 8,
    hits: 6,
    value,
    median,
    gap,
  })
  const games = [game(1, [])]
  const goal = (extra: Partial<AcceptedGoal> = {}): AcceptedGoal => ({
    metric: 'secondCity',
    turn: null,
    mode: 'squad',
    speed,
    target: 28,
    from: 32,
    acceptedAt: 10,
    before: [],
    ...extra,
  })

  test('aims at the typical value, or halfway when far from it', () => {
    expect(goalTarget({ value: 30, median: 26, gap: -0.15, turn: null })).toBe(26)
    expect(goalTarget({ value: 40, median: 26, gap: -0.54, turn: null })).toBe(33)
    expect(goalTarget({ value: 6, median: 40, gap: -0.85, turn: 50 })).toBe(23)
    expect(goalTarget({ value: 1, median: 2, gap: -0.5, turn: 30 })).toBe(2)
  })

  test('proposes at most two, from different parts of the game', () => {
    const list = [
      habit('productionPerCitizen', -0.9, 1, 4, 50),
      habit('mines', -0.8, 2, 10, 50),
      habit('buildersBuilt', -0.5, 6, 12, 50),
      habit('secondCity', -0.3, 33, 25),
      habit('campus', -0.2, 48, 40),
    ]
    expect(proposeGoals(list, games, [], []).map(entry => entry.metric)).toEqual(['mines', 'secondCity'])
    expect(proposeGoals(list, games, [goal()], []).map(entry => entry.metric)).toEqual(['mines'])
    const dismissed = [{ id: 'mines:50', mode: 'squad' as const, speed, at: 0 }]
    expect(proposeGoals(list, games, [], dismissed).map(entry => entry.metric)).toEqual(['buildersBuilt', 'secondCity'])
    const later = Array.from({ length: 10 }, (_, index) => game(index + 1, []))
    expect(proposeGoals(list, later, [], dismissed)[0]!.metric).toBe('mines')
    expect(proposeGoals([habit('campus', 0.3, 30, 40)], games, [], [])).toEqual([])
  })

  test('counts only new games of the same mode that recorded the measure', () => {
    const rows = [
      game(5, [['secondCity', null, 20]]),
      game(11, [['secondCity', null, 20]], { key: 'old' }),
      game(12, [['secondCity', null, 28]]),
      game(13, []),
      game(14, [['secondCity', null, 20]], { mode: 'duel' }),
      game(15, [['secondCity', null, 29]]),
    ]
    expect(goalProgress(goal({ before: ['old'] }), rows)).toEqual({
      games: [
        { key: 'game-12', value: 28, hit: true },
        { key: 'game-15', value: 29, hit: false },
      ],
      hits: 1,
      reached: false,
    })
    expect(goalProgress(goal(), [])).toEqual({ games: [], hits: 0, reached: false })
  })

  test('is reached at four of five games and stays reached', () => {
    const turns = [40, 40, 27, 28, 40, 26, 25, 40, 40, 40]
    const rows = turns.map((turn, index) => game(20 + index, [['secondCity', null, turn]]))
    expect(goalProgress(goal(), rows.slice(0, 6)).reached).toBe(false)
    const progress = goalProgress(goal(), rows)
    expect(progress.reached).toBe(true)
    expect(progress.games.map(entry => entry.value)).toEqual([27, 28, 40, 26, 25])
  })
})
