import type { PlayerProfile, PublicMatch } from '../src/client/client/public-data'
import type { RatingRow } from '../src/client/components/stats/Rank'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import type { JSX } from '@solidjs/web'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, test, vi } from 'vite-plus/test'
import { CIVUP_ANALYSIS_METRICS } from '@civup/analyzer/postgame'
import { redDeathLeaders } from '@civup/game'
import { compactPublicGameAnalysis } from '@civup/session/game-archive'
import { canonicalAnalysisView, viewSeries } from '../src/client/client/analysis-view'
import { CompareChart } from '../src/client/client/CompareChart'
import { keyEvents } from '../src/client/client/key-events'
import { AnalysisExplorer } from '../src/client/client/MatchAnalysis'
import { chooseLanguage } from '../src/client/client/preferences'
import ProfilePage from '../src/client/client/ProfilePage'
import { dateBoundary, matchFilters, statisticsQuery } from '../src/client/client/public-data'
import { metricLabel, supportedMetrics } from '../src/client/client/statistics-labels'
import { playerLeaderHref } from '../src/client/client/statistics-links'
import { boundAnalysis, chartSegments, samplePoints } from '../src/client/client/statistics-model'
import { formatStatistic, StatisticsChart } from '../src/client/client/StatisticsChart'
import { FilterBar } from '../src/client/components/stats/FilterBar'
import { civHash } from '../src/client/components/stats/game-types'
import { RankCard } from '../src/client/components/stats/Rank'
import { Scoreboard } from '../src/client/components/stats/Scoreboard'
import { comparisonView } from '../src/client/gallery/fixtures-game'
import * as platform from '../src/client/platform/desktop-platform'

const match = (): PublicMatch => ({
  id: 'sample-match',
  gameMode: '2v2',
  modeLabel: '2v2',
  seasonId: 'sample-season',
  createdAt: 1000,
  completedAt: 2000,
  legacy: false,
  tournament: false,
  playType: null,
  ruleset: 'standard',
  gameSettings: null,
  resolvedMap: null,
  draft: null,
  leaderDataVersion: 'live',
  participants: ['101', '102'].map(playerId => ({
    playerId,
    displayName: `Player ${playerId}`,
    avatarUrl: null,
    leaderId: null,
    team: 1,
    placement: 1,
    rating: { system: 'rp', before: 100, after: 120, delta: 20, ready: true },
    build: null,
  })),
  analysis: { status: 'unavailable' },
})
const values = (science: number | null) =>
  Object.fromEntries(
    Object.keys(CIVUP_ANALYSIS_METRICS).map(key => [key, key === 'science' ? science : null]),
  ) as PublicGameAnalysis['players'][number]['turns'][number]['values']
const report = (): PublicGameAnalysis => ({
  schemaVersion: 1,
  status: 'completed',
  matchId: 'sample-match',
  attemptId: 'sample-attempt',
  settingsRevision: 1,
  analysisVersion: 1,
  metrics: CIVUP_ANALYSIS_METRICS,
  coverage: {
    state: 'partial',
    wholeMatch: 'unknown',
    turns: [1, 2, 4],
    gaps: [{ fromTurn: 3, toTurn: 3 }],
    failedCaptures: 0,
  },
  players: [
    {
      slot: 0,
      playerId: '101',
      team: 1,
      turns: [
        { turn: 1, coverage: 'observed', values: values(10) },
        { turn: 2, coverage: 'partial', values: values(12) },
        { turn: 4, coverage: 'observed', values: values(16) },
      ],
    },
    {
      slot: 1,
      playerId: '102',
      team: 1,
      turns: [
        { turn: 1, coverage: 'observed', values: values(5) },
        { turn: 4, coverage: 'observed', values: values(8) },
      ],
    },
  ],
  events: [],
  performance: { status: 'unavailable', reason: 'not-calibrated' },
})

async function chooseOption(label: string, option: string) {
  const combo = screen.getByRole('combobox', { name: label })
  vi.spyOn(combo, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 200, 34))
  fireEvent.click(combo)
  flush()
  await waitFor(() => expect(screen.getByRole('option', { name: option })).toBeTruthy())
  fireEvent.click(screen.getByRole('option', { name: option }))
  // The menu closes in its own update right after the choice.
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
}

describe('shareable history filters', () => {
  test('Red Death factions link to valid filtered history rather than an unsupported mode or leader rank', () => {
    const leaderId = redDeathLeaders[0]!.id
    const url = new URL(playerLeaderHref('101', leaderId, '?season=4&mode=ffa&playType=ranked'), 'http://localhost')
    expect(url.pathname).toBe('/p/101/matches')
    expect(matchFilters(Object.fromEntries(url.searchParams))).toMatchObject({
      mode: 'ffa',
      season: '4',
      playType: 'ranked',
      leaderId,
    })
  })
  test('dates use full UTC days, round-trip all supported filters, and never guess unknown play type', () => {
    const search = {
      mode: '6v6',
      season: '4',
      playType: 'ranked',
      from: '2026-01-01',
      to: '2026-01-02',
      playerId: '101',
      leaderId: 'sample-leader',
      cursor: 'cursor-token',
    }
    const query = new URLSearchParams(statisticsQuery(matchFilters(search)))
    expect(query.get('from')).toBe(String(Date.UTC(2026, 0, 1)))
    expect(query.get('to')).toBe(String(Date.UTC(2026, 0, 3) - 1))
    expect(Object.fromEntries(query)).toMatchObject({
      mode: '6v6',
      season: '4',
      playType: 'ranked',
      playerId: '101',
      leaderId: 'sample-leader',
      cursor: 'cursor-token',
    })
    expect(dateBoundary('2026-02-30')).toBeUndefined()
    expect(matchFilters({}).playType).toBe('all')
  })

  test('changing a filter clears its scoped page cursor and offers only valid game modes', async () => {
    chooseLanguage('en')
    flush()
    window.history.replaceState(null, '', '/p/101/matches?mode=2v2&playType=ranked&season=all&cursor=old-page')
    const Router = createRouter({
      routes: [{ path: '/p/:playerId/matches', component: () => <FilterBar leader more /> }],
    })
    render(() => <Router />)
    const mode = screen.getByRole('group', { name: 'Mode' })
    expect(
      within(mode)
        .getAllByRole('button')
        .map(option => option.getAttribute('aria-label')),
    ).toEqual(['All modes', '1v1', '2v2', '3v3', '4v4', '5v5', '6v6', 'FFA'])
    fireEvent.click(within(mode).getByRole('button', { name: 'FFA' }))
    flush()
    expect(new URLSearchParams(window.location.search).get('mode')).toBe('ffa')
    expect(new URLSearchParams(window.location.search).has('cursor')).toBe(false)
    expect(new URLSearchParams(window.location.search).get('playType')).toBe('ranked')
  })
})

test('team curves require every pinned member and preserve missing saves and partial coverage', () => {
  const source = report()
  const series = (value: ReturnType<typeof report>, selection: string) =>
    viewSeries(canonicalAnalysisView(value, match().participants), 'science', selection, 'Team')
  const teams = series(source, 'teams')
  expect(teams[0]!.points.map(point => [point.x, point.y, point.status])).toEqual([
    [1, 15, 'observed'],
    [2, null, 'missing'],
    [3, null, 'missing'],
    [4, 24, 'observed'],
  ])
  source.players.pop()
  expect(series(source, 'teams')[0]!.points.every(point => point.y == null)).toBe(true)
  const single = series(report(), '101')[0]!
  expect(single.points[1]!.status).toBe('partial')
})

test('downsampling keeps null boundaries and event turns so SVG paths never bridge a recording gap', () => {
  const points = Array.from({ length: 1500 }, (_, x) => ({
    x,
    y: x === 301 || x === 302 ? null : x,
    status: 'observed' as const,
  }))
  const sampled = samplePoints(points, [311], 40)
  expect(sampled.some(point => point.x === 311)).toBe(true)
  expect(sampled.filter(point => point.y == null).map(point => point.x)).toEqual([301, 302])
  expect(chartSegments(sampled)).toHaveLength(2)
  chooseLanguage('en')
  flush()
  const view = render(() => (
    <StatisticsChart
      title="Science"
      unit="science/turn"
      series={[{ id: '101', label: 'Player 101', points }]}
      milestones={[311]}
      cursor={301}
    />
  ))
  expect(view.container.querySelectorAll('path')).toHaveLength(2)
  expect(view.container.querySelector('svg a')).toBeNull()
  expect(screen.getByRole('table').textContent).toContain('—')
})

test('analysis must belong to this completed result roster and pinned teams', () => {
  expect(boundAnalysis(report(), match())).toBeTruthy()
  expect(boundAnalysis({ ...report(), matchId: 'other-match' }, match())).toBeNull()
  const wrongTeam = report()
  wrongTeam.players[0]!.team = 2
  expect(boundAnalysis(wrongTeam, match())).toBeNull()
  const duplicate = report()
  duplicate.players.push(duplicate.players[0]!)
  expect(boundAnalysis(duplicate, match())).toBeNull()
})

test('the compact analysis the server sends reads the same as the full form', () => {
  const full = report()
  full.players[0]!.turns[1]!.values.science = 12.25
  full.events = [
    {
      playerId: '102',
      type: 'techCompleted',
      turn: 2,
      previousTurn: 1,
      evidence: 'snapshot-difference',
      details: { hash: 42 },
    },
  ]
  full.starts = [
    {
      seat: 1,
      from: 'settler',
      water: 'lake',
      hills: true,
      food: 40,
      production: 21,
      goodTiles: 6,
      chops: 3,
      resources: [{ type: 'RESOURCE_IRON', kind: 'strategic', distance: 2 }],
      nearestAlly: null,
      nearestEnemy: 12,
      naturalWonder: 'FEATURE_CRATER_LAKE',
    },
  ]
  const compact = JSON.parse(JSON.stringify(compactPublicGameAnalysis(full)))
  expect(compact.schemaVersion).toBe(2)
  full.players[0]!.turns[1]!.values.science = 12.3
  expect(boundAnalysis(compact, match())).toEqual(boundAnalysis(full, match()))
  expect(canonicalAnalysisView(boundAnalysis(compact, match())!, match().participants).starts).toEqual(full.starts)
  compact.events.rows[0][2] = 5
  expect(boundAnalysis(compact, match())).toBeNull()
  const broken = JSON.parse(JSON.stringify(compactPublicGameAnalysis(report())))
  broken.players[1].values.science = [1, 2, 3, 4]
  expect(boundAnalysis(broken, match())).toBeNull()
})

test('legacy results do not appear under an RP heading, and unready ranks never expose cached numbers', () => {
  chooseLanguage('en')
  flush()
  const historical = match()
  historical.participants.forEach(player => {
    player.rating.system = 'legacy'
  })
  window.history.replaceState(null, '', '/match/sample-match')
  const Router = createRouter({
    routes: [{ path: '/match/:sessionId', component: () => <Scoreboard match={historical} /> }],
  })
  render(() => <Router />)
  expect(screen.getAllByRole('columnheader', { name: 'Rating change' }).length).toBeGreaterThan(0)
  expect(screen.queryByRole('columnheader', { name: 'RP' })).toBeNull()
  const profile: PlayerProfile = {
    player: historical.participants[0]!,
    playType: 'all',
    season: { selection: 'current', id: 'sample-season', number: 1, label: 'Season 1' },
    ratingSeason: null,
    record: { games: 1, wins: 1, firstPlaceRate: 100 },
    ratings: [
      {
        mode: 'duo',
        system: 'rp',
        rating: 9876,
        rank: 4,
        champion: false,
        tier: null,
        divisionMinimum: null,
        label: null,
        games: 1,
        wins: 1,
        peak: null,
        averageEnemy: null,
      },
    ],
    overall: { tier: null, divisionMinimum: null, label: null },
    ratingsReady: false,
    rankingsReady: false,
    leaders: [],
    recent: { games: 0, wins: 0, ratingChange: null, streak: null, results: [], leaders: [] },
    lastPlayedAt: null,
    summaryUpdatedAt: null,
    tags: [],
    trophies: [],
    analysis: { status: 'unavailable' },
  }
  const ranks = render(() => (
    <RankCard row={profile.ratings[0]!} ratingsReady={profile.ratingsReady} rankingsReady={profile.rankingsReady} />
  ))
  expect(ranks.container.textContent).not.toContain('9,876')
  expect(ranks.container.textContent).not.toContain('#4')
})

test('a Champion shows as Champion, not as the Elite tier they hold', () => {
  chooseLanguage('en')
  flush()
  const row: RatingRow = {
    mode: 'duel',
    system: 'rp',
    rating: 2214,
    rank: 1,
    champion: true,
    tier: 'tier1',
    divisionMinimum: null,
    label: 'Elite',
    games: 40,
    wins: 30,
    peak: null,
    averageEnemy: null,
  }
  const card = render(() => <RankCard row={row} ratingsReady rankingsReady />)
  expect(card.container.textContent).toContain('Champion')
  expect(card.container.textContent).not.toContain('Elite')
  expect(card.container.querySelector('.i-ph\\:crown-cross-duotone')).not.toBeNull()
  card.unmount()
  const elite = render(() => <RankCard row={{ ...row, champion: false }} ratingsReady rankingsReady />)
  expect(elite.container.textContent).toContain('Elite')
  expect(elite.container.querySelector('.i-ph\\:crown-simple-duotone')).not.toBeNull()
})

describe('Discord Activity analysis', () => {
  beforeEach(() => {
    const embedded = vi.spyOn(platform, 'isEmbedded').mockReturnValue(true)
    return () => {
      embedded.mockRestore()
    }
  })

  test('analysis selection changes exact values and keeps its player across categories without treating missing team values as zero', async () => {
    chooseLanguage('en')
    flush()
    window.history.replaceState(null, '', '/analysis')
    function Explorer() {
      const [search, setSearch] = createSignal<Record<string, string | undefined>>({ analysis: 'research', turn: '2' })
      return (
        <AnalysisExplorer
          view={canonicalAnalysisView(report(), match().participants)}
          teamMode
          search={search()}
          update={patch => setSearch(previous => Object.assign({}, previous, patch))}
        />
      )
    }
    const Router = createRouter({ routes: [{ path: '/analysis', component: Explorer }] })
    render(() => <Router />)
    await chooseOption('Compare', 'Team totals')
    expect(screen.getByRole('cell', { name: '—' })).toBeTruthy()
    expect(screen.getByRole('cell', { name: 'Unavailable' })).toBeTruthy()
    await chooseOption('Compare', 'Player 101')
    expect(screen.getByRole('cell', { name: '12' })).toBeTruthy()
    expect(screen.getByRole('cell', { name: 'Partial' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Military' }))
    flush()
    expect(screen.getByRole('combobox', { name: 'Compare' }).textContent).toContain('Player 101')
  })

  test('changing analysis language relabels metrics, units and numbers without changing curves, and unavailable metrics are not choices', async () => {
    chooseLanguage('en')
    flush()
    const source = report()
    source.players[0]!.turns[1]!.values.science = 12.5
    window.history.replaceState(null, '', '/analysis')
    function Explorer() {
      const [search, setSearch] = createSignal<Record<string, string | undefined>>({
        analysis: 'research',
        subject: '101',
        turn: '2',
      })
      return (
        <AnalysisExplorer
          view={canonicalAnalysisView(source, match().participants)}
          teamMode
          search={search()}
          update={patch => setSearch(previous => Object.assign({}, previous, patch))}
        />
      )
    }
    const Router = createRouter({ routes: [{ path: '/analysis', component: Explorer }] })
    const view = render(() => <Router />)
    const paths = () => [...view.container.querySelectorAll('svg path')].map(path => path.getAttribute('d'))
    const original = paths()
    try {
      await chooseLanguage('de')
      flush()
      expect(screen.getByLabelText('Messwert').textContent).toContain('Wissenschaft der Städte')
      expect(view.container.querySelector('figcaption')?.textContent).toContain('Wissenschaft/Runde')
      expect(screen.getByRole('cell', { name: '12,5' })).toBeTruthy()
      expect(paths()).toEqual(original)
      expect(formatStatistic(1234.5)).toBe(new Intl.NumberFormat('de', { maximumFractionDigits: 1 }).format(1234.5))
      await chooseLanguage('ja')
      flush()
      expect(screen.getByLabelText('項目').textContent).toContain('都市の科学力')
      expect(view.container.querySelector('figcaption')?.textContent).toContain('科学力/ターン')
      expect(paths()).toEqual(original)
      fireEvent.click(screen.getByRole('button', { name: '軍事' }))
      flush()
      const metric = screen.getByRole('combobox', { name: '項目' })
      vi.spyOn(metric, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 200, 34))
      fireEvent.click(metric)
      flush()
      await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(supportedMetrics('military').length))
      expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(
        supportedMetrics('military').map(metricLabel),
      )
    } finally {
      chooseLanguage('en')
      flush()
    }
  })

  test('military and economy summaries count damage, kills and gold in deals over the chosen turns, and say when a log is missing', () => {
    chooseLanguage('en')
    flush()
    const source = report()
    const [first, second] = source.players
    for (const [index, point] of first!.turns.entries()) {
      Object.assign(point.values, {
        damageDealt: [10, 30, 70][index],
        damageTaken: [0, 5, 5][index],
        kills: [0, 1, 3][index],
        unitsLost: 0,
        citiesConquered: [0, 0, 1][index],
        citiesLost: 0,
        pillagedImprovements: 0,
        pillagedBuildings: 0,
        pillagedDistricts: 0,
      })
    }
    for (const point of second!.turns) {
      Object.assign(point.values, {
        damageDealt: 0,
        damageTaken: 40,
        kills: 0,
        unitsLost: 2,
        citiesConquered: 0,
        citiesLost: 1,
        pillagedImprovements: 2,
        pillagedBuildings: 1,
        pillagedDistricts: 0,
      })
    }
    source.goldTransfers = [
      { turn: 1, fromPlayerId: '102', toPlayerId: '101', amount: 30, duration: 0 },
      { turn: 2, fromPlayerId: '101', toPlayerId: '102', amount: 50, duration: 0 },
      { turn: 4, fromPlayerId: '102', toPlayerId: '101', amount: 5, duration: 30 },
    ]
    const [search, setSearch] = createSignal<Record<string, string | undefined>>({
      analysis: 'military',
      turnFrom: '2',
    })
    const [shown, setShown] = createSignal(source)
    window.history.replaceState(null, '', '/analysis')
    const Router = createRouter({
      routes: [
        {
          path: '/analysis',
          component: () => (
            <AnalysisExplorer
              view={canonicalAnalysisView(shown(), match().participants)}
              teamMode
              search={search()}
              update={patch => setSearch(previous => Object.assign({}, previous, patch))}
            />
          ),
        },
      ],
    })
    render(() => <Router />)
    const cells = (table: string, player: string) =>
      within(screen.getByRole('table', { name: table }))
        .getAllByRole('row')
        .find(row => row.textContent?.includes(player))!
        .querySelectorAll('[role="cell"]')
    const text = (list: NodeListOf<Element>) => [...list].slice(1).map(cell => cell.textContent)
    // From turn 2, the totals before it are subtracted.
    expect(text(cells('Damage', 'Player 101'))).toEqual(['60', '5'])
    expect(text(cells('Units and cities', 'Player 101'))).toEqual(['3', '0', '1', '0', '0'])
    expect(text(cells('Units and cities', 'Player 102'))).toEqual(['0', '0', '0', '0', '0'])

    setSearch({ analysis: 'economy' })
    flush()
    expect(text(cells('Gold in deals', 'Player 101'))).toEqual(['50', '30', '0', '5'])
    const pairs = within(screen.getByRole('table', { name: 'Gold sent between players' })).getAllByRole('row')
    expect(pairs.map(row => [...row.querySelectorAll('[role="cell"]')].map(cell => cell.textContent))).toContainEqual([
      expect.stringContaining('Player 102'),
      expect.stringContaining('Player 101'),
      '30',
      '5 for 30 turns',
    ])

    const without = report()
    setShown(without)
    flush()
    expect(screen.getByText("Gold sent between players wasn't recorded for this game.")).toBeTruthy()
    setSearch({ analysis: 'military' })
    flush()
    expect(screen.getByText("Damage dealt and taken weren't recorded for this game.")).toBeTruthy()
    expect(
      screen.getByText("Units defeated, cities captured and pillaging weren't recorded for this game."),
    ).toBeTruthy()
  })
})
test('profile most-played factions preserve the selected history filters instead of opening an unsupported leader rank', async () => {
  chooseLanguage('en')
  flush()
  const faction = redDeathLeaders[0]!
  const profile: PlayerProfile = {
    player: match().participants[0]!,
    playType: 'ranked',
    season: { selection: 4, id: 'sample-season', number: 4, label: 'Season 4' },
    ratingSeason: { id: 'sample-season', number: 4, label: 'Season 4' },
    record: { games: 1, wins: 1, firstPlaceRate: 100 },
    ratings: [],
    overall: { tier: null, divisionMinimum: null, label: null },
    ratingsReady: true,
    rankingsReady: true,
    leaders: [{ leaderId: faction.id, games: 1, wins: 1, firstPlaceRate: 100 }],
    recent: { games: 0, wins: 0, ratingChange: null, streak: null, results: [], leaders: [] },
    lastPlayedAt: null,
    summaryUpdatedAt: null,
    tags: [],
    trophies: [],
    analysis: { status: 'unavailable' },
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      return Response.json(
        url.pathname.endsWith('/players/101') ? profile : { items: [], nextCursor: null, season: profile.season },
      )
    }),
  )
  window.history.replaceState(null, '', '/p/101?season=4&mode=ffa&playType=ranked&from=2026-01-01')
  const Router = createRouter({ routes: [{ path: '/p/:playerId', component: ProfilePage }] })
  render(() => <Router />)
  const factionLink = () => screen.getByRole('link', { name: name => name.startsWith(faction.name) })
  await waitFor(() => expect(factionLink()).toBeTruthy())
  const link = new URL(factionLink().getAttribute('href')!, 'http://localhost')
  expect(link.pathname).toBe('/p/101/matches')
  expect(Object.fromEntries(link.searchParams)).toMatchObject({
    season: '4',
    mode: 'ffa',
    playType: 'ranked',
    from: '2026-01-01',
    leaderId: faction.id,
  })
})

test('maximum-size synthetic chart preserves every event position and leaves missing values blank', () => {
  chooseLanguage('en')
  flush()
  const series = Array.from({ length: 12 }, (_entry, player) => ({
    id: `synthetic-${player}`,
    label: `Player ${player + 1}`,
    points: Array.from({ length: 1500 }, (_, index) => ({
      x: index + 1,
      y: index === 749 ? null : (player + 1) * 100 + index,
      status: index === 749 ? ('missing' as const) : ('observed' as const),
    })),
  }))
  const events = Array.from({ length: 12000 }, (_, index) => Math.floor(index / 8) + 1)
  const started = performance.now()
  const view = render(() => (
    <StatisticsChart
      title="Synthetic city science"
      unit="science/turn"
      series={series}
      milestones={events}
      cursor={750}
    />
  ))
  flush()
  const elapsed = performance.now() - started
  const groups = [...view.container.querySelectorAll('svg g[data-series]')]
  expect(groups).toHaveLength(series.length)
  groups.forEach((group, index) => {
    expect(group.querySelectorAll('path')).toHaveLength(chartSegments(series[index]!.points).length)
    expect(group.querySelectorAll('circle, rect, polygon')).toHaveLength(
      series[index]!.points.filter(point => point.y != null).length,
    )
  })
  expect(screen.getAllByRole('cell', { name: '—' })).toHaveLength(series.length)
  console.warn(
    `Synthetic statistics render: ${series.length} players × 1500 turns, ${events.length} events, ${elapsed.toFixed(1)} ms (local test, not a device guarantee).`,
  )
  view.unmount()
}, 30_000)

/** Player names link to profiles, so the explorer needs a router. */
function showExplorer(component: () => JSX.Element) {
  window.history.replaceState(null, '', '/game')
  const Router = createRouter({ routes: [{ path: '/game', component }] })
  return render(() => <Router />)
}

test('the comparison ignores old filters, keeps all players, and offers only additional recorded metrics', async () => {
  chooseLanguage('en')
  flush()
  const source = report()
  for (const player of source.players) {
    for (const point of player.turns)
      Object.assign(point.values, { treasury: point.turn * 4, technologies: point.turn, units: point.turn })
  }
  const view = canonicalAnalysisView(source, match().participants)
  const [search, setSearch] = createSignal<Record<string, string | undefined>>({
    analysis: 'research',
    turn: '1',
    turnFrom: '2',
    turnTo: '2',
    subject: 'teams',
    metric: 'science',
    pacePlayer: '1',
  })
  const page = showExplorer(() => (
    <AnalysisExplorer
      view={view}
      teamMode
      search={search()}
      update={patch => setSearch(previous => ({ ...previous, ...patch }))}
    />
  ))
  const buttons = within(screen.getByRole('group', { name: 'Metric' })).getAllByRole('button')
  expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['Treasury', metricLabel('technologies')])
  expect(page.container.querySelectorAll('g[data-series]')).toHaveLength(2)
  expect(screen.queryByRole('slider')).toBeNull()
  expect(screen.queryByRole('table')).toBeNull()
  fireEvent.click(buttons[1]!)
  flush()
  expect(page.container.querySelector('figcaption')?.textContent).toBe(metricLabel('technologies'))
  expect(screen.getByRole('button', { name: 'Player 102' }).getAttribute('aria-pressed')).toBe('true')
  const plot = page.container.querySelector<HTMLElement>('.pg-plot')!
  fireEvent.focus(plot)
  flush()
  expect(screen.getByRole('status').textContent).toContain('Turn 4')
  fireEvent.keyDown(plot, { key: 'ArrowLeft' })
  flush()
  expect(screen.getByRole('status').textContent).toContain('—')
  fireEvent.click(buttons[0]!)
  flush()
  const paths = () => [...page.container.querySelectorAll('svg path')].map(path => path.getAttribute('d'))
  const original = paths()
  try {
    await chooseLanguage('de')
    flush()
    expect(page.container.querySelector('figcaption')?.textContent).toBe('Goldvorrat')
    expect(paths()).toEqual(original)
    expect(formatStatistic(1234.5)).toBe(new Intl.NumberFormat('de', { maximumFractionDigits: 1 }).format(1234.5))
  } finally {
    await chooseLanguage('en')
    flush()
  }
})

test('coverage only reports actual gaps and unreadable saves, and keeps the empty report message', () => {
  chooseLanguage('en')
  flush()
  const source = report()
  const [coverage, update] = createSignal({ ...source.coverage, gaps: [] as typeof source.coverage.gaps })
  const page = showExplorer(() => (
    <AnalysisExplorer
      view={canonicalAnalysisView({ ...source, coverage: coverage() }, match().participants)}
      teamMode
      search={{}}
      update={() => {}}
    />
  ))
  const notice = () => page.container.querySelector('.stats-analysis-coverage')
  expect(notice()).toBeNull()
  update(source.coverage)
  flush()
  expect(notice()?.textContent).toContain('1 recording gap')
  expect(notice()?.textContent).not.toContain('unreadable')
  update({ ...source.coverage, failedCaptures: 2 })
  flush()
  expect(notice()?.textContent).toContain('1 recording gap')
  expect(notice()?.textContent).toContain('2 unreadable saves')
  update({ ...source.coverage, gaps: [], failedCaptures: 1 })
  flush()
  expect(notice()?.textContent).not.toContain('recording gap')
  expect(notice()?.textContent).toBe('1 unreadable save')
  update({ ...source.coverage, state: 'unavailable' })
  flush()
  expect(screen.getByRole('status').textContent).toContain('No recorded values')
})

test('local players use readable leader names and the selected player’s named events', () => {
  chooseLanguage('en')
  flush()
  const view = comparisonView()
  expect(view.subjects[0]!.label).toBe('Ahiram')
  expect(view.subjects[1]!.label).toBe('Mariner')
  const [search, setSearch] = createSignal<Record<string, string | undefined>>({})
  const page = showExplorer(() => <AnalysisExplorer view={view} teamMode search={search()} update={setSearch} />)
  expect(page.container.textContent).not.toContain('LEADER_')
  expect(screen.getByRole('button', { name: 'Ahiram' }).textContent).toBe('Ahiram')
  const timeline = () => page.container.querySelector('.pg-events')?.textContent
  expect(timeline()).toContain('Pyramids')
  fireEvent.click(screen.getByRole('button', { name: 'Mariner' }))
  flush()
  expect(search().pacePlayer).toBe('1')
  expect(screen.getByRole('button', { name: 'Mariner' }).getAttribute('aria-pressed')).toBe('true')
  expect(page.container.querySelector('.pg-end[data-active]')?.textContent).toBe('Mariner')
  expect(timeline()).toContain('Oracle')
  expect(timeline()).not.toContain('Pyramids')
})

test('twelve players keep separate curves and breaks across 1500 turns', () => {
  chooseLanguage('en')
  flush()
  const series = Array.from({ length: 12 }, (_entry, player) => ({
    id: `synthetic-${player}`,
    label: `Player ${player + 1}`,
    points: Array.from({ length: 1500 }, (_, index) => ({
      x: index + 1,
      y: index === 749 ? null : (player + 1) * 100 + index,
      status: index === 749 ? ('missing' as const) : ('observed' as const),
    })),
  }))
  const game = {
    ...comparisonView(),
    subjects: series.map(({ id, label }) => ({ key: id, label, team: null, turns: [] })),
  }
  const view = render(() => <CompareChart title="Treasury" view={game} series={series} />)
  flush()
  const groups = [...view.container.querySelectorAll('svg g[data-series]')]
  expect(groups).toHaveLength(series.length)
  groups.forEach((group, index) => {
    expect(group.querySelectorAll('path')).toHaveLength(chartSegments(series[index]!.points).length)
  })
  expect(view.container.querySelectorAll('.pg-end')).toHaveLength(12)
  view.unmount()
}, 30_000)

test('whole-game summaries hide missing logs and ignore old turn filters', () => {
  const game = comparisonView()
  const page = showExplorer(() => (
    <AnalysisExplorer view={game} teamMode search={{ turnFrom: '70' }} update={() => {}} />
  ))
  expect(within(screen.getByRole('table', { name: 'Gold in deals' })).getAllByText('90').length).toBeGreaterThan(0)
  expect(screen.getByRole('button', { name: 'Military' })).toBeTruthy()
  page.unmount()
  showExplorer(() => (
    <AnalysisExplorer
      view={canonicalAnalysisView(report(), match().participants)}
      teamMode
      search={{}}
      update={() => {}}
    />
  ))
  expect(screen.queryByRole('table')).toBeNull()
})

test('a solo recording needs no player picker or empty timeline', () => {
  const view = canonicalAnalysisView(report(), match().participants.slice(0, 1))
  view.events = []
  const page = showExplorer(() => <AnalysisExplorer view={view} teamMode={false} search={{}} update={() => {}} />)
  expect(page.container.querySelector('.pg-players')).toBeNull()
  expect(page.container.querySelector('.pg-events')).toBeNull()
})

test('key events skip timings, unknown items and repeated assignments, and distinguish city losses', () => {
  chooseLanguage('en')
  flush()
  const view = comparisonView()
  const player = view.subjects[0]!
  const other = view.subjects[1]!
  const base = { subjectKey: player.key, previousTurn: 9, evidence: 'snapshot-difference' as const }
  const assignment = {
    ...base,
    type: 'governorAssigned' as const,
    details: { governorType: civHash('GOVERNOR_THE_EDUCATOR') },
  }
  const pace = view.pace!.players.find(entry => entry.slot === player.slot)!
  pace.timings = { ...pace.timings, goldenAge1: 20, eraChange2: 45, tier2Government: 31 }
  view.events = [
    { ...assignment, turn: 19 },
    { ...base, type: 'cityBuiltItemCompleted', turn: 11, details: { itemHash: -1 } },
    { ...base, type: 'ageChanged', turn: 20, details: { currentHasGoldenAge: true } },
    { ...base, type: 'ageChanged', turn: 45, details: { currentHasDarkAge: true } },
    {
      ...base,
      type: 'governmentChanged',
      turn: 31,
      details: { currentGovernment: civHash('GOVERNMENT_MERCHANT_REPUBLIC') },
    },
    { ...assignment, turn: 10 },
    {
      ...base,
      type: 'cityOwnerChanged',
      turn: 50,
      details: { previousOwner: other.slot!, name: 'LOC_CITY_NAME_ROME' },
    },
    {
      ...base,
      type: 'cityOwnerChanged',
      subjectKey: other.key,
      turn: 55,
      details: { previousOwner: player.slot!, name: 'Rome' },
    },
    { ...base, type: 'cityOwnerChanged', turn: 60, details: {} },
  ]
  const events = keyEvents(view, player)
  expect(events.map(item => item.turn)).toEqual([10, 50, 55])
  expect(events.slice(1).map(item => item.label)).toEqual(['Captured Rome', 'Lost Rome'])
})
