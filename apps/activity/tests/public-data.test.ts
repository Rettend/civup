import type { PublicRead } from '../src/client/client/public-data'
import { createRoot, createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { refreshAccount } from '../src/client/client/account'
import { createPublicRead } from '../src/client/client/public-data'

test('a refresh keeps the page that is shown while a new page shows loading', async () => {
  let answer = (_data: unknown) => {}
  let fail = () => {}
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((resolve, reject) => {
          answer = data => resolve(Response.json(data))
          fail = () => reject(new TypeError('offline'))
        }),
    ),
  )
  const reply = async (data: unknown) => {
    answer(data)
    await new Promise(done => setTimeout(done))
    flush()
  }
  const [path, setPath] = createSignal('/matches/first')
  const [revision, setRevision] = createSignal(0)
  let state!: ReturnType<typeof createPublicRead>
  const dispose = createRoot(cleanup => {
    state = createPublicRead(path, undefined, revision)
    return cleanup
  })
  flush()
  await reply({ version: 1 })

  setRevision(1)
  flush()
  expect(state()).toEqual({ status: 'ready', data: { version: 1 } })
  await reply({ version: 2 })
  expect(state()).toEqual({ status: 'ready', data: { version: 2 } })

  vi.spyOn(console, 'error').mockImplementation(() => {})
  setRevision(3)
  flush()
  fail()
  await new Promise(done => setTimeout(done))
  flush()
  expect(state()).toEqual({ status: 'ready', data: { version: 2 } })

  setPath('/matches/second')
  flush()
  expect(state()).toEqual({ status: 'loading' })
  setRevision(2)
  flush()
  expect(state()).toEqual({ status: 'loading' })
  dispose()
})
test('filters keep the current leader until ready and restore a cached version immediately', async () => {
  const [path, setPath] = createSignal('/leaders/first?version=live')
  let answer!: (result: PublicRead<string>) => void
  let state!: ReturnType<typeof createPublicRead<string>>
  const dispose = createRoot(cleanup => {
    state = createPublicRead<string>(
      path,
      undefined,
      undefined,
      () =>
        new Promise(resolve => {
          answer = resolve
        }),
    )
    return cleanup
  })
  const reply = async (result: PublicRead<string>) => {
    answer(result)
    await Promise.resolve()
    flush()
  }
  flush()
  await reply({ status: 'ready', data: 'live' })
  setPath('/leaders/first?version=beta')
  flush()
  expect(state()).toEqual({ status: 'ready', data: 'live' })
  expect(state.shownPath()).toBe('/leaders/first?version=live')
  await reply({ status: 'ready', data: 'beta' })
  expect(state()).toEqual({ status: 'ready', data: 'beta' })
  setPath('/leaders/first?version=live')
  flush()
  expect(state()).toEqual({ status: 'ready', data: 'live' })
  await reply({ status: 'error' })
  expect(state()).toEqual({ status: 'ready', data: 'live' })
  setPath('/leaders/second?version=live')
  flush()
  expect(state()).toEqual({ status: 'loading' })
  dispose()
})

test('reopening an unchanged page keeps its object, and asking for a refresh replaces it', async () => {
  let version = 1
  vi.stubGlobal('fetch', async () => Response.json({ version }))
  const [revision, setRevision] = createSignal(0)
  const open = () => {
    let state!: ReturnType<typeof createPublicRead<{ version: number }>>
    const dispose = createRoot(cleanup => {
      state = createPublicRead<{ version: number }>(() => '/matches/unchanged', undefined, revision)
      return cleanup
    })
    flush()
    const data = () => {
      const read = state()
      return read.status === 'ready' ? read.data : null
    }
    return { data, dispose }
  }
  const settle = async () => {
    flush()
    await new Promise(done => setTimeout(done))
    flush()
  }
  const first = open()
  await settle()
  const shown = first.data()
  expect(shown).toEqual({ version: 1 })
  first.dispose()

  const again = open()
  expect(again.data()).toBe(shown)
  await settle()
  expect(again.data()).toBe(shown)
  setRevision(1)
  await settle()
  expect(again.data()).toEqual({ version: 1 })
  expect(again.data()).not.toBe(shown)
  again.dispose()

  version = 2
  const changed = open()
  await settle()
  expect(changed.data()).toEqual({ version: 2 })
  changed.dispose()
})

test('switching accounts and signing out discard the cached pages', async () => {
  let user: string | null = 'first'
  vi.stubGlobal('fetch', async () => Response.json({ user: user && { accountId: user, playerId: user } }))
  await refreshAccount()
  flush()
  let answer!: (result: PublicRead<string>) => void
  let state!: ReturnType<typeof createPublicRead<string>>
  const dispose = createRoot(cleanup => {
    state = createPublicRead<string>(
      () => '/matches/account',
      undefined,
      undefined,
      () =>
        new Promise(resolve => {
          answer = resolve
        }),
    )
    return cleanup
  })
  flush()
  for (const id of ['second', null, 'first']) {
    answer({ status: 'ready', data: user ?? 'anonymous' })
    await Promise.resolve()
    flush()
    expect(state().status).toBe('ready')
    user = id
    await refreshAccount()
    flush()
    expect(state()).toEqual({ status: 'loading' })
  }
  dispose()
})
