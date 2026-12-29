import type { DraftSeat } from '../src/types.ts'
import { describe, expect, test } from 'bun:test'
import {
  civBlitz2v2,
  civBlitzFfa,
  default1v1,
  default2v2,
  default3v3,
  default4v4,
  default5v5,
  default6v6,
  defaultFfa,
  defaultFfaBlindPick,
  defaultFfaSimultaneous,
  formatDraftStepLabel,
  getBanCountForModeChange,
  getDefaultBanCount,
  getDraftFormat,
  isCivBlitzFormatId,
  redDeath2v2,
  redDeath2v2BlindPick,
  redDeath4v4,
  redDeath5v5,
  redDeath6v6,
  resolveBanCount,
} from '../src/draft-formats.ts'

test('generates exactly the configured bans and keeps the pick order for every leader draft', () => {
  for (const [mode, seats, captains] of [
    ['1v1', 2, 2],
    ['2v2', 4, 2],
    ['2v2', 6, 3],
    ['2v2', 8, 4],
    ['3v3', 6, 2],
    ['4v4', 8, 2],
    ['5v5', 10, 2],
    ['6v6', 12, 2],
    ['ffa', 12, 12],
  ] as const) {
    for (const blindPicks of [false, true]) {
      for (const blindBans of [false, true]) {
        const format = getDraftFormat(mode, { blindBans, blindPicks, seatCount: seats })
        const picks = format.getSteps(seats).filter(step => step.action === 'pick')
        for (let count = 0; count <= 5; count++) {
          const steps = format.getSteps(seats, count)
          const totals = Array<number>(seats).fill(0)
          for (const step of steps) {
            if (step.action !== 'ban') continue
            expect(step.count).toBeGreaterThan(0)
            for (const index of totals.keys())
              if (step.seats === 'all' || step.seats.includes(index)) totals[index] = totals[index]! + step.count
          }
          expect(totals).toEqual(totals.map((_, index) => (index < captains ? count : 0)))
          expect(steps.filter(step => step.action === 'pick')).toEqual(picks)
          if (count === 0) expect(steps).toEqual(picks)
        }
      }
    }
  }
  expect(defaultFfaSimultaneous.getSteps(12, 0)).toEqual([{ action: 'pick', seats: 'all', count: 1, timer: 60 }])
})

const duelSeats: DraftSeat[] = [
  { playerId: 'p1', displayName: 'Player 1', team: 0 },
  { playerId: 'p2', displayName: 'Player 2', team: 1 },
]

const teamerSeats: DraftSeat[] = [
  { playerId: 'a1', displayName: 'A1', team: 0 },
  { playerId: 'b1', displayName: 'B1', team: 1 },
  { playerId: 'a2', displayName: 'A2', team: 0 },
  { playerId: 'b2', displayName: 'B2', team: 1 },
  { playerId: 'a3', displayName: 'A3', team: 0 },
  { playerId: 'b3', displayName: 'B3', team: 1 },
]

const teamer4v4Seats: DraftSeat[] = [
  { playerId: 'a1', displayName: 'A1', team: 0 },
  { playerId: 'b1', displayName: 'B1', team: 1 },
  { playerId: 'a2', displayName: 'A2', team: 0 },
  { playerId: 'b2', displayName: 'B2', team: 1 },
  { playerId: 'a3', displayName: 'A3', team: 0 },
  { playerId: 'b3', displayName: 'B3', team: 1 },
  { playerId: 'a4', displayName: 'A4', team: 0 },
  { playerId: 'b4', displayName: 'B4', team: 1 },
]

const teamer5v5Seats: DraftSeat[] = [
  { playerId: 'a1', displayName: 'A1', team: 0 },
  { playerId: 'b1', displayName: 'B1', team: 1 },
  { playerId: 'a2', displayName: 'A2', team: 0 },
  { playerId: 'b2', displayName: 'B2', team: 1 },
  { playerId: 'a3', displayName: 'A3', team: 0 },
  { playerId: 'b3', displayName: 'B3', team: 1 },
  { playerId: 'a4', displayName: 'A4', team: 0 },
  { playerId: 'b4', displayName: 'B4', team: 1 },
  { playerId: 'a5', displayName: 'A5', team: 0 },
  { playerId: 'b5', displayName: 'B5', team: 1 },
]

const ffaSeats: DraftSeat[] = [
  { playerId: 'p1', displayName: 'Player 1' },
  { playerId: 'p2', displayName: 'Player 2' },
  { playerId: 'p3', displayName: 'Player 3' },
]

const visibleTeamBanSteps = [
  { action: 'ban', seats: [0], count: 1, timer: 45 },
  { action: 'ban', seats: [1], count: 2, timer: 45 },
  { action: 'ban', seats: [0], count: 2, timer: 45 },
  { action: 'ban', seats: [1], count: 1, timer: 45 },
] as const

describe('draft formats', () => {
  test('2v2 full roster groups the back-to-back Team B picks with a double timer', () => {
    expect(default2v2.getSteps(4)[2]).toEqual({
      action: 'pick',
      seats: [1, 3],
      count: 1,
      timer: 120,
      fallbackTimer: 60,
    })
    expect(
      default2v2
        .getSteps(4)
        .slice(1)
        .map(step => step.seats),
    ).toEqual([[0], [1, 3], [2]])
  })

  test('2v2v2v2 uses four captains for bans and a 12344321 snake', () => {
    expect(default2v2.getSteps(8)[0]).toEqual({ action: 'ban', seats: [0, 1, 2, 3], count: 3, timer: 120 })
    expect(
      default2v2
        .getSteps(8)
        .slice(1)
        .map(step => step.seats),
    ).toEqual([[0], [1], [2], [3, 7], [6], [5], [4]])
  })

  test('2v2v2 uses three captains for bans and a 123321 snake', () => {
    expect(default2v2.getSteps(6)[0]).toEqual({ action: 'ban', seats: [0, 1, 2], count: 3, timer: 120 })
    expect(
      default2v2
        .getSteps(6)
        .slice(1)
        .map(step => step.seats),
    ).toEqual([[0], [1], [2, 5], [4], [3]])
  })

  test('3v3 full roster groups adjacent same-team picks', () => {
    expect(default3v3.getSteps(6)[2]).toEqual({ action: 'pick', seats: [1, 3], count: 1, timer: 60 })
    expect(
      default3v3
        .getSteps(6)
        .slice(1)
        .map(step => step.seats),
    ).toEqual([[0], [1, 3], [2, 4], [5]])
  })

  test('4v4 full roster groups adjacent same-team picks', () => {
    expect(
      default4v4
        .getSteps(8)
        .slice(1)
        .map(step => step.seats),
    ).toEqual([[0], [1, 3], [2], [5], [4, 6], [7]])
  })

  test('5v5 uses the expanded two-team pick order', () => {
    expect(
      default5v5
        .getSteps(10)
        .slice(1)
        .map(step => step.seats),
    ).toEqual([[0], [1, 3], [2], [5], [4, 6], [7], [8], [9]])
  })

  test('6v6 uses the expanded 12-seat pick order', () => {
    expect(
      default6v6
        .getSteps(12)
        .slice(1)
        .map(step => step.seats),
    ).toEqual([[0], [1, 3], [2], [5], [4, 6], [7, 9], [8, 10], [11]])
  })

  test('FFA opens with two blind bans each', () => {
    expect(defaultFfa.getSteps(8)[0]).toEqual({ action: 'ban', seats: 'all', count: 2, timer: 120 })
  })

  test('defaults to two bans in every FFA format and three in 1v1 and team formats', () => {
    expect(getDefaultBanCount('ffa')).toBe(2)
    expect(getDefaultBanCount('1v1')).toBe(3)
    expect(getDefaultBanCount('4v4')).toBe(3)
    const ffaFormats = [
      getDraftFormat('ffa'),
      getDraftFormat('ffa', { simultaneousPick: true }),
      getDraftFormat('ffa', { blindPicks: true }),
      getDraftFormat('ffa', { blindBans: false }),
      getDraftFormat('ffa', { blindBans: false, simultaneousPick: true }),
      getDraftFormat('ffa', { blindBans: false, blindPicks: true }),
    ]
    expect(new Set(ffaFormats.map(format => format.id)).size).toBe(6)
    for (const format of ffaFormats) {
      expect(format.getSteps(8)[0]).toEqual({ action: 'ban', seats: 'all', count: 2, timer: 120 })
      expect(format.getSteps(8, 3)[0]).toEqual({ action: 'ban', seats: 'all', count: 3, timer: 120 })
      expect(format.getSteps(8, 5)[0]).toEqual({ action: 'ban', seats: 'all', count: 5, timer: 120 })
      expect(format.getSteps(8, 0)[0]?.action).toBe('pick')
    }

    const banTotal = (steps: { action: string; count: number }[]) =>
      steps.filter(step => step.action === 'ban').reduce((total, step) => total + step.count, 0)
    expect(banTotal(getDraftFormat('1v1').getSteps(2))).toBe(3)
    expect(banTotal(getDraftFormat('1v1', { blindBans: false, seatCount: 2 }).getSteps(2))).toBe(6)
    expect(banTotal(getDraftFormat('1v1', { blindBans: false, blindPicks: true, seatCount: 2 }).getSteps(2))).toBe(6)
    expect(banTotal(getDraftFormat('3v3').getSteps(6))).toBe(3)
    expect(banTotal(getDraftFormat('3v3', { blindBans: false, seatCount: 6 }).getSteps(6))).toBe(6)
    expect(banTotal(getDraftFormat('2v2', { blindPicks: true, seatCount: 6 }).getSteps(6))).toBe(3)
  })

  test('carries chosen ban counts across mode changes and moves defaults to the new mode default', () => {
    expect(resolveBanCount('ffa', undefined)).toBe(2)
    expect(resolveBanCount('1v1', undefined)).toBe(3)
    expect(resolveBanCount('ffa', 0)).toBe(0)
    expect(resolveBanCount('ffa', 7)).toBe(2)
    expect(getBanCountForModeChange('ffa', '1v1', undefined)).toBe(3)
    expect(getBanCountForModeChange('ffa', '1v1', 2)).toBe(3)
    expect(getBanCountForModeChange('1v1', 'ffa', 3)).toBe(2)
    expect(getBanCountForModeChange('2v2', '4v4', 3)).toBe(3)
    for (const banCount of [0, 1, 4, 5]) {
      expect(getBanCountForModeChange('ffa', '1v1', banCount)).toBe(banCount)
      expect(getBanCountForModeChange('3v3', 'ffa', banCount)).toBe(banCount)
    }
    expect(getBanCountForModeChange('ffa', '1v1', 3)).toBe(3)
    expect(getBanCountForModeChange('1v1', 'ffa', 2)).toBe(2)
  })

  test('FFA defaults to seat-order picks', () => {
    expect(
      defaultFfa
        .getSteps(4)
        .slice(1)
        .map(step => step.seats),
    ).toEqual([[0], [1], [2], [3]])
  })

  test('FFA simultaneous format uses one shared pick step', () => {
    expect(defaultFfaSimultaneous.getSteps(8)[1]).toEqual({ action: 'pick', seats: 'all', count: 1, timer: 60 })
  })

  test('resolves the simultaneous FFA format when requested', () => {
    expect(getDraftFormat('ffa', { simultaneousPick: true })).toBe(defaultFfaSimultaneous)
    const visible = getDraftFormat('ffa', { simultaneousPick: true, blindBans: false })
    expect(visible.blindBans).toBe(false)
    expect(visible.getSteps(8, 0)).toEqual(defaultFfaSimultaneous.getSteps(8, 0))
    expect(visible.getSteps(8, 5)).toEqual(defaultFfaSimultaneous.getSteps(8, 5))
  })

  test('blind pick supersedes simultaneous FFA picks', () => {
    const format = getDraftFormat('ffa', { simultaneousPick: true, blindPicks: true })
    expect(format).toBe(defaultFfaBlindPick)
    expect(format.getSteps(3)[1]).toEqual({
      action: 'pick',
      seats: 'all',
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 0,
      fallbackPickOrder: [0, 1, 2],
    })
  })

  test('keeps blind bans enabled by default for team drafts', () => {
    expect(getDraftFormat('3v3').blindBans).toBe(true)
  })

  test('returns the visible-ban team format when blind bans are disabled', () => {
    const format = getDraftFormat('3v3', { blindBans: false, seatCount: 6 })
    expect(format.blindBans).toBe(false)
    expect(format.id).toBe('default-3v3-visible-bans')
  })

  test('resolves blind-ban and draft-ban variants with blind pick enabled', () => {
    const blindBanBlindPick = getDraftFormat('3v3', { blindPicks: true, seatCount: 6 })
    const draftBanBlindPick = getDraftFormat('3v3', { blindBans: false, blindPicks: true, seatCount: 6 })

    expect(blindBanBlindPick.blindBans).toBe(true)
    expect(blindBanBlindPick.getSteps(6)[1]?.blind).toBe(true)
    expect(draftBanBlindPick.blindBans).toBe(false)
    expect(draftBanBlindPick.getSteps(6).slice(0, 4)).toEqual(visibleTeamBanSteps)
    expect(draftBanBlindPick.getSteps(6)[4]?.blind).toBe(true)
  })

  test('resolves draft-ban FFA with blind pick enabled', () => {
    const format = getDraftFormat('ffa', { blindBans: false, blindPicks: true, seatCount: 3 })
    const steps = format.getSteps(3)

    expect(format.blindBans).toBe(false)
    expect(steps[0]).toEqual({ action: 'ban', seats: 'all', count: 2, timer: 120 })
    expect(steps[1]).toEqual({
      action: 'pick',
      seats: 'all',
      count: 1,
      timer: 60,
      blind: true,
      blindPickRound: 0,
      fallbackPickOrder: [0, 1, 2],
    })
  })

  test('returns the visible-ban 1v1 format when blind bans are disabled', () => {
    const format = getDraftFormat('1v1', { blindBans: false, seatCount: 2 })
    expect(format.blindBans).toBe(false)
    expect(format.id).toBe('default-1v1-visible-bans')
  })

  test('2v2 visible bans keep 3 bans each with the 122112 captain sequence', () => {
    const format = getDraftFormat('2v2', { blindBans: false, seatCount: 4 })
    const steps = format.getSteps(4)

    expect(format.blindBans).toBe(false)
    expect(format.id).toBe('default-2v2-visible-bans')
    expect(steps.slice(0, 4)).toEqual(visibleTeamBanSteps)
    expect(steps.slice(4).map(step => step.seats)).toEqual([[0], [1, 3], [2]])
  })

  test('visible bans alternate up to six bans per captain', () => {
    const team = getDraftFormat('3v3', { blindBans: false, seatCount: 6 })
      .getSteps(6, 6)
      .filter(step => step.action === 'ban')
    expect(team.map(step => [step.seats, step.count])).toEqual([
      [[0], 1],
      [[1], 2],
      [[0], 2],
      [[1], 2],
      [[0], 2],
      [[1], 2],
      [[0], 1],
    ])
    const duel = getDraftFormat('1v1', { blindBans: false, seatCount: 2 })
      .getSteps(2, 6)
      .filter(step => step.action === 'ban')
    expect(duel.map(step => (step.seats === 'all' ? null : step.seats[0]))).toEqual([
      0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1,
    ])
  })

  test('1v1 visible bans alternate one at a time before picks', () => {
    const steps = getDraftFormat('1v1', { blindBans: false, seatCount: 2 }).getSteps(2)
    expect(steps.slice(0, 6)).toEqual([
      { action: 'ban', seats: [0], count: 1, timer: 45 },
      { action: 'ban', seats: [1], count: 1, timer: 45 },
      { action: 'ban', seats: [0], count: 1, timer: 45 },
      { action: 'ban', seats: [1], count: 1, timer: 45 },
      { action: 'ban', seats: [0], count: 1, timer: 45 },
      { action: 'ban', seats: [1], count: 1, timer: 45 },
    ])
    expect(steps.slice(6).map(step => step.seats)).toEqual([[0], [1]])
  })

  test('3v3 visible bans follow the 122112 captain sequence before picks', () => {
    const steps = getDraftFormat('3v3', { blindBans: false, seatCount: 6 }).getSteps(6)
    expect(steps.slice(0, 4)).toEqual(visibleTeamBanSteps)
    expect(steps.slice(4).map(step => step.seats)).toEqual([[0], [1, 3], [2, 4], [5]])
  })

  test('4v4 visible bans use the same 122112 captain sequence before picks', () => {
    const steps = getDraftFormat('4v4', { blindBans: false, seatCount: 8 }).getSteps(8)
    expect(steps.slice(0, 4)).toEqual(visibleTeamBanSteps)
    expect(steps.slice(4).map(step => step.seats)).toEqual([[0], [1, 3], [2], [5], [4, 6], [7]])
  })

  test('5v5 visible bans use the same 122112 captain sequence before picks', () => {
    const steps = getDraftFormat('5v5', { blindBans: false, seatCount: 10 }).getSteps(10)
    expect(steps.slice(0, 4)).toEqual(visibleTeamBanSteps)
    expect(steps.slice(4).map(step => step.seats)).toEqual([[0], [1, 3], [2], [5], [4, 6], [7], [8], [9]])
  })

  test('6v6 visible bans use the same 122112 captain sequence before picks', () => {
    const steps = getDraftFormat('6v6', { blindBans: false, seatCount: 12 }).getSteps(12)
    expect(steps.slice(0, 4)).toEqual(visibleTeamBanSteps)
    expect(steps.slice(4).map(step => step.seats)).toEqual([[0], [1, 3], [2], [5], [4, 6], [7, 9], [8, 10], [11]])
  })

  test('ignores visible bans for unsupported 2v2 multi-team drafts', () => {
    expect(getDraftFormat('2v2', { blindBans: false, seatCount: 8 })).toBe(default2v2)
  })

  test('Red Death 2v2 uses no bans and snakes across two teams for 4 players', () => {
    expect(redDeath2v2.getSteps(4).map(step => step.seats)).toEqual([[0], [1], [3], [2]])
  })

  test('Red Death 2v2 uses four-team snake order for 8 players', () => {
    expect(redDeath2v2.getSteps(8).map(step => step.seats)).toEqual([[0], [1], [2], [3], [7], [6], [5], [4]])
  })

  test('Red Death 2v2 uses three-team snake order for 6 players', () => {
    expect(redDeath2v2.getSteps(6).map(step => step.seats)).toEqual([[0], [1], [2], [5], [4], [3]])
  })

  test('Red Death 4v4 removes bans and keeps the 4v4 snake pick order', () => {
    expect(redDeath4v4.getSteps(8).map(step => step.seats)).toEqual([[0], [1], [3], [2], [5], [4], [6], [7]])
  })

  test('Red Death 5v5 keeps the 5v5 pick order without bans', () => {
    expect(redDeath5v5.getSteps(10).map(step => step.seats)).toEqual([[0], [1], [3], [2], [5], [4], [6], [7], [8], [9]])
  })

  test('Red Death 6v6 keeps the 6v6 pick order without bans', () => {
    expect(redDeath6v6.getSteps(12).map(step => step.seats)).toEqual([
      [0],
      [1],
      [3],
      [2],
      [5],
      [4],
      [6],
      [7],
      [9],
      [8],
      [10],
      [11],
    ])
  })

  test('resolves the Red Death 2v2 format when requested', () => {
    expect(getDraftFormat('2v2', { redDeath: true })).toBe(redDeath2v2)
  })

  test('resolves Red Death blind pick formats when requested', () => {
    const format = getDraftFormat('2v2', { redDeath: true, blindPicks: true })
    expect(format).toBe(redDeath2v2BlindPick)
    expect(format.getSteps(4)).toEqual([
      {
        action: 'pick',
        seats: 'all',
        count: 1,
        timer: 30,
        blind: true,
        blindPickRound: 0,
        fallbackPickOrder: [0, 1, 3, 2],
      },
    ])
  })

  test('resolves the Red Death 6v6 format when requested', () => {
    expect(getDraftFormat('6v6', { redDeath: true })).toBe(redDeath6v6)
  })

  test('resolves CivBlitz formats with one hidden kit step', () => {
    expect(getDraftFormat('2v2', { civBlitz: true })).toBe(civBlitz2v2)
    expect(getDraftFormat('ffa', { civBlitz: true })).toBe(civBlitzFfa)
    expect(isCivBlitzFormatId(civBlitz2v2.id)).toBe(true)
    expect(civBlitz2v2.blindBans).toBe(false)
    expect(civBlitz2v2.getSteps(4)).toEqual([
      {
        action: 'pick',
        seats: 'all',
        count: 1,
        timer: 60,
        blind: true,
        blindPickRound: 0,
        civBlitz: true,
        civBlitzCategories: ['civilizationAbility', 'leaderAbility', 'infrastructure', 'unit'],
      },
    ])
  })
})

describe('formatDraftStepLabel', () => {
  test('labels visible duel bans by team side', () => {
    const steps = getDraftFormat('1v1', { blindBans: false, seatCount: 2 }).getSteps(2)
    expect(steps.slice(0, 6).map(step => formatDraftStepLabel(step, duelSeats))).toEqual([
      'BAN T1',
      'BAN T2',
      'BAN T1',
      'BAN T2',
      'BAN T1',
      'BAN T2',
    ])
  })

  test('labels visible team bans by captain team', () => {
    const steps = getDraftFormat('3v3', { blindBans: false, seatCount: 6 }).getSteps(6)
    expect(steps.slice(0, 4).map(step => formatDraftStepLabel(step, teamerSeats))).toEqual([
      'BAN T1',
      'BAN T2',
      'BAN T1',
      'BAN T2',
    ])
  })

  test('labels simultaneous team blind bans generically', () => {
    const steps = default3v3.getSteps(6)
    expect(formatDraftStepLabel(steps[0]!, teamerSeats)).toBe('BAN')
  })

  test('keeps simultaneous FFA bans generic', () => {
    const steps = defaultFfa.getSteps(3)
    expect(formatDraftStepLabel(steps[0]!, ffaSeats)).toBe('BAN')
  })

  test('labels duel picks by team side', () => {
    const steps = default1v1.getSteps(2)
    expect(formatDraftStepLabel(steps[1]!, duelSeats)).toBe('PICK T1')
    expect(formatDraftStepLabel(steps[2]!, duelSeats)).toBe('PICK T2')
  })

  test('labels teamer picks by team instead of seat index', () => {
    const steps = default3v3.getSteps(6)
    expect(steps.slice(1).map(step => formatDraftStepLabel(step, teamerSeats))).toEqual([
      'PICK T1',
      'PICK T2',
      'PICK T1',
      'PICK T2',
    ])
  })

  test('labels 4v4 teamer picks by team instead of seat index', () => {
    const steps = default4v4.getSteps(8)
    expect(steps.slice(1).map(step => formatDraftStepLabel(step, teamer4v4Seats))).toEqual([
      'PICK T1',
      'PICK T2',
      'PICK T1',
      'PICK T2',
      'PICK T1',
      'PICK T2',
    ])
  })

  test('labels 5v5 picks by team instead of seat index', () => {
    const steps = default5v5.getSteps(10)
    expect(steps.slice(1).map(step => formatDraftStepLabel(step, teamer5v5Seats))).toEqual([
      'PICK T1',
      'PICK T2',
      'PICK T1',
      'PICK T2',
      'PICK T1',
      'PICK T2',
      'PICK T1',
      'PICK T2',
    ])
  })

  test('labels seat-order FFA picks by player order', () => {
    const steps = defaultFfa.getSteps(3)
    expect(steps.slice(1).map(step => formatDraftStepLabel(step, ffaSeats))).toEqual(['PICK P1', 'PICK P2', 'PICK P3'])
  })

  test('labels the shared simultaneous FFA pick step once', () => {
    const steps = defaultFfaSimultaneous.getSteps(3)
    expect(steps.slice(1).map(step => formatDraftStepLabel(step, ffaSeats))).toEqual(['PICK'])
  })

  test('labels blind pick retries as picks and reveal steps as conflicts', () => {
    expect(formatDraftStepLabel({ action: 'pick', seats: 'all', blind: true, blindPickRound: 0 }, ffaSeats)).toBe(
      'PICK',
    )
    expect(formatDraftStepLabel({ action: 'pick', seats: [0, 1], blind: true, blindPickRound: 1 }, ffaSeats)).toBe(
      'PICK',
    )
    expect(formatDraftStepLabel({ action: 'pick', seats: [0, 1], reveal: true }, ffaSeats)).toBe('CONFLICT')
  })

  test('labels CivBlitz steps distinctly', () => {
    expect(formatDraftStepLabel(civBlitz2v2.getSteps(4)[0]!, teamerSeats)).toBe('PICK')
    expect(
      formatDraftStepLabel(
        { action: 'pick', seats: [0, 1], count: 0, timer: 5, reveal: true, civBlitz: true },
        teamerSeats,
      ),
    ).toBe('CONFLICT')
    expect(
      formatDraftStepLabel(
        { action: 'pick', seats: [0, 1], count: 1, timer: 60, blind: true, blindPickRound: 1, civBlitz: true },
        teamerSeats,
      ),
    ).toBe('PICK')
  })
})
