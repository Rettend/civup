import type { StoredLeaderRecord, StoredRecentResult } from '../../src/services/player-summary/summaries.ts'
import type { PlayerTagInput } from '../../src/services/player-summary/tags.ts'
import type { PublicModeRank } from '@civup/session/public-statistics'
import { describe, expect, test } from 'bun:test'
import { playerTags } from '../../src/services/player-summary/tags.ts'

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const NOW = 1_800_000_000_000

/** Newest first; `w` is a win and `l` a loss, one game a day before `start`. */
function results(pattern: string, start = NOW - HOUR, leaderOf = (index: number) => `leader-${index % 3}`) {
  return [...pattern].map((result, index): StoredRecentResult => ({
    matchId: `m${index}`,
    at: start - index * DAY,
    seasonId: 'season',
    mode: 'duel',
    leaderId: leaderOf(index),
    won: result === 'w',
    placement: result === 'w' ? 1 : 2,
    ratingChange: null,
  }))
}

function rank(position: number | null): PublicModeRank {
  return {
    mode: 'duel',
    system: 'rp',
    rating: 1000,
    rank: position,
    games: 20,
    wins: 10,
    tier: null,
    divisionMinimum: null,
    label: null,
    peak: null,
    averageEnemy: null,
  }
}

function tags(input: Partial<PlayerTagInput>) {
  const recent = input.recent ?? []
  return playerTags({
    recent,
    leaders: [],
    lastPlayedAt: recent[0]?.at ?? null,
    rankedGames: 20,
    rank: null,
    context: 'profile',
    now: NOW,
    ...input,
  })
}

const ids = (input: Partial<PlayerTagInput>) => tags(input).map(tag => tag.id)

describe('form', () => {
  test('three results in a row is a streak and two is a mood', () => {
    expect(tags({ recent: results('wwwl') })).toEqual([{ id: 'hot-streak', values: { games: 3 }, sample: null }])
    expect(ids({ recent: results('wwl') })).toEqual(['good-mood'])
    expect(tags({ recent: results('lllll') })).toEqual([{ id: 'cold-streak', values: { games: 5 }, sample: null }])
    expect(tags({ recent: results('llw') })).toEqual([{ id: 'bad-mood', values: { matchId: 'm0' }, sample: null }])
    expect(ids({ recent: [] })).toEqual([])
  })

  test('in a lobby, a game after 12 hours is the first of the day and after 30 days a return', () => {
    const lobby = (sinceLast: number) => ids({ recent: results('wl'), lastPlayedAt: NOW - sinceLast, context: 'lobby' })
    expect(lobby(12 * HOUR - 1)).toEqual(['good-mood'])
    expect(lobby(12 * HOUR)).toEqual(['first-game-today', 'good-mood'])
    expect(lobby(30 * DAY - 1)).toEqual(['first-game-today', 'good-mood'])
    expect(tags({ recent: results('wl'), lastPlayedAt: NOW - 30 * DAY, context: 'lobby' })[0]).toEqual({
      id: 'back-after-break',
      values: { days: 30 },
      sample: null,
    })
    expect(lobby(30 * DAY)).toEqual(['back-after-break', 'good-mood'])
  })

  test('on a profile, a return is a recent game 30 days after the one before it', () => {
    const profile = (gap: number, sinceLast: number) => {
      const recent = results('ww', NOW - sinceLast)
      recent[1]!.at = recent[0]!.at - gap
      return ids({ recent })
    }
    expect(profile(30 * DAY, 7 * DAY)).toEqual(['back-after-break', 'good-mood'])
    expect(profile(30 * DAY - 1, DAY)).toEqual(['good-mood'])
    expect(profile(30 * DAY, 7 * DAY + 1)).toEqual(['good-mood'])
    // Time since the last game alone says nothing on a profile.
    expect(profile(DAY, 60 * DAY)).toEqual(['good-mood'])
  })
})

describe('ranking', () => {
  test('top 10 comes from the ladder position', () => {
    expect(tags({ rank: rank(10) })).toEqual([{ id: 'top-10', values: { position: 10 }, sample: null }])
    expect(ids({ rank: rank(11) })).toEqual([])
    expect(ids({ rank: rank(null) })).toEqual([])
  })

  test('new to Ranked is fewer than five ranked games, even while ratings are hidden', () => {
    expect(tags({ rankedGames: 4 })).toEqual([{ id: 'new-to-ranked', values: { games: 4 }, sample: null }])
    expect(ids({ rankedGames: 5 })).toEqual([])
  })
})

describe('leaders', () => {
  const records = (...games: number[]): StoredLeaderRecord[] =>
    games.map((count, index) => [`leader-${index}`, count, 0])

  test('half the games on one or two leaders is a specialist', () => {
    expect(tags({ leaders: records(5, 1, 1, 1, 1, 1) })).toEqual([
      { id: 'specialist', values: { leaderId: 'leader-0', share: 50 }, sample: null },
    ])
    expect(tags({ leaders: records(3, 2, 1, 1, 1, 1, 1) })).toEqual([
      { id: 'specialist', values: { leaderId: 'leader-0', secondLeaderId: 'leader-1', share: 50 }, sample: null },
    ])
  })

  test('a main stands out on a quarter of the games', () => {
    expect(tags({ leaders: records(3, 1, 1, 1, 1, 1, 1, 1, 1, 1) })).toEqual([
      { id: 'main', values: { leaderId: 'leader-0', games: 3 }, sample: null },
    ])
    // Two leaders level with each other.
    expect(ids({ leaders: records(3, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1) })).toEqual([])
    // Below a quarter.
    expect(ids({ leaders: records(2, 1, 1, 1, 1, 1, 1, 1, 1) })).toEqual([])
    // Too few games to say.
    expect(ids({ leaders: records(9) })).toEqual([])
  })

  test('ten different leaders in the last 20 games is flexible', () => {
    const recent = (leaders: number) => results('wl'.repeat(10), NOW - HOUR, index => `leader-${index % leaders}`)
    expect(tags({ recent: recent(10) })[0]).toEqual({
      id: 'flexible',
      values: { leaders: 10, games: 20 },
      sample: null,
    })
    expect(ids({ recent: recent(9) })).toEqual(['good-mood'])
  })
})

test('at most three tags, the most notable first', () => {
  expect(
    ids({
      recent: results('wwwl'),
      lastPlayedAt: NOW - 40 * DAY,
      context: 'lobby',
      rank: rank(3),
      rankedGames: 3,
      leaders: [['leader-0', 10, 5]],
    }),
  ).toEqual(['top-10', 'hot-streak', 'back-after-break'])
})
