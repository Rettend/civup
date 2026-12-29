import { describe, expect, test } from 'vitest'
import { createLobbyRequestLane } from '../src/client/pages/draft-setup/lobby-request-lane'

function deferred() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

describe('lobby request lane', () => {
  test('sends one request at a time, skips replaced seat moves, and tells a running one it was replaced', async () => {
    const lane = createLobbyRequestLane()
    const sent: string[] = []
    const first = deferred()
    const replaced: boolean[] = []
    const send = (label: string, wait?: Promise<void>) => async (task?: { superseded: () => boolean }) => {
      sent.push(label)
      await wait
      if (task) replaced.push(task.superseded())
      return label
    }

    const a = lane.replace('seat:player-1', send('seat 2', first.promise))
    const setting = lane.queue(send('setting'))
    const b = lane.replace('seat:player-1', send('seat 3'))
    const c = lane.replace('seat:player-1', send('seat 4'))
    // The first request leaves at once; the rest wait for it.
    expect(sent).toEqual(['seat 2'])

    first.resolve()
    expect(await Promise.all([a, setting, b, c])).toEqual(['seat 2', 'setting', undefined, 'seat 4'])
    expect(sent).toEqual(['seat 2', 'setting', 'seat 4'])
    expect(replaced).toEqual([true, false])
  })

  test('keeps going after a request fails', async () => {
    const lane = createLobbyRequestLane()
    const failed = lane.queue(async () => {
      throw new Error('offline')
    })
    const next = lane.queue(async () => 'saved')
    await expect(failed).rejects.toThrow('offline')
    expect(await next).toBe('saved')
  })
})
