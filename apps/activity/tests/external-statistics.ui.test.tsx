import type { ChartPoint } from '../src/client/client/statistics-model'
import type { PublicExternalGameAnalysis, PublicExternalGameFiles } from '@civup/session/game-archive'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { CIVUP_ANALYSIS_METRICS } from '@civup/analyzer/postgame'
import { compactPublicExternalGameAnalysis } from '@civup/session/game-archive'
import { externalAnalysisView, viewSeries } from '../src/client/client/analysis-view'
import { ExternalGamePage } from '../src/client/client/ExternalGamePage'
import { chooseLanguage } from '../src/client/client/preferences'
import { chartDomains } from '../src/client/client/StatisticsChart'

const metadata = {
  archiveKind: 'external',
  gameId: 'sample-external',
  completion: 'uploader-attested',
  contributedAt: Date.UTC(2026, 0, 1),
} as const
const values = (science: number) =>
  Object.fromEntries(
    Object.keys(CIVUP_ANALYSIS_METRICS).map(key => [key, key === 'science' ? science : null]),
  ) as PublicExternalGameAnalysis['slots'][number]['turns'][number]['values']
function report(): PublicExternalGameAnalysis {
  return {
    ...metadata,
    schemaVersion: 1,
    status: 'completed',
    analysisVersion: 1,
    metrics: CIVUP_ANALYSIS_METRICS,
    coverage: {
      state: 'partial',
      wholeMatch: 'unknown',
      turns: [1, 3],
      gaps: [{ fromTurn: 2, toTurn: 2 }],
      failedCaptures: 0,
    },
    slots: [
      {
        slot: 0,
        team: 1,
        identity: 'unverified',
        turns: [
          { turn: 1, coverage: 'observed', values: values(10) },
          { turn: 3, coverage: 'observed', values: values(12) },
        ],
      },
      { slot: 4, team: 1, identity: 'unverified', turns: [{ turn: 1, coverage: 'observed', values: values(5) }] },
    ],
    events: [
      {
        slot: 4,
        type: 'unitFirstObserved',
        turn: 1,
        previousTurn: 0,
        evidence: 'snapshot-difference',
        details: { unitId: 7 },
      },
    ],
    performance: { status: 'unavailable', reason: 'not-calibrated' },
  }
}

test('external slot projection preserves sparse slot references and missing team members without canonical identities', () => {
  const source = report()
  const view = externalAnalysisView(source, metadata.gameId, slot => `Slot ${slot}`)!
  expect(view.subjects.map(subject => [subject.key, subject.label])).toEqual([
    ['slot:0', 'Slot 0'],
    ['slot:4', 'Slot 4'],
  ])
  expect(view.subjects.every(subject => !Object.hasOwn(subject, 'player'))).toBe(true)
  expect(view.events[0]!.subjectKey).toBe('slot:4')
  expect(JSON.stringify(view)).not.toContain('playerId')
  expect(viewSeries(view, 'science', 'teams', 'Team')[0]!.points.map(point => [point.x, point.y])).toEqual([
    [1, 15],
    [2, null],
    [3, null],
  ])
  expect(externalAnalysisView(source, 'other-external', String)).toBeNull()
  const badSlot = report()
  badSlot.events[0]!.slot = 12
  expect(externalAnalysisView(badSlot, metadata.gameId, String)).toBeNull()
  const duplicate = report()
  duplicate.slots.push(duplicate.slots[0]!)
  expect(externalAnalysisView(duplicate, metadata.gameId, String)).toBeNull()
  expect(view.transfers).toBeNull()
  const gold = report()
  gold.goldTransfers = [{ turn: 2, from: 0, to: 4, amount: 40, duration: 0 }]
  expect(externalAnalysisView(gold, metadata.gameId, String)!.transfers).toEqual([
    { turn: 2, from: 'slot:0', to: 'slot:4', amount: 40, duration: 0 },
  ])
  gold.goldTransfers[0]!.to = 7
  expect(externalAnalysisView(gold, metadata.gameId, String)).toBeNull()
})

test('the compact external analysis reads the same as the full form', () => {
  const compact = JSON.parse(JSON.stringify(compactPublicExternalGameAnalysis(report())))
  expect(compact.schemaVersion).toBe(2)
  expect(externalAnalysisView(compact, metadata.gameId, String)).toEqual(
    externalAnalysisView(report(), metadata.gameId, String),
  )
  compact.slots[0].coverage = ['observed', 'unknown']
  expect(externalAnalysisView(compact, metadata.gameId, String)).toBeNull()
})

test('chart domains handle 64 sparse external slots over 1500 nonconsecutive turns without rendering', () => {
  const source = report()
  const turns = Array.from({ length: 1500 }, (_, index) => index * 2)
  source.coverage.turns = turns
  source.coverage.gaps = turns.slice(1).map(turn => ({ fromTurn: turn - 1, toTurn: turn - 1 }))
  source.slots = Array.from({ length: 64 }, (_, slot) => ({
    slot,
    team: null,
    identity: 'unverified',
    turns: turns
      .filter((_turn, index) => index % 64 === slot)
      .map(turn => ({ turn, coverage: 'observed', values: values(slot + 1) })),
  }))
  source.events = []
  const view = externalAnalysisView(source, metadata.gameId, slot => `Slot ${slot}`)!
  const series = viewSeries(view, 'science', 'all', 'Team')
  expect(series).toHaveLength(64)
  expect(series.reduce((count, row) => count + row.points.length, 0)).toBe(191936)
  expect(series[0]!.points[1]!.y).toBeNull()
  expect(chartDomains(series)).toEqual({ minX: 0, maxX: 2998, minY: 0, maxY: 64, available: true })
})

test('chart domains preserve empty, missing, nonfinite, negative and single-value bounds', () => {
  const point = (x: number, y: number | null): ChartPoint => ({ x, y, status: y == null ? 'missing' : 'observed' })
  const cases: { points: ChartPoint[]; expected: ReturnType<typeof chartDomains> }[] = [
    { points: [], expected: { minX: Infinity, maxX: Infinity, minY: 0, maxY: 1, available: false } },
    { points: [point(3, null)], expected: { minX: 3, maxX: 4, minY: 0, maxY: 1, available: false } },
    { points: [point(NaN, 5)], expected: { minX: Infinity, maxX: Infinity, minY: 0, maxY: 5, available: false } },
    { points: [point(3, 0)], expected: { minX: 3, maxX: 4, minY: 0, maxY: 1, available: true } },
    { points: [point(3, 17)], expected: { minX: 3, maxX: 4, minY: 0, maxY: 17, available: true } },
    { points: [point(-3, -5)], expected: { minX: -3, maxX: -2, minY: -5, maxY: 1, available: true } },
    {
      points: [
        point(NaN, -4),
        point(Infinity, null),
        point(2, NaN),
        point(-Infinity, 9),
        point(3, Infinity),
        point(4, null),
      ],
      expected: { minX: 2, maxX: 4, minY: -4, maxY: 9, available: true },
    },
  ]
  expect(chartDomains([])).toEqual(cases[0]!.expected)
  for (const { points, expected } of cases)
    expect(chartDomains([{ id: 'sample', label: 'Sample', points }])).toEqual(expected)
})

test('completed external analysis renders unverified slot labels without profile or match links', async () => {
  chooseLanguage('en')
  flush()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(String(input).endsWith('/analysis') ? report() : { ...metadata, files: [], nextCursor: null }),
    ),
  )
  window.history.replaceState(null, '', `/games/${metadata.gameId}?analysis=timeline&subject=slot%3A4`)
  const Router = createRouter({ routes: [{ path: '/games/:gameId', component: ExternalGamePage }] })
  const view = render(() => <Router />)
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Compare' }).textContent).toBe('Player 5'))
  expect(screen.getByRole('heading', { name: 'Uploaded game' })).toBeTruthy()
  expect(view.container.querySelectorAll('a[href^="/p/"], a[href^="/match/"]')).toHaveLength(0)
  expect(screen.queryByRole('columnheader', { name: 'RP' })).toBeNull()
})

test('external raw files remain downloadable after analysis failure and URL pagination forwards only its bounded cursor', async () => {
  chooseLanguage('en')
  flush()
  const requests: { url: URL; init?: RequestInit }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      requests.push({ url, init })
      if (url.pathname.endsWith('/analysis')) return Response.json({ ...metadata, status: 'failed' })
      const next = url.searchParams.get('after') === 'artifact-a'
      const files: PublicExternalGameFiles = {
        ...metadata,
        files: [
          {
            id: next ? 'artifact-b' : 'artifact-a',
            fileName: next ? 'recording-b.zip' : 'recording-a.zip',
            byteLength: 1024,
            available: !next,
          },
        ],
        nextCursor: next ? null : 'artifact-a',
      }
      return Response.json(files)
    }),
  )
  window.history.replaceState(null, '', `/games/${metadata.gameId}?analysis=research&turn=3`)
  const Router = createRouter({ routes: [{ path: '/games/:gameId', component: ExternalGamePage }] })
  render(() => <Router />)
  const download = await screen.findByRole('link', { name: 'Download' })
  expect(download.getAttribute('href')).toBe(`/api/public/external-games/${metadata.gameId}/files/artifact-a`)
  expect(download.hasAttribute('download')).toBe(true)
  expect(screen.getByRole('status').textContent).toContain('Analysis could not be completed.')
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  flush()
  await waitFor(() => expect(screen.getByText('recording-b.zip')).toBeTruthy())
  expect(screen.queryByRole('link', { name: 'Download' })).toBeNull()
  expect(Object.fromEntries(new URLSearchParams(window.location.search))).toMatchObject({
    analysis: 'research',
    turn: '3',
    after: 'artifact-a',
  })
  expect(requests.some(request => request.url.searchParams.get('after') === 'artifact-a')).toBe(true)
  for (const request of requests) {
    expect(request.init?.credentials).toBe('omit')
    expect(request.init?.headers).toEqual({ Accept: 'application/json' })
    expect([...request.url.searchParams.keys()].every(key => key === 'after')).toBe(true)
    expect(request.url.pathname.startsWith('/api/public/external-games/')).toBe(true)
  }
  fireEvent.click(screen.getByRole('button', { name: 'First page' }))
  flush()
  await waitFor(() => expect(screen.getByRole('link', { name: 'Download' })).toBeTruthy())
  expect(new URLSearchParams(window.location.search).has('after')).toBe(false)
})

test('refresh rereads analysis and files without losing the selected URL filters', async () => {
  chooseLanguage('en')
  flush()
  let analysisReads = 0
  let fileReads = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/analysis')) {
        analysisReads++
        return Response.json({ ...metadata, status: analysisReads === 1 ? 'pending' : 'failed' })
      }
      fileReads++
      return Response.json({ ...metadata, files: [], nextCursor: null })
    }),
  )
  window.history.replaceState(null, '', `/games/${metadata.gameId}?analysis=research&turn=3&after=artifact-a`)
  const Router = createRouter({ routes: [{ path: '/games/:gameId', component: ExternalGamePage }] })
  render(() => <Router />)
  await waitFor(() => expect(screen.getByText('Analysis is processing.')).toBeTruthy())
  expect(fileReads).toBe(1)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  flush()
  await waitFor(() => expect(screen.getByText('Analysis could not be completed.')).toBeTruthy())
  expect(analysisReads).toBe(2)
  expect(fileReads).toBe(2)
  expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
    analysis: 'research',
    turn: '3',
    after: 'artifact-a',
  })
})

test('switching or disposing external archives aborts both reads and ignores a late old analysis', async () => {
  chooseLanguage('en')
  flush()
  const signals: AbortSignal[] = []
  let resolveOld: ((value: Response) => void) | undefined
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal)
      const url = new URL(String(input), 'http://localhost')
      const gameId = url.pathname.includes('/first-upload/') ? 'first-upload' : 'second-upload'
      if (url.pathname.endsWith('/analysis') && gameId === 'first-upload') {
        return new Promise<Response>(resolve => {
          resolveOld = resolve
        })
      }
      return Promise.resolve(
        Response.json(
          url.pathname.endsWith('/analysis')
            ? { ...metadata, gameId, status: 'unavailable' }
            : { ...metadata, gameId, files: [], nextCursor: null },
        ),
      )
    }),
  )
  window.history.replaceState(null, '', '/games/first-upload')
  function Page() {
    const [gameId, setGameId] = createSignal('first-upload')
    return (
      <>
        <button onClick={() => setGameId('second-upload')}>Switch archive</button>
        <ExternalGamePage gameId={gameId()} />
      </>
    )
  }
  const Router = createRouter({ routes: [{ path: '/games/:gameId', component: Page }] })
  const view = render(() => <Router />)
  await waitFor(() => expect(resolveOld).toBeTruthy())
  const first = signals.slice()
  fireEvent.click(screen.getByRole('button', { name: 'Switch archive' }))
  flush()
  await waitFor(() => expect(screen.getByText('Detailed analysis is unavailable for this upload.')).toBeTruthy())
  expect(first.every(signal => signal.aborted)).toBe(true)
  resolveOld!(Response.json({ ...report(), gameId: 'first-upload' }))
  await Promise.resolve()
  flush()
  expect(screen.queryByRole('combobox', { name: 'Metric' })).toBeNull()
  view.unmount()
  expect(signals.every(signal => signal.aborted)).toBe(true)
})
