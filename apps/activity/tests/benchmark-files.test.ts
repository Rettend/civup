import { afterEach, expect, test, vi } from 'vite-plus/test'
import { benchmarkReferences, loadBenchmarks } from '../src/client/client/benchmarks.ts'

// As in a tab left open across a website update: the old file names are gone.
vi.mock('virtual:civup/benchmarks', () => {
  const gone = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'))
  return { benchmarkFiles: new Proxy({}, { get: () => gone }), referenceFile: gone }
})

afterEach(() => {
  vi.unstubAllGlobals()
})

test('the server rows still show when the shipped files fail to load', async () => {
  const cohort = { leader: 'LEADER_TRAJAN', speed: 'GAMESPEED_ONLINE', mode: 'duel', rankBand: null, source: 'civup' }
  const row = { cohort, metric: 'cities', points: [{ turn: 1, n: 12, p25: 1, p50: 1, p75: 1 }] }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json([row])),
  )
  expect(
    await loadBenchmarks({ leader: 'LEADER_TRAJAN', speed: 'GAMESPEED_ONLINE', mode: 'duel', rankBand: null }),
  ).toEqual([row])
  expect(await benchmarkReferences()).toEqual([])
})
