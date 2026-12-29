/** @jsxImportSource @solidjs/web */

import { screen } from '@solidjs/testing-library'
import { beforeEach, describe, expect, test } from 'vitest'
import { analyzeTeamComposition, getLeaderMap } from '@civup/game'
import { formatStatistic } from '../src/client/client/StatisticsChart'
import { createActiveDraftState, fireUiEvent as fireEvent, renderUi as render } from './ui-fixtures'
import { resetUiMocks, uiMockState } from './ui-mocks'

const {
  CompletedDraftComposition,
  CompositionView,
  DraftInfoPanel,
  TeamCompositionButton,
  draftPlayerSeats,
  draftTeamSeats,
} = await import('../src/client/components/draft/TeamComposition')

const leaders = getLeaderMap('live')

function teamData(teams: string[][], size = teams[0]!.length, recorded = true) {
  const row = {
    n50: 12,
    n80: 10,
    science50: 20,
    culture50: 30,
    production50: 40,
    faith50: 10,
    goldNet50: 15,
    militaryStrength50: 80,
    science80: 90,
    culture80: 100,
    production80: 140,
    faith80: 30,
    goldNet80: 45,
    militaryStrength80: 200,
  }
  const stats = {
    source: 'test',
    games: 12,
    pool: row,
    leaders: Object.fromEntries((recorded ? teams.flat() : []).map(id => [id, row])),
  }
  return {
    kind: 'teams' as const,
    version: 'live' as const,
    seats: teams.map((team, side) =>
      Array.from({ length: size }, (_, index) => ({
        leaderId: team[index] ?? null,
        player: `Player ${side + 1}-${index + 1}`,
      })),
    ),
    teams: analyzeTeamComposition({ mode: '4v4', teams, teamSize: size, leaders, stats }),
  }
}
const fullTeams = [
  ['mongolia-genghis-khan', 'zulu-shaka', 'vietnam-ba-trieu', 'greece-pericles'],
  ['england-victoria-age-of-steam', 'spain-philip-ii', 'maori-kupe', 'france-catherine-de-medici-black-queen'],
]

const teamSeats = [
  { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null, team: 0 },
  { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null, team: 1 },
  { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null, team: 0 },
  { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null, team: 1 },
]
const ffaSeats = teamSeats.map(({ team: _team, ...seat }) => seat)

describe('CompositionView UI', () => {
  beforeEach(() => {
    resetUiMocks()
  })

  test('shows both teams with portraits, names and tags', () => {
    const { container } = render(() => <CompositionView data={teamData(fullTeams)} />)
    const [first, second] = container.querySelectorAll('[data-team]')
    expect(first!.getAttribute('aria-label')).toBe('Team 1')
    expect(first!.querySelectorAll('.cu-portrait')).toHaveLength(4)
    expect(first!.textContent).toContain(leaders.get('zulu-shaka')!.name)
    expect(first!.textContent).toContain('Player 1-2')
    expect(first!.querySelector('[data-tag="gold-hungry"]')?.getAttribute('data-polarity')).toBe('negative')
    expect(first!.querySelector('[data-tag="strong-frontline"]')?.getAttribute('data-polarity')).toBe('positive')
    expect(second!.querySelector('[data-tag="naval"]')).toBeTruthy()
    expect(second!.querySelector('[data-tag="weak-frontline"]')).toBeTruthy()
  })

  test('compares team totals and switches the turn', () => {
    const data = teamData(fullTeams)
    const { container } = render(() => <CompositionView data={data} />)
    const science = () => container.querySelector('[data-stat="science"] [data-side="left"]')!.textContent
    const total = (turn: 50 | 80) => formatStatistic(Math.round(data.teams[0]!.stats.byTurn[turn].science.total!))
    expect(container.querySelectorAll('[data-stat]')).toHaveLength(6)
    expect(science()).toBe(total(50))
    fireEvent.click(screen.getByRole('button', { name: 'Turn 80' }))
    expect(science()).toBe(total(80))
    expect(screen.getByRole('button', { name: 'Turn 80' }).getAttribute('aria-pressed')).toBe('true')
  })

  test('keeps the bars grey when a total comes from fewer than 10 games, and shows a dash for an incomplete one', () => {
    const data = teamData(fullTeams)
    data.teams[0]!.stats.byTurn[50].science = { average: 200, total: 800, index: 100, leaders: 4, games: 9 }
    data.teams[1]!.stats.byTurn[50].science = { average: 100, total: 400, index: 50, leaders: 4, games: 30 }
    data.teams[0]!.stats.byTurn[50].culture = { average: 200, total: 800, index: 100, leaders: 4, games: 10 }
    data.teams[1]!.stats.byTurn[50].culture = { average: 100, total: 400, index: 50, leaders: 4, games: 30 }
    data.teams[0]!.stats.byTurn[50].faith = { average: 200, total: 600, index: 100, leaders: 3, games: 30 }
    const { container } = render(() => <CompositionView data={data} />)
    const bar = (key: string) => container.querySelector(`[data-stat="${key}"] .cu-split`)!
    expect(bar('science').hasAttribute('data-muted')).toBe(true)
    expect(bar('science').querySelector('[data-lead]')).toBeNull()
    expect(bar('culture').hasAttribute('data-muted')).toBe(false)
    expect(bar('culture').querySelector('[data-lead]')).toBeTruthy()
    expect(bar('faith').querySelector('[data-side="left"]')!.textContent).toBe('—')
  })

  test('keeps picks and hides comparisons without replay data', () => {
    const { container } = render(() => <CompositionView data={teamData(fullTeams, 4, false)} />)
    expect(container.querySelectorAll('.cu-portrait')).toHaveLength(8)
    expect(container.querySelector('[data-stat]')).toBeNull()
  })

  test('hides the bars when no picked leader has recorded games', () => {
    const { container } = render(() => <CompositionView data={teamData([[], []], 2)} />)
    expect(container.querySelector('[data-stat]')).toBeNull()
    expect(container.querySelectorAll('.team-comp-empty')).toHaveLength(4)
  })

  test('shows a dash and empty seats for a team without picks yet', () => {
    const { container } = render(() => <CompositionView data={teamData([['zulu-shaka'], []], 2)} />)
    expect(container.querySelector('[data-stat="culture"]')!.textContent).toContain('—')
    expect(container.querySelectorAll('[data-team="2"] .team-comp-empty')).toHaveLength(2)
  })
})

describe('draft composition', () => {
  beforeEach(() => {
    resetUiMocks()
  })

  test('groups seats by team in seat order', () => {
    expect(
      draftTeamSeats({
        seats: teamSeats,
        picks: [
          { seatIndex: 2, civId: 'zulu-shaka', stepIndex: 1 },
          { seatIndex: 1, civId: 'maori-kupe', stepIndex: 1 },
        ],
      }),
    ).toEqual([
      [
        { leaderId: null, player: 'Host Player' },
        { leaderId: 'zulu-shaka', player: 'Player 3' },
      ],
      [
        { leaderId: 'maori-kupe', player: 'Player 2' },
        { leaderId: null, player: 'Player 4' },
      ],
    ])
    expect(draftTeamSeats({ seats: ffaSeats.slice(0, 3), picks: [] })).toBeNull()
    expect(
      draftPlayerSeats({ seats: ffaSeats, picks: [{ seatIndex: 3, civId: 'maori-kupe', stepIndex: 1 }] }).map(
        seat => seat.leaderId,
      ),
    ).toEqual([null, null, null, 'maori-kupe'])
  })

  test('the button opens a dialog that updates after each pick', async () => {
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2-default', seats: teamSeats, picks: [] })
    const { container } = render(() => <TeamCompositionButton mode="2v2" />)
    expect(screen.getByRole('button', { name: 'Team composition' })).toBeTruthy()

    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2-default',
      seats: teamSeats,
      picks: [{ seatIndex: 0, civId: 'zulu-shaka', stepIndex: 1 }],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Team composition' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(document.querySelector('[data-tag="culture-threat"]')).toBeNull()

    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2-default',
      seats: teamSeats,
      picks: [
        { seatIndex: 0, civId: 'zulu-shaka', stepIndex: 1 },
        { seatIndex: 2, civId: 'greece-pericles', stepIndex: 2 },
      ],
    })
    expect(document.querySelector('[data-tag="culture-threat"]')).toBeTruthy()
    expect(container).toBeTruthy()
  })

  test('shows per-player tags in FFA', async () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: 'default-ffa',
      seats: ffaSeats,
      picks: [
        { seatIndex: 0, civId: 'persia-cyrus', stepIndex: 1 },
        { seatIndex: 1, civId: 'korea-sejong', stepIndex: 1 },
      ],
    })
    render(() => <TeamCompositionButton mode="ffa" />)
    fireEvent.click(screen.getByRole('button', { name: 'Player composition' }))
    await screen.findByRole('dialog')
    const rows = document.querySelectorAll('[data-player]')
    expect(rows).toHaveLength(4)
    expect(rows[0]!.textContent).toContain('Host Player')
    expect(rows[0]!.querySelector('[data-tag="early-pressure"]')).toBeTruthy()
    expect(rows[1]!.querySelector('[data-tag="science-threat"]')).toBeTruthy()
    expect(document.querySelector('[data-team]')).toBeNull()
  })

  test('the completed draft summary shows the composition inline', () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2-default',
      seats: teamSeats,
      picks: [{ seatIndex: 0, civId: 'persia-cyrus', stepIndex: 1 }],
    })
    render(() => <CompletedDraftComposition mode="2v2" />)
    expect(screen.getByRole('region', { name: 'Team composition' })).toBeTruthy()
    expect(document.querySelector('[data-tag="early-pressure"]')).toBeTruthy()
  })

  test('the side panel renders the same composition as the dialog', () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2-default',
      seats: teamSeats,
      picks: [{ seatIndex: 0, civId: 'persia-cyrus', stepIndex: 1 }],
    })
    const { container } = render(() => <DraftInfoPanel mode="2v2" />)
    const panel = container.querySelector('aside.draft-info-panel')!
    expect(panel.querySelector('section')!.getAttribute('aria-label')).toBe('Team composition')
    expect(panel.querySelectorAll('.team-comp [data-team]')).toHaveLength(2)
    expect(panel.querySelector('[data-tag="early-pressure"]')).toBeTruthy()
  })

  test('the side panel stays hidden for formats without a composition', () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2-default',
      seats: ffaSeats.slice(0, 3),
      picks: [],
    })
    const { container } = render(() => <DraftInfoPanel mode="2v2" />)
    expect(container.querySelector('.draft-info-panel')).toBeNull()
  })
})
