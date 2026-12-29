import type { CivggGame, CivggSeat } from './build.ts'
import { describe, expect, test } from 'bun:test'
import { buildLeaderGuide, civggSeats } from './build.ts'
import { selectLeaderGuide } from './select.ts'

function seat(
  index: number,
  leader: string,
  turns = 80,
  build = ['DISTRICT_CAMPUS', 'BUILDING_MONUMENT', 'DISTRICT_CAMPUS', 'DISTRICT_HARBOR'],
): CivggSeat {
  return {
    type: 'PLAYER',
    player_index: index,
    team: index % 2,
    leader_key: leader,
    stats: {
      series: { science: Array.from({ length: turns }, (_, turn) => turn) },
      milestones: [{ kind: 'civic', key: 'CIVIC_EARLY_EMPIRE', turn: 20 + index }],
      cities: [
        { turn: 1, name: 'Capital', capital: true },
        { turn: 12, name: 'Second' },
      ],
      governors: [{ turn: 20, key: 'GOVERNOR_THE_EDUCATOR', event: 'appointed' }],
      government: [{ turn: 31, key: 'GOVERNMENT_AUTOCRACY' }],
      pantheon: { turn: 18, key: 'BELIEF_GOD_OF_THE_SEA' },
    },
    build_order: [
      ...build.map((key, turn) => ({
        turn: 10 + turn,
        key,
        kind: key.startsWith('DISTRICT_') ? 'districtStart' : 'building',
        city: 'Capital',
      })),
      { turn: 14, key: 'DISTRICT_CAMPUS', kind: 'districtEnd', city: 'Capital' },
      { turn: 15, key: 'DISTRICT_GOVERNMENT', kind: 'districtStart', city: 'Second' },
      { turn: 16, key: 'DISTRICT_THEATER', kind: 'districtStart', city: 'Capital' },
    ],
  }
}
const EIGHT = ['LEADER_A', 'LEADER_B', 'LEADER_C', 'LEADER_D', 'LEADER_E', 'LEADER_F', 'LEADER_G', 'LEADER_H']
function game(id: number, leaders = EIGHT, winner = 0, turns = 80): CivggGame {
  return {
    game: { id, game_speed: 'GAMESPEED_ONLINE', winner_team: winner },
    players: leaders.map((leader, index) => seat(index, leader, turns)),
  }
}

describe('leader guide', () => {
  test('reads the first three different districts started in any city', () => {
    const [first] = civggSeats(game(1))
    expect(first!.openers.districtOrder).toEqual({
      keys: ['DISTRICT_CAMPUS', 'DISTRICT_HARBOR', 'DISTRICT_GOVERNMENT'],
      turn: 15,
    })
    expect(first).toMatchObject({ mode: 'squad', won: true, phase: 'mid' })
    const unnamed = { ...game(2), players: [seat(0, 'LEADER_A', 80, ['DISTRICT_CAMPUS', 'DISTRICT_UNNAMED'])] }
    unnamed.players[0]!.build_order![1]!.key = 'UNKNOWN_1'
    expect(civggSeats(unnamed)[0]!.openers.districtOrder).toBeUndefined()
    const short = { ...game(4), players: [seat(0, 'LEADER_A')] }
    short.players[0]!.build_order = short.players[0]!.build_order!.slice(0, 4)
    expect(civggSeats(short)[0]!.openers.districtOrder).toBeUndefined()
    expect(civggSeats({ ...game(3), game: { ...game(3).game, scrapped: true } })).toEqual([])
  })

  test('computes shares, win rates and typical turns, and leaves out small samples', () => {
    const games = Array.from({ length: 12 }, (_, i) => game(i, EIGHT, i % 3 === 0 ? 1 : 0, i < 6 ? 60 : 100))
    games.push(game(99, ['LEADER_RARE', 'LEADER_B']))
    const guide = buildLeaderGuide(games)
    const a = guide.entries.find(entry => entry.leader === 'LEADER_A' && entry.mode === 'squad')!
    expect(a.games).toBe(12)
    expect(a.openers[0]).toEqual({
      id: 'firstDistrict',
      choices: [{ keys: ['DISTRICT_CAMPUS'], n: 12, share: 1, decided: 12, winRate: 0.667, medianTurn: 10 }],
    })
    expect(a.phases).toEqual([
      { id: 'early', n: 6, winRate: 0.667 },
      { id: 'late', n: 6, winRate: 0.667 },
    ])
    expect(a.timings).toContainEqual({ id: 'earlyEmpire', n: 12, p50: 20 })
    expect(a.timings.some(timing => timing.id === 'religion')).toBe(false)
    expect(guide.entries.some(entry => entry.leader === 'LEADER_RARE')).toBe(false)
    expect(guide.entries.find(entry => entry.leader === '*' && entry.mode === 'squad')).toMatchObject({
      games: 96,
      openers: [],
      phases: [],
    })
  })

  test('falls back to the leader in any mode, and to every leader only for timings', () => {
    const guide = buildLeaderGuide([
      ...Array.from({ length: 6 }, (_, i) => game(i)),
      ...Array.from({ length: 3 }, (_, i) => game(20 + i, ['LEADER_Y', 'LEADER_Z'])),
    ])
    const known = selectLeaderGuide(guide, { leader: 'LEADER_A', mode: 'duo' })
    expect(known.openers).toMatchObject({ leader: 'LEADER_A', mode: null, games: 6 })
    expect(known.phases).toBeNull()
    expect(selectLeaderGuide(guide, { leader: 'LEADER_Z', mode: 'squad' })).toMatchObject({
      openers: null,
      timings: { leader: '*', mode: 'squad', games: 48 },
    })
    expect(selectLeaderGuide(guide, { leader: null, mode: 'ffa' }).timings).toBeNull()
  })
})
