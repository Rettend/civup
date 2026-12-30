import { createRoot, createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { createMatchFeed } from '../src/client/client/match-feed'

interface Request {
  url: string
  reply: (from: number, count: number, nextCursor: string | null) => Promise<void>
}

const rows = (list: string, from: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `${list}-${from + index}` }))

function server() {
  const requests: Request[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      const list = new URL(url, 'http://localhost').searchParams.get('list')!
      return new Promise<Response>(resolve => {
        requests.push({
          url,
          async reply(from, count, nextCursor) {
            resolve(Response.json({ items: rows(list, from, count), nextCursor }))
            await new Promise(done => setTimeout(done))
            flush()
          },
        })
      })
    }),
  )
  return requests
}

function feed(first: string) {
  const [path, setPath] = createSignal(first)
  let dispose!: () => void
  const value = createRoot(cleanup => {
    dispose = cleanup
    return createMatchFeed(path)
  })
  flush()
  return {
    value,
    dispose,
    ids: () => value.items().map(match => match.id),
    open(next: string) {
      setPath(next)
      flush()
    },
  }
}

test('returning to a list shows every row loaded before the refresh answers', async () => {
  const requests = server()
  const list = feed('/matches?list=kept')
  await requests[0]!.reply(0, 20, 'page-2')
  list.value.more()
  await requests[1]!.reply(20, 20, 'page-3')
  expect(list.ids()).toHaveLength(40)

  list.open('/matches?list=other')
  list.open('/matches?list=kept')
  expect(list.value.status()).toBe('ready')
  expect(list.ids()).toHaveLength(40)
  expect(list.value.hasMore()).toBe(true)
  list.dispose()
})

/** A list left after "Show more", then reopened while its refresh is still running. */
async function reopened(list: string) {
  const requests = server()
  const value = feed(`/matches?list=${list}`)
  await requests[0]!.reply(0, 20, 'page-2')
  value.value.more()
  await requests[1]!.reply(20, 20, 'page-3')
  value.open('/matches?list=next')
  await requests[2]!.reply(0, 3, null)
  value.open(`/matches?list=${list}`)
  const refresh = requests[3]!
  value.value.more()
  flush()
  await requests[4]!.reply(40, 20, 'page-4')
  return { requests, list: value, refresh }
}

test('a slow refresh never puts its rows under another list after "Show more"', async () => {
  const { list, refresh } = await reopened('slow')
  list.open('/matches?list=next')
  await refresh.reply(0, 20, 'page-2')
  expect(list.ids()).toEqual(['next-0', 'next-1', 'next-2'])
  list.dispose()
})

test('a refresh that answers after "Show more" keeps the new rows', async () => {
  const { requests, list, refresh } = await reopened('grown')
  await refresh.reply(0, 20, 'page-2')
  expect(list.ids()).toHaveLength(60)
  list.value.more()
  expect(requests.at(-1)!.url).toContain('cursor=page-4')
  list.dispose()
})

test('a match added at the top does not drop the row that moved off the first page', async () => {
  const requests = server()
  const list = feed('/matches?list=shifted')
  await requests[0]!.reply(0, 20, 'page-2')
  list.value.more()
  await requests[1]!.reply(20, 20, 'page-3')
  list.open('/matches?list=elsewhere')
  list.open('/matches?list=shifted')
  // One newer match, so the fresh page ends one row earlier.
  await requests[3]!.reply(-1, 20, 'page-2b')
  expect(list.ids()).toEqual(Array.from({ length: 41 }, (_, index) => `shifted-${index - 1}`))

  // Forty newer matches: the kept rows no longer follow on, so only the fresh page and its cursor stay.
  list.open('/matches?list=elsewhere')
  list.open('/matches?list=shifted')
  await requests[5]!.reply(-41, 20, 'page-2c')
  expect(list.ids()).toEqual(Array.from({ length: 20 }, (_, index) => `shifted-${index - 41}`))
  list.value.more()
  flush()
  expect(requests.at(-1)!.url).toContain('cursor=page-2c')
  list.dispose()
})
test('a mode change keeps the same player’s rows without continuing the old cursor', async () => {
  const requests = server()
  const list = feed('/matches?playerId=p1&list=modes&mode=1v1')
  await requests[0]!.reply(0, 3, 'next')
  list.open('/matches?playerId=p1&list=modes&mode=2v2')
  expect(list.value.status()).toBe('ready')
  expect(list.ids()).toHaveLength(3)
  expect(list.value.hasMore()).toBe(false)
  await requests[1]!.reply(4, 1, null)
  expect(list.ids()).toEqual(['modes-4'])
  list.open('/matches?playerId=p2&list=modes&mode=2v2')
  expect(list.ids()).toEqual([])
  expect(list.value.status()).toBe('loading')
  list.dispose()
})
