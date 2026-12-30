import type { PublicMatch } from '../src/client/client/public-data'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { CIVUP_ANALYSIS_METRICS } from '@civup/analyzer/postgame'
import { getLeaders } from '@civup/game'
import { compactPublicGameAnalysis } from '@civup/session/game-archive'
import { MatchPageView } from '../src/client/client/MatchPage'
import { chooseLanguage } from '../src/client/client/preferences'
import { forgetPublicPages } from '../src/client/client/public-data'

const signedIn = vi.hoisted(() => ({ playerId: '' }))
vi.mock('../src/client/client/account', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/client/client/account')>()),
  account: () => (signedIn.playerId ? { accountId: 'sample-account', playerId: signedIn.playerId } : null),
}))

const players = ['101', '102']
const match: PublicMatch = {
  id: 'sample-result',
  gameMode: '1v1',
  modeLabel: '1v1',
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
  participants: players.map((playerId, team) => ({
    playerId,
    displayName: `Player ${playerId}`,
    avatarUrl: null,
    leaderId: getLeaders()[team]!.id,
    team,
    placement: team + 1,
    rating: { system: null, before: null, after: null, delta: null, ready: true },
    build: null,
  })),
  analysis: { status: 'available' },
}
const turns = [1, 2]
const report: PublicGameAnalysis = {
  schemaVersion: 1,
  status: 'completed',
  matchId: match.id,
  attemptId: 'sample-attempt',
  settingsRevision: 1,
  analysisVersion: 1,
  metrics: CIVUP_ANALYSIS_METRICS,
  coverage: { state: 'partial', wholeMatch: 'unknown', turns, gaps: [], failedCaptures: 0 },
  players: players.map((playerId, slot) => ({
    slot,
    playerId,
    team: slot,
    turns: turns.map(turn => ({
      turn,
      coverage: 'observed' as const,
      values: Object.fromEntries(
        Object.keys(CIVUP_ANALYSIS_METRICS).map(key => [key, turn]),
      ) as PublicGameAnalysis['players'][number]['turns'][number]['values'],
    })),
  })),
  events: [],
  pace: {
    speed: 'GAMESPEED_ONLINE',
    mode: 'duel',
    players: players.map((_, slot) => ({
      slot,
      leader: `LEADER_SAMPLE_${slot}`,
      isHuman: true,
      log: [],
      turns: [],
      timings: {},
    })),
  },
  performance: { status: 'unavailable', reason: 'not-calibrated' },
}

function open(viewer: string, search = '', analysis = report) {
  signedIn.playerId = viewer
  chooseLanguage('en')
  flush()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/analysis')) return Response.json(compactPublicGameAnalysis(analysis))
      if (url.includes('/api/public/statistics/matches/')) return Response.json(match)
      return new Response(null, { status: 404 })
    }),
  )
  window.history.replaceState(null, '', `/match/${match.id}${search}`)
  const Router = createRouter({ routes: [{ path: '/match/:sessionId', component: () => <MatchPageView /> }] })
  return render(() => <Router />)
}

/** The player the review opened on, read from its player picker. */
async function reviewed(viewer: string, search = '') {
  const view = open(viewer, search)
  const picker = await waitFor(() => {
    const found = view.container.querySelector('.pg-players [aria-pressed="true"]')
    expect(found?.textContent).toContain('Player')
    return found!
  })
  return picker.textContent
}

afterEach(() => {
  forgetPublicPages()
  vi.unstubAllGlobals()
})

const headings = (container: Element) =>
  [...container.querySelectorAll('.cu-panel-header h2')].map(heading => heading.textContent)

test('the review comes right after the scoreboard and the statistics after the overview', async () => {
  const { container } = open('102')
  await waitFor(() => expect(headings(container)).toContain('Statistics'))
  expect(container.querySelector('.cu-scoreboards')?.nextElementSibling?.textContent).toContain('Post-game analysis')
  expect(headings(container).slice(0, 2)).toEqual(['Post-game analysis', 'Team totals'])
  expect(container.querySelector('.pg-board, .cu-split')).toBeNull()
})

test('a recording without pace data leaves the review out and keeps the statistics', async () => {
  const { pace: _pace, ...without } = report
  const { container } = open('102', '', without)
  await waitFor(() => expect(headings(container)).toContain('Statistics'))
  expect(headings(container)).not.toContain('Post-game analysis')
})

test('the review opens on the viewer', async () => {
  expect(await reviewed('102')).toContain('Player 102')
})

test('someone who did not play sees the first player, as before', async () => {
  expect(await reviewed('999')).toContain('Player 101')
})

test('a player named in the address wins over the viewer', async () => {
  expect(await reviewed('102', '?pacePlayer=0')).toContain('Player 101')
})

test('the match shares one player picker across the review and statistics panels', async () => {
  const { container } = open('102')
  await waitFor(() => expect(container.querySelector('.pg-end[data-active]')?.textContent).toBe('Player 102'))
  expect(container.querySelectorAll('.pg-players')).toHaveLength(1)
  fireEvent.click(container.querySelector('.pg-players button')!)
  await waitFor(() => {
    expect(container.querySelector('.pg-end[data-active]')?.textContent).toBe('Player 101')
    expect(container.querySelector('.pg-player-result')?.textContent).toContain('Player 101Victory')
  })
})
