import type { GameEnding, MatchRecording } from '../src/client/client/game-outcome'
import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import type { PublicMatch } from '@civup/session/public-statistics'
import { expect, test } from 'vite-plus/test'
import { localAnalysisView } from '../src/client/client/analysis-view'
import { outcomeWinners, recordedOutcome, withEnding, withMatchResult } from '../src/client/client/game-outcome'

const SAVED = 10_000_000
function open(teams: (number | null)[], endings: Partial<GameEnding>[], savedAt: unknown = SAVED) {
  const report = {
    coverage: { turns: [1, 2, 60], gaps: [], failed: [] },
    players: teams.map((team, slot) => ({
      slot,
      classification: 'major',
      identities: [{ team, leader: `LEADER_SAMPLE_${slot}` }],
      turns: [],
    })),
    events: [],
    goldTransfers: null,
  } as unknown as CivupPostgameReport
  const base: GameEnding = {
    at: SAVED + 1000,
    turn: 60,
    concession: false,
    victoryType: 'VICTORY_CULTURE',
    player: null,
    team: null,
    losingTeam: null,
    winningTeam: null,
    slots: teams.map((team, slot) => ({ slot, team: team ?? -1, leader: `LEADER_SAMPLE_${slot}` })),
  }
  const view = localAnalysisView(report, slot => `Player ${slot + 1}`)
  const result = withEnding(
    view,
    report,
    endings.map(ending => ({ ...base, ...ending })),
    savedAt,
  )
  return { outcome: result.outcome, winners: outcomeWinners(result).map(row => row.slot), subjects: result.subjects }
}

test('a victory screen names the winning team and how it won', () => {
  const game = open([0, 0, 1, 1], [{ player: 2 }])
  expect(game).toMatchObject({ outcome: { type: 'victory', victoryType: 'culture' }, winners: [2, 3] })
  expect(game.subjects.map(row => row.placement)).toEqual([2, 2, 1, 1])
  expect(open([0, 0, 1, 1], [{ team: 0 }]).winners).toEqual([0, 1])
})

test('a concession gives the win to the other team', () => {
  const game = open([0, 0, 1, 1], [{ concession: true, victoryType: null, losingTeam: 0 }])
  expect(game).toMatchObject({ outcome: { type: 'concession' }, winners: [2, 3] })
  expect(open([0, 1, 2], [{ concession: true, losingTeam: 0 }]).outcome).toBeUndefined()
})

test('players without a team win alone, and the rest get no placement', () => {
  const game = open([null, null, null], [{ player: 1, team: 27 }])
  expect(game.winners).toEqual([1])
  expect(game.subjects.map(row => row.placement)).toEqual([undefined, 1, undefined])
})

test('no winner is shown unless the ending clearly belongs to this game', () => {
  const slots = [0, 1].map(slot => ({ slot, team: -1, leader: 'LEADER_OTHER' }))
  for (const ending of [
    { player: 0, slots },
    { player: 0, turn: 40 },
    { player: 0, turn: null },
    { player: 0, at: SAVED + 86_400_000 },
    { player: 0, at: SAVED - 600_000 },
    { player: 0, victoryType: 'VICTORY_CUSTOM' },
    {},
  ])
    expect(open([null, null], [ending]).outcome).toBeUndefined()
  expect(open([null, null], []).outcome).toBeUndefined()
  expect(open([null, null], [{ player: 0 }], null).outcome).toBeUndefined()
})

const ENDED = 50_000_000
const match = (placements: (number | null)[]) =>
  ({
    completedAt: ENDED,
    participants: placements.map((placement, slot) => ({ leaderId: `sample-${slot}`, team: slot, placement })),
  }) as unknown as PublicMatch
const leaderType = (id: string | null) => id && `LEADER_SAMPLE_${id.at(-1)}`
const recording = (rest: Partial<MatchRecording> = {}): MatchRecording => ({
  ending: null,
  at: ENDED - 60_000,
  turn: 60,
  complete: true,
  ...rest,
})
const victory = (player: number) => ({
  at: ENDED,
  turn: 60,
  concession: false,
  victoryType: 'VICTORY_TECHNOLOGY',
  player,
  team: null,
  losingTeam: null,
  winningTeam: null,
  slots: [0, 1].map(slot => ({ slot, team: slot, leader: `LEADER_SAMPLE_${slot}` })),
})

test('a match recorded to its end shows its victory, or CC without one', () => {
  const ended = (rest?: Partial<MatchRecording>, placements: (number | null)[] = [1, 2]) =>
    recordedOutcome(match(placements), recording(rest), 60, leaderType)
  expect(ended()).toEqual({ type: 'concession' })
  expect(ended({ ending: victory(0), complete: false })).toEqual({ type: 'victory', victoryType: 'science' })
  expect(ended({ ending: victory(1) })).toBeNull()
  expect(ended({}, [null, null])).toBeNull()
})

test('a recording that stopped before the match ended shows only the winner', () => {
  const none = (rest: Partial<MatchRecording> | null, lastTurn: number | null = 60) =>
    expect(recordedOutcome(match([1, 2]), rest && recording(rest), lastTurn, leaderType)).toBeNull()
  none(null)
  none({ complete: false })
  none({ at: ENDED - 3_600_000 })
  none({ turn: null })
  none({}, 75)
})

test("a recorded game takes its match's confirmed winner", () => {
  const report = {
    coverage: { turns: [1, 60], gaps: [], failed: [] },
    players: [0, 1].map(slot => ({
      slot,
      classification: 'major',
      identities: [{ team: slot, leader: `LEADER_SAMPLE_${slot}` }],
      turns: [],
    })),
    events: [],
    goldTransfers: null,
  } as unknown as CivupPostgameReport
  const result = (placements: (number | null)[], seen: MatchRecording | null, outcome?: PublicMatch['outcome']) => {
    const view = localAnalysisView(report, slot => `Player ${slot + 1}`)
    const found = withMatchResult(view, report, { ...match(placements), outcome }, seen, leaderType as never)
    return found && { outcome: found.outcome, winners: outcomeWinners(found).map(row => row.slot) }
  }
  expect(result([2, 1], recording())).toEqual({ outcome: { type: 'concession' }, winners: [1] })
  expect(result([2, 1], null)).toEqual({ outcome: undefined, winners: [1] })
  const culture = { type: 'victory', victoryType: 'culture' } as const
  expect(result([2, 1], recording(), culture)!.outcome).toEqual(culture)
  expect(result([null, null], recording())).toBeNull()
})

test('yields come from the stats log on turns where it has every player', () => {
  const saved = (turn: number) => ({
    turn,
    coverage: 'observed',
    values: { science: 25, culture: 9, goldIncome: 30, maintenance: 4 },
  })
  const log = (turns: number[]) => turns.map(turn => ({ turn, metrics: { science: 30, gold: 65 } }))
  const report = {
    coverage: { turns: [1, 2], gaps: [], failed: [] },
    players: [0, 1].map(slot => ({ slot, classification: 'major', identities: [], turns: [saved(1), saved(2)] })),
    events: [],
    goldTransfers: null,
    pace: { players: [0, 1].map(slot => ({ slot, log: log(slot ? [1] : [1, 2]) })) },
  } as unknown as CivupPostgameReport
  const [first] = localAnalysisView(report, String).subjects
  expect(first!.turns.map(point => point.values)).toMatchObject([
    { science: 30, culture: 9, goldIncome: 26 },
    { science: 25, culture: 9, goldIncome: 26 },
  ])
})
