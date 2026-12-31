import type { PublicMatch } from '../src/client/client/public-data'
import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { CIVUP_ANALYSIS_METRICS } from '@civup/analyzer/postgame'
import { getLeaders } from '@civup/game'
import { compactPublicGameAnalysis } from '@civup/session/game-archive'
import * as details from '../src/client/client/match-details'
import { MatchPageView } from '../src/client/client/MatchPage'
import { chooseLanguage } from '../src/client/client/preferences'
import { forgetPublicPages } from '../src/client/client/public-data'
import * as platform from '../src/client/platform/desktop-platform'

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

function open(viewer: string, search = '', analysis: PublicGameAnalysis | null = report) {
  signedIn.playerId = viewer
  chooseLanguage('en')
  flush()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/analysis'))
        return analysis ? Response.json(compactPublicGameAnalysis(analysis)) : new Response(null, { status: 404 })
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

test('the match page uses local details when the server returns no recording', async () => {
  const local = vi.spyOn(details, 'savedMatchDetails').mockResolvedValue(report)
  const desktop = vi.spyOn(platform, 'isDesktop').mockReturnValue(true)
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn(async () => null) })
  try {
    const { container } = open('102', '', null)
    await waitFor(() => expect(headings(container)).toContain('Game details'))
    expect(local).toHaveBeenCalled()
    await waitFor(() => expect(headings(container)).toContain('Statistics'))
  } finally {
    local.mockRestore()
    desktop.mockRestore()
  }
})

test('a linked local report wins on equal coverage and server details fill in a longer game', () => {
  const { localMatchDetails, preferDetails } = details
  const local = localMatchDetails(
    {
      ...report,
      coverage: { ...report.coverage, failed: [] },
      players: report.players
        .map((player, slot) => ({
          ...player,
          classification: 'major',
          identities: [{ leader: `LEADER_SAMPLE_${slot}` }],
        }))
        .toReversed(),
      events: [
        {
          slot: 1,
          type: 'cityFirstObserved',
          turn: 2,
          previousTurn: 1,
          evidence: 'snapshot-difference',
          details: { name: 'Sample' },
        },
      ],
      goldTransfers: [{ from: 1, to: 0, turn: 2, amount: 10, duration: 0 }],
    } as unknown as CivupPostgameReport,
    match,
    id => `LEADER_SAMPLE_${match.participants.findIndex(p => p.leaderId === id)}`,
    'local',
  )
  expect(local?.players.map(p => [p.playerId, p.slot])).toEqual([
    ['101', 0],
    ['102', 1],
  ])
  expect(local?.events[0]?.playerId).toBe('102')
  expect(local?.goldTransfers?.[0]?.toPlayerId).toBe('101')
  expect(preferDetails(null, report)).toBe(report)
  expect(preferDetails(local, null)).toBe(local)
  expect(preferDetails(local, report)).toBe(local)
  const longer = { ...report, coverage: { ...report.coverage, turns: [1, 2, 3] } }
  expect(preferDetails(local, longer)).toBe(longer)
  const rating = {
    ratings: [{ slot: 0, score: 57, parts: { economy: 7, timing: 0, expansion: 0, fighting: 0, front: 0 } }],
    labels: new Map(),
  }
  const saved = { ...local!, rating }
  expect(details.matchedDetails(saved, longer)).toBe(saved)
  expect(details.matchedDetails({ ...saved, rankedAttempt: 'different' }, longer)).toBeUndefined()
  expect(
    details.matchedDetails(saved, { ...longer, players: longer.players.map(p => ({ ...p, slot: 1 - p.slot })) }),
  ).toBeUndefined()
  expect(details.matchedDetails(null, longer)).toBeUndefined()
  expect(preferDetails(longer, report)).toBe(longer)
  expect(preferDetails({ ...report, matchId: 'other' }, report)).toBe(report)
})

test('the server report of a game shows the spawns saved here, but not those of another attempt', async () => {
  const spawns = players.map((_, slot) => ({
    slot,
    score: 60 - slot * 20,
    parts: { capital: 6 - slot * 12, cities: 4 - slot * 8 },
    enemyTiles: 14,
    water: 'fresh' as const,
    hills: 5,
    luxuries: [],
    wonders: [],
    spots: [],
  }))
  const longer = { ...report, coverage: { ...report.coverage, turns: [1, 2, 3] } }
  const local = vi.spyOn(details, 'savedMatchDetails')
  const desktop = vi.spyOn(platform, 'isDesktop').mockReturnValue(true)
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn(async () => null) })
  try {
    for (const rankedAttempt of ['sample-attempt', 'another-attempt']) {
      local.mockResolvedValue({ ...report, spawns, rankedAttempt })
      const { container, unmount } = open('102', '', longer)
      await waitFor(() => expect(headings(container)).toContain('Statistics'))
      const scores = () => [...container.querySelectorAll('.sw-score')].map(node => node.textContent)
      await waitFor(() => expect(scores()).toEqual(rankedAttempt === 'sample-attempt' ? ['60', '40'] : []))
      unmount()
      forgetPublicPages()
    }
  } finally {
    local.mockRestore()
    desktop.mockRestore()
  }
})

test('the review comes right after the scoreboard and the statistics after the overview', async () => {
  const { container } = open('102')
  await waitFor(() => expect(headings(container)).toContain('Statistics'))
  expect(container.querySelector('.cu-scoreboards')?.nextElementSibling?.textContent).toContain('Game details')
  expect(headings(container).slice(0, 2)).toEqual(['Game details', 'Team totals'])
  expect(container.querySelector('.cu-match-actions')?.textContent).toBe('')
  expect(container.textContent).not.toContain('Copy link')
  expect(container.querySelector('.pg-board, .cu-split')).toBeNull()
})

test('a recording without pace data leaves the review out and keeps the statistics', async () => {
  const { pace: _pace, ...without } = report
  const { container } = open('102', '', without)
  await waitFor(() => expect(headings(container)).toContain('Statistics'))
  expect(headings(container)).not.toContain('Game details')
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
  await waitFor(() => expect(container.querySelector('.pg-end[data-active]')?.textContent).toContain('Player 102'))
  expect(container.querySelectorAll('.pg-players')).toHaveLength(1)
  fireEvent.click(container.querySelector('.pg-players button')!)
  await waitFor(() => {
    expect(container.querySelector('.pg-end[data-active]')?.textContent).toContain('Player 101')
    expect(container.querySelector('.pg-player-result')?.textContent).toContain('Player 101Victory')
  })
})
