import type { PublicMatch } from '../src/client/client/public-data'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { getLeaders, redDeathLeaders } from '@civup/game'
import { emptyGameSettings } from '../src/client/client/GameSettingsPanel'
import { createMatchAnalysis, MatchFiles, MatchReview, MatchStatistics } from '../src/client/client/MatchAnalysis'
import { MatchDraft, MatchPageView, MatchSettings } from '../src/client/client/MatchPage'
import { chooseLanguage } from '../src/client/client/preferences'
import { MatchRow } from '../src/client/components/stats/MatchRow'
import { Scoreboard } from '../src/client/components/stats/Scoreboard'

function completedMatch(): PublicMatch {
  return {
    id: 'sample-result',
    gameMode: '2v2',
    modeLabel: '2v2',
    seasonId: null,
    createdAt: 1000,
    completedAt: 2000,
    legacy: false,
    tournament: false,
    playType: null,
    ruleset: null,
    gameSettings: null,
    resolvedMap: null,
    draft: null,
    leaderDataVersion: 'live',
    participants: [0, 1].map(team => ({
      playerId: String(101 + team),
      displayName: `Player ${101 + team}`,
      avatarUrl: null,
      leaderId: getLeaders()[team]!.id,
      team,
      placement: team + 1,
      rating: { system: 'rp', before: 100, after: team ? 80 : 120, delta: team ? -20 : 20, ready: true },
      build: null,
    })),
    analysis: { status: 'unavailable' },
  }
}

function route(component: () => ReturnType<typeof Scoreboard>) {
  window.history.replaceState(null, '', '/match/sample-result')
  const Router = createRouter({ routes: [{ path: '/match/:sessionId', component }] })
  return render(() => <Router />)
}

beforeEach(() => {
  chooseLanguage('en')
  flush()
})

test('history follows the selected player and otherwise identifies the winner, without guessing unknown fields', () => {
  const [playerId, setPlayerId] = createSignal<string | undefined>('102')
  const view = route(() => <MatchRow match={completedMatch()} ownerId={playerId()} />)
  expect(screen.getByRole('link', { name: /^Defeat/ })).toBeTruthy()
  expect(view.container.textContent).not.toContain('#1')
  expect(view.container.textContent).not.toContain('unavailable')
  setPlayerId(undefined)
  flush()
  expect(screen.getByRole('link', { name: /^Team 1 won/ })).toBeTruthy()
  expect(screen.getByRole('link', { name: /^Team 1 won/ }).getAttribute('href')).toContain('/match/sample-result')
})

test('team scoreboards are one-based and put rating units in the column heading, not every delta', () => {
  const value = completedMatch()
  value.participants[1]!.rating.ready = false
  value.participants[1]!.rating.before = 9876
  value.participants[1]!.rating.after = 9866
  route(() => <Scoreboard match={value} />)
  const table = screen.getByRole('table')
  const [, first, second] = within(table).getAllByRole('rowgroup')
  expect(within(first!).getByRole('columnheader', { name: /^Team 1/ })).toBeTruthy()
  expect(within(second!).getByRole('columnheader', { name: /^Team 2/ })).toBeTruthy()
  expect(within(table).getByRole('columnheader', { name: 'RP' })).toBeTruthy()
  expect(within(first!).getByRole('cell', { name: /\+20.*120 RP/ })).toBeTruthy()
  expect(first!.textContent).not.toContain('+20 RP')
  expect(second!.textContent).not.toContain('9,876')
  expect(second!.textContent).not.toContain('9,866')
  expect(second!.textContent).not.toContain('-20')
})

test('FFA keeps individual placements without inventing teams or a rating for a Normal result', () => {
  const value = completedMatch()
  value.gameMode = 'ffa'
  value.modeLabel = 'FFA'
  value.playType = 'normal'
  value.participants.forEach(player => {
    player.team = null
    player.rating = { system: null, before: null, after: null, delta: null, ready: true }
  })
  route(() => (
    <>
      <MatchRow match={value} ownerId="102" />
      <Scoreboard match={value} />
    </>
  ))
  expect(screen.getByRole('link', { name: /^2nd of 2/ })).toBeTruthy()
  expect(screen.getAllByRole('table')).toHaveLength(1)
  expect(screen.queryByRole('columnheader', { name: 'RP' })).toBeNull()
  expect(screen.queryByRole('heading', { name: /^Team/ })).toBeNull()
  expect(screen.getByRole('cell', { name: '1st' })).toBeTruthy()
})

test('settings omit unknown values but retain recorded false and zero values', () => {
  const [value, setValue] = createSignal(completedMatch())
  const view = route(() => <MatchSettings match={value()} />)
  expect(view.container.querySelector('section')).toBeNull()
  const agreement = emptyGameSettings()
  agreement.values.scienceVictory = false
  agreement.values.cityStateCount = 0
  setValue({ ...completedMatch(), gameSettings: agreement })
  flush()
  expect(screen.getByText('Science victory')).toBeTruthy()
  expect(screen.getByText('Disabled')).toBeTruthy()
  expect(screen.getByText('0')).toBeTruthy()
  expect(view.container.textContent).not.toContain('Unavailable')
  expect(screen.queryByText('Map')).toBeNull()
})

test('archive bans show once under the banning team, faction picks remain and hidden selections are never reconstructed', () => {
  const value = completedMatch()
  value.draft = {
    formatId: null,
    bans: [{ leaderId: getLeaders()[2]!.id, playerId: '101', step: 0 }],
    picks: [{ leaderId: redDeathLeaders[0]!.id, playerId: '101', step: 1 }],
  }
  const [match, setMatch] = createSignal(value)
  route(() => (
    <>
      <Scoreboard match={match()} />
      <MatchDraft match={match()} />
    </>
  ))
  const bans = screen.getAllByLabelText('Bans')
  expect(bans).toHaveLength(1)
  expect(within(bans[0]!.closest('tbody')!).getByRole('columnheader', { name: /^Team 1/ })).toBeTruthy()
  expect(bans[0]!.querySelectorAll('img')).toHaveLength(1)
  expect(bans[0]!.textContent).not.toContain(getLeaders()[2]!.name)
  const draft = screen.getByRole('heading', { name: 'Draft' }).closest('section')!
  expect(within(draft).getByRole('link', { name: redDeathLeaders[0]!.name })).toBeTruthy()
  expect(within(draft).getByRole('link', { name: 'Player 101' })).toBeTruthy()
  setMatch({ ...value, draft: { formatId: null, picks: null, bans: null } })
  flush()
  expect(screen.queryByLabelText('Bans')).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Draft' })).toBeNull()
})

test('the public result refresh keeps using the read accessor after the first report and accepted correction', async () => {
  let value = completedMatch()
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/public/statistics/matches/')) return Response.json(value)
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetcher)
  route(() => (
    <MatchPageView
      resultActions={(_id, context) => (
        <>
          {context.header({})}
          <button
            onClick={() => {
              value = {
                ...value,
                participants: value.participants.map(player =>
                  Object.assign({}, player, {
                    placement: player.placement === 1 ? 2 : 1,
                  }),
                ),
              }
              context.refresh()
            }}
          >
            Apply correction
          </button>
        </>
      )}
    />
  ))
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Team 1 won' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Apply correction' }))
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Team 2 won' })).toBeTruthy())
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/api/public/statistics/matches/'))).toHaveLength(2)
})

test('missing analysis and empty files do not leave unavailable panels on the result page', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/files')
        ? Response.json({ matchId: 'sample-result', attemptId: 'sample-attempt', files: [], nextCursor: null })
        : new Response(null, { status: 404 }),
    ),
  )
  const match = completedMatch()
  const view = route(() => {
    const read = createMatchAnalysis(
      () => match,
      () => true,
    )
    return (
      <>
        <MatchReview match={match} read={read} />
        <MatchStatistics match={match} read={read} />
        <MatchFiles matchId="sample-result" />
      </>
    )
  })
  await waitFor(() => expect(view.container.querySelectorAll('section')).toHaveLength(0))
})
