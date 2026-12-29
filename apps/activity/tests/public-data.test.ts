import { createRoot, createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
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