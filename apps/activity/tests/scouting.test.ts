import type { PublicLeaderboardMode, PublicPlayerSummary } from '@civup/session/public-statistics'
import { waitFor } from '@solidjs/testing-library'
import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vite-plus/test'
import { createScouting, scoutingView } from '../src/client/client/scouting'

const season = { selection: 'current', id: 's4', number: 4, label: 'Season 4' }

function card(playerId: string, games = 6): PublicPlayerSummary {
  return {
    player: { playerId, displayName: playerId, avatarUrl: null },
    rank: null,
    record: { games, wins: Math.floor(games / 2) },
    recent: [],
    leaders: [],
    tags: [],
  }
}

/** Answers every batch with a card for each requested player, except those in `unknown`. */
function serve(unknown: string[] = []) {
  const reads = vi.fn(async (input: RequestInfo | URL) => {
    const ids = new URL(String(input), 'http://localhost').searchParams.get('ids')!.split(',')
    return Response.json({ season, items: ids.filter(id => !unknown.includes(id)).map(id => card(id)) })
  })
  vi.stubGlobal('fetch', reads)
  return reads
}

const requested = (reads: ReturnType<typeof serve>, call: number) =>
  new URL(String(reads.mock.calls[call]![0]), 'http://localhost').searchParams

let dispose: (() => void) | undefined
afterEach(() => dispose?.())

function mount(ids: string[], ladder: PublicLeaderboardMode | null = 'duo') {
  const [roster, setRoster] = createSignal({ ids, ladder })
  const scouting = createRoot(stop => {
    dispose = stop
    return createScouting(roster, { cache: new Map() })
  })
  flush()
  return { scouting, setRoster }
}

test('reads once per roster and again only when the players or the ladder change', async () => {
  const reads = serve()
  const { scouting, setRoster } = mount(['p-a', 'p-b', 'p-c', 'p-d'])
  await waitFor(() => expect(scouting.status()).toBe('ready'))
  expect(reads).toHaveBeenCalledTimes(1)
  expect(requested(reads, 0).get('mode')).toBe('duo')
  expect(requested(reads, 0).get('season')).toBe('current')

  // Seats moving around is not a new roster.
  setRoster({ ids: ['p-d', 'p-c', 'p-b', 'p-a'], ladder: 'duo' })
  flush()
  expect(reads).toHaveBeenCalledTimes(1)

  setRoster({ ids: ['p-d', 'p-c', 'p-b', 'p-a', 'p-e'], ladder: 'duo' })
  flush()
  await waitFor(() => expect(scouting.card('p-e')).not.toBeNull())
  expect(reads).toHaveBeenCalledTimes(2)

  setRoster({ ids: ['p-d', 'p-c', 'p-b', 'p-a', 'p-e'], ladder: 'red-death' })
  flush()
  await waitFor(() => expect(reads).toHaveBeenCalledTimes(3))
  expect(requested(reads, 2).get('mode')).toBe('red-death')
})

test('a new ladder starts without the old cards, and a late answer for the old one is dropped', async () => {
  const answers: Record<string, () => void> = {}
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    const query = new URL(String(input), 'http://localhost').searchParams
    const ladder = query.get('mode')!
    const ids = query.get('ids')!.split(',')
    // The squad answer leaves p-a out.
    const items = ids.filter(id => ladder !== 'squad' || id !== 'p-a').map(id => card(id, ladder === 'duo' ? 6 : 8))
    return new Promise(resolve => (answers[ladder] = () => resolve(Response.json({ season, items }))))
  })
  const { scouting, setRoster } = mount(['p-a', 'p-b'])
  answers.duo!()
  await waitFor(() => expect(scouting.card('p-a')?.record.games).toBe(6))

  setRoster({ ids: ['p-a', 'p-b'], ladder: 'ffa' })
  flush()
  expect(scoutingView(scouting, 'p-a').kind).toBe('loading')
  setRoster({ ids: ['p-a', 'p-b'], ladder: 'squad' })
  flush()
  answers.ffa!()
  await new Promise(resolve => setTimeout(resolve))
  flush()
  expect(scoutingView(scouting, 'p-a').kind).toBe('loading')
  answers.squad!()
  await waitFor(() => expect(scoutingView(scouting, 'p-a').kind).toBe('empty'))
  expect(scouting.card('p-b')?.record.games).toBe(8)
})

test('a player missing from a newer answer loses their old card', async () => {
  serve()
  const { scouting, setRoster } = mount(['p-a'])
  await waitFor(() => expect(scouting.card('p-a')).not.toBeNull())
  serve(['p-a'])
  setRoster({ ids: ['p-a', 'p-b'], ladder: 'duo' })
  flush()
  expect(scouting.card('p-a')).not.toBeNull()
  await waitFor(() => expect(scouting.card('p-b')).not.toBeNull())
  expect(scoutingView(scouting, 'p-a').kind).toBe('empty')
})

test('a roster of 12 is read in a batch of 10 and a batch of 2', async () => {
  const reads = serve()
  const ids = Array.from({ length: 12 }, (_, index) => `p-${index + 1}`)
  const { scouting } = mount(ids, 'ffa')
  await waitFor(() => expect(scouting.status()).toBe('ready'))
  expect(reads).toHaveBeenCalledTimes(2)
  expect(requested(reads, 0).get('ids')!.split(',')).toHaveLength(10)
  expect(requested(reads, 1).get('ids')!.split(',')).toHaveLength(2)
  for (const id of ids) expect(scouting.card(id)?.player.playerId).toBe(id)
})

test('disabling scouting at draft start clears previously loaded lobby scouting', async () => {
  const reads = serve()
  const { scouting, setRoster } = mount(['p-a'])
  await waitFor(() => expect(scoutingView(scouting, 'p-a').kind).toBe('card'))
  setRoster({ ids: ['p-a'], ladder: null })
  flush()
  expect(scoutingView(scouting, 'p-a').kind).toBe('none')
  expect(scouting.season()).toBeNull()
  expect(reads).toHaveBeenCalledTimes(1)
})

test('players without games this season get the empty state, and modes without a ladder read nothing', async () => {
  const reads = serve(['p-new'])
  const { scouting } = mount(['p-a', 'p-new'])
  expect(scoutingView(scouting, 'p-new').kind).toBe('loading')
  await waitFor(() => expect(scouting.status()).toBe('ready'))
  expect(scoutingView(scouting, 'p-a').kind).toBe('card')
  expect(scoutingView(scouting, 'p-new').kind).toBe('empty')

  dispose?.()
  const unranked = mount(['p-a'], null)
  expect(scoutingView(unranked.scouting, 'p-a').kind).toBe('none')
  expect(reads).toHaveBeenCalledTimes(1)
})

test('players in a batch that failed show nothing rather than no games', async () => {
  let call = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (call++ === 1) return Response.json({ error: 'Unavailable' }, { status: 503 })
      const ids = new URL(String(input), 'http://localhost').searchParams.get('ids')!.split(',')
      return Response.json({ season, items: ids.filter(id => id !== 'p-1').map(id => card(id)) })
    }),
  )
  const ids = Array.from({ length: 12 }, (_, index) => `p-${index + 1}`)
  const { scouting } = mount(ids, 'ffa')
  await waitFor(() => expect(scouting.status()).toBe('ready'))
  // The roster is read in sorted order, so the second batch is p-8 and p-9.
  expect(scoutingView(scouting, 'p-2').kind).toBe('card')
  expect(scoutingView(scouting, 'p-1').kind).toBe('empty')
  expect(scoutingView(scouting, 'p-8').kind).toBe('none')
  expect(scoutingView(scouting, 'p-9').kind).toBe('none')
})
