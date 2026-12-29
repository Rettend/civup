import type { Benchmark, ShippedCohort } from '@civup/analyzer/pace/benchmarks'
import { afterEach, expect, test, vi } from 'vitest'
import { benchmarkFixture } from '../../../packages/civup-analyzer/src/benchmark.fixture'
import { loadBenchmarks } from '../src/client/client/benchmarks.ts'
import worker from '../src/server/index.ts'

const shipped = benchmarkFixture()
const target = { leader: 'LEADER_TRAJAN', speed: 'GAMESPEED_ONLINE', mode: 'duel', rankBand: 'elite' } as const
function sample(source: Benchmark['cohort']['source']): Benchmark {
  return { cohort: { ...target, source }, metric: 'cities', points: [{ turn: 1, n: 12, p25: 1, p50: 1, p75: 1 }] }
}
afterEach(() => {
  vi.unstubAllGlobals()
})
test('concurrent pace views share a public read and keep each bootstrap source separate', async () => {
  const server = sample('civup')
  const fetch = vi.fn(async () => Response.json([server]))
  vi.stubGlobal('fetch', fetch)
  const local = [sample('archive'), sample('civgg')]
  const [a, b] = await Promise.all([loadBenchmarks(target, local), loadBenchmarks(target, [])])
  expect(a).toEqual([server, ...local])
  expect(b).toEqual([server])
  await loadBenchmarks(target)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledWith(
    '/api/public/statistics/benchmarks/LEADER_TRAJAN?speed=GAMESPEED_ONLINE&mode=duel&rankBand=elite',
    expect.objectContaining({ credentials: 'omit' }),
  )
})
test('the bootstrap remains available during an outage and the next request can recover', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json([]))
  vi.stubGlobal('fetch', fetch)
  const local = sample('archive')
  local.cohort.rankBand = null
  const game = { ...target, rankBand: null }
  expect(await loadBenchmarks(game, [local])).toEqual([local])
  await loadBenchmarks(game)
  expect(fetch).toHaveBeenCalledTimes(2)
})
test('a bundled mode baseline is available offline when a leader has too few games', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 })),
  )
  const data = await loadBenchmarks({ ...target, leader: 'LEADER_SAMPLE', mode: 'squad' })
  expect(data.some(b => b.cohort.leader === '*' && b.metric === 'production' && b.points.length > 0)).toBe(true)
  expect(data.every(b => b.points.every(p => p.n >= 10))).toBe(true)
})
test('a leader and mode read the same shipped rows as the whole data file holds', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 })),
  )
  for (const [leader, mode] of [
    ['LEADER_TRAJAN', 'duel'],
    ['LEADER_TRAJAN', null],
    ['LEADER_HAMMURABI', 'squad'],
    ['*', 'duo'],
    ['LEADER_SAMPLE', 'ffa'],
  ] as const) {
    const rows = await loadBenchmarks({ leader, mode, speed: target.speed, rankBand: null })
    const expected = shipped.series.filter(([entry]) => {
      const cohort = entry as ShippedCohort
      return (
        !cohort.army &&
        cohort.speed === target.speed &&
        (cohort.source === 'archive' || cohort.source === 'civgg') &&
        (cohort.leader === leader || cohort.leader === '*') &&
        (!cohort.mode || cohort.mode === mode || (cohort.mode === 'team' && (mode === 'duo' || mode === 'squad')))
      )
    })
    expect(expected.length).toBeGreaterThan(0)
    const packed = rows.map(({ cohort: { pooled, ...cohort }, ...row }) => [
      pooled ? { ...cohort, mode: 'team' } : cohort,
      row.metric,
      row.points.map(({ turn, n, p25, p50, p75 }) => [turn, n, p25, p50, p75]),
    ])
    expect(packed.map(row => JSON.stringify(row)).sort()).toEqual(expected.map(row => JSON.stringify(row)).sort())
  }
})
test('the public proxy allows only benchmark filters', async () => {
  const env = { BOT: { fetch: async () => Response.json([]) } } as unknown as Parameters<typeof worker.fetch>[1]
  const read = (query: string) =>
    worker.fetch(new Request(`https://activity.example/api/public/statistics/benchmarks/LEADER_TRAJAN?${query}`), env)
  expect((await read('mode=duel&rankBand=elite&speed=online')).status).toBe(200)
  expect((await read('playerId=1')).status).toBe(400)
})

test('a leader’s army comparison starts with the mode and never resumes after falling below ten games', () => {
  const groups = new Set<string>()
  const lengths = new Map<string, number>()
  for (const [entry, metric, values] of shipped.series) {
    const cohort = entry as ShippedCohort
    if (!cohort.army || cohort.leader === '*' || metric === 'tilesImproved') continue
    groups.add(`${cohort.mode}/${cohort.army}`)
    const key = JSON.stringify(cohort)
    const length = (values as number[][]).length
    expect(length).toBe(lengths.get(key) ?? length)
    lengths.set(key, length)
    const start = cohort.mode === 'duel' ? 60 : 45
    expect((values as number[][]).every(([turn, n], i) => turn === start + i && n! >= 10)).toBe(true)
  }
  expect(groups.size).toBe(6)
})

test('2v2 and larger team games compare with the same pooled games, and duels stay separate', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 })),
  )
  const read = async (mode: 'duel' | 'duo' | 'squad', army?: 'freesim' | 'war') =>
    (await loadBenchmarks({ leader: 'LEADER_PERICLES', mode, speed: target.speed, rankBand: null, army })).filter(
      row => row.cohort.source === 'civgg' && row.cohort.leader === 'LEADER_PERICLES' && row.cohort.mode,
    )
  for (const army of [undefined, 'freesim'] as const) {
    const [duo, squad] = [await read('duo', army), await read('squad', army)]
    expect(duo.length).toBeGreaterThan(0)
    expect(duo.every(row => row.cohort.pooled && row.cohort.mode === 'duo')).toBe(true)
    expect(duo.map(row => row.points)).toEqual(squad.map(row => row.points))
  }
  expect((await read('duel')).some(row => row.cohort.pooled)).toBe(false)
})
