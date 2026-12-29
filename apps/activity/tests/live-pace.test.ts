import type { LivePace } from '../src/client/client/pace/types'
import { createRoot, createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import {
  useSharePaceMatch,
  usePaceBenchmarks,
  useSharedPaceMatch,
  watchLivePace,
} from '../src/client/client/pace/live-pace'

const native = vi.hoisted(() => ({
  emit: (_pace: unknown) => {},
  load: vi.fn(async () => [{ metric: 'science', cohort: { source: 'civup' } }]),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (_event: string, handler: (event: { payload: unknown }) => void) => {
    native.emit = payload => handler({ payload })
    return () => {}
  },
}))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('../src/client/client/benchmarks', () => ({ loadBenchmarks: native.load }))

const turn = (number: number): LivePace => ({
  status: 'ready',
  leader: 'LEADER_TRAJAN',
  civilization: null,
  speed: 'GAMESPEED_ONLINE',
  sessionId: null,
  updatedAt: number,
  rows: [{ turn: number, metrics: {} }],
})

async function settle() {
  flush()
  await new Promise(done => setTimeout(done))
  flush()
}

test('a new turn keeps the comparisons and the shared match as they are', async () => {
  const write = vi.spyOn(Storage.prototype, 'setItem')
  const [mode, setMode] = createSignal<'duel' | 'squad'>('duel')
  let values!: ReturnType<typeof usePaceBenchmarks>
  const dispose = createRoot(cleanup => {
    values = usePaceBenchmarks(mode, () => 'elite')
    useSharePaceMatch(
      mode,
      () => 'elite',
      () => 'session-a',
    )
    return cleanup
  })
  watchLivePace()
  native.emit({ ...turn(1), gameId: 'first' })
  await settle()
  expect(values().rows).toHaveLength(1)
  expect(write).toHaveBeenCalledTimes(1)

  native.emit({ ...turn(2), gameId: 'first' })
  flush()
  expect(values().rows).toHaveLength(1)
  await settle()
  expect(native.load).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenCalledTimes(1)

  setMode('squad')
  await settle()
  expect(native.load).toHaveBeenCalledTimes(3)
  expect(write).toHaveBeenCalledTimes(2)
  dispose()
})

test('another mode replaces the comparison only once it has loaded, so the card never empties', async () => {
  const [mode, setMode] = createSignal<'duel' | 'squad' | null>(null)
  let comparison!: ReturnType<typeof usePaceBenchmarks>
  const dispose = createRoot(cleanup => {
    comparison = usePaceBenchmarks(mode, () => null)
    return cleanup
  })
  watchLivePace()
  native.emit(turn(3))
  await settle()
  expect(comparison()).toMatchObject({ mode: null, rows: [{ metric: 'science' }] })

  let finish!: (rows: { metric: string; cohort: { source: string } }[]) => void
  native.load.mockImplementationOnce(() => new Promise(done => (finish = done)))
  setMode('duel')
  await settle()
  expect(comparison()).toMatchObject({ mode: null, rows: [{ metric: 'science' }] })
  finish([{ metric: 'culture', cohort: { source: 'civup' } }])
  await settle()
  expect(comparison()).toMatchObject({ mode: 'duel', rows: [{ metric: 'culture' }] })

  // Another leader's numbers would be wrong, so those do go away.
  native.load.mockImplementationOnce(() => new Promise(() => {}))
  native.emit({ ...turn(4), leader: 'LEADER_SALADIN' })
  await settle()
  expect(comparison().rows).toEqual([])
  dispose()
})

test('a failed read is tried again on the next turn without blanking, and never replaces the server rows', async () => {
  const shipped = [{ metric: 'science', cohort: { source: 'archive' } }]
  const served = [{ metric: 'science', cohort: { source: 'civup' } }, ...shipped]
  let comparison!: ReturnType<typeof usePaceBenchmarks>
  const dispose = createRoot(cleanup => {
    comparison = usePaceBenchmarks(
      () => 'duel',
      () => 'elite',
    )
    return cleanup
  })
  watchLivePace()
  await settle()

  // A failed read gives the shipped rows alone.
  native.load.mockResolvedValueOnce(shipped)
  native.emit(turn(10))
  await settle()
  expect(comparison().rows).toEqual(shipped)

  let finish!: (rows: typeof served) => void
  native.load.mockImplementationOnce(() => new Promise(done => (finish = done)))
  native.emit(turn(11))
  await settle()
  expect(comparison().rows).toEqual(shipped)
  finish(served)
  await settle()
  expect(comparison().rows).toEqual(served)

  native.load.mockResolvedValueOnce(shipped)
  native.emit(turn(12))
  await settle()
  expect(comparison().rows).toEqual(served)
  dispose()
})

test('the overlay fills missing fields only from the same game and keeps the native rank', async () => {
  watchLivePace()
  const pace = { ...turn(51), gameId: 'game-a', match: { mode: 'duel', rankBand: null, leaderName: null } }
  native.emit(pace)
  const stopSharing = createRoot(cleanup => {
    useSharePaceMatch(
      () => 'duel',
      () => 'elite',
      () => 'session-a',
    )
    return cleanup
  })
  await settle()
  let match!: ReturnType<typeof useSharedPaceMatch>
  const dispose = createRoot(cleanup => {
    match = useSharedPaceMatch()
    return cleanup
  })
  await settle()
  expect(match()).toMatchObject({ mode: 'duel', rankBand: 'elite' })
  native.emit({ ...pace, sessionId: 'session-a', match: { ...pace.match, mode: null, rankBand: 'legion' } })
  await settle()
  expect(match()).toMatchObject({ mode: 'duel', rankBand: 'legion' })
  native.emit({ ...pace, gameId: 'game-b' })
  await settle()
  window.dispatchEvent(new StorageEvent('storage'))
  await settle()
  expect(match()).toMatchObject({ mode: 'duel', rankBand: null })
  stopSharing()
  native.emit({ ...pace, sessionId: 'session-b' })
  await settle()
  expect(match()?.rankBand).toBeNull()
  dispose()
})

test('switching back to All keeps War rows and their cohort until the public read finishes', async () => {
  watchLivePace()
  native.emit({ ...turn(60), gameId: 'pin-game' })
  let comparison!: ReturnType<typeof usePaceBenchmarks>
  const dispose = createRoot(cleanup => {
    comparison = usePaceBenchmarks(
      () => 'duel',
      () => null,
    )
    return cleanup
  })
  await settle()
  const war = [{ metric: 'science', cohort: { source: 'civgg', army: 'war' } }]
  native.load.mockResolvedValueOnce(war)
  comparison().group!.onChange('war')
  await settle()
  expect(comparison()).toMatchObject({ group: { value: 'war' }, rows: war })
  const pending = Promise.withResolvers<typeof war>()
  native.load.mockReturnValueOnce(pending.promise)
  comparison().group!.onChange('war')
  await settle()
  expect(comparison()).toMatchObject({ group: { value: 'war' }, rows: war })
  pending.resolve([])
  await settle()
  expect(comparison()).toMatchObject({ group: { value: 'all' }, rows: [] })
  dispose()
})
