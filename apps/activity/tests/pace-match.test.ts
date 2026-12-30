import type { MatchController } from '../src/client/client/match-controller'
import type { LivePace } from '../src/client/client/pace/types'
import { createRoot, createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { sharePaceMatchWithOverlay } from '../src/client/client/pace/pace-match'

const app = vi.hoisted(() => ({
  emit: (_pace: unknown) => {},
  calls: [] as unknown[],
  setAccount: (_account: { playerId: string } | null) => {},
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: unknown) => {
    if (command === 'companion_set_pace_match') app.calls.push(args)
    return null
  },
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (_event: string, handler: (event: { payload: unknown }) => void) => {
    app.emit = payload => handler({ payload })
    return () => {}
  },
}))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('../src/client/client/account', async () => {
  const { createSignal } = await import('solid-js')
  const [account, setAccount] = createSignal<{ playerId: string } | null>({ playerId: 'me' })
  app.setAccount = setAccount
  return { account }
})
const session = { sessionId: 'session-1', phase: 'active', mode: '1v1', version: 1 }
const roster = [{ playerId: 'me' }, { playerId: 'them' }]
vi.mock('../src/client/lib/activity-request', () => ({ activityApiGet: async () => ({ session, roster }) }))
vi.mock('../src/client/client/scouting', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/client/client/scouting')>()),
  readScoutingCached: async () => ({
    status: 'ready',
    data: { items: [{ player: { playerId: 'me' }, rank: { tier: 'tier1' } }] },
  }),
}))

const pace = (leader: string, sessionId: string | null, turn = 1): LivePace => ({
  status: 'ready',
  leader,
  civilization: null,
  speed: 'GAMESPEED_ONLINE',
  sessionId,
  updatedAt: turn,
  rows: [{ turn, metrics: {} }],
})

async function settle() {
  flush()
  await new Promise(done => setTimeout(done, 20))
  flush()
}

const shared = (leader: string, leaderName: string) => ({
  paceMatch: { sessionId: 'session-1', leader, mode: 'duel', rankBand: 'elite', leaderName },
})

test('the linked match is shared with its mode, rank and leader, and cleared when it is over for the player', async () => {
  const [selected, setSelected] = createSignal<unknown>(null)
  const dispose = createRoot(cleanup => {
    sharePaceMatchWithOverlay({ selected } as unknown as MatchController)
    return cleanup
  })
  await settle()
  // A reloaded window knows nothing yet and must not clear what the native app holds.
  expect(app.calls).toEqual([])

  app.emit(pace('LEADER_TRAJAN', 'session-1'))
  await vi.waitFor(() => expect(app.calls.at(-1)).toEqual(shared('LEADER_TRAJAN', 'Trajan')), { timeout: 30_000 })
  const sent = app.calls.length
  app.emit(pace('LEADER_TRAJAN', 'session-1', 2))
  await settle()
  expect(app.calls).toHaveLength(sent)

  app.emit(pace('LEADER_SALADIN', 'session-1', 3))
  await settle()
  expect(app.calls.at(-1)).toMatchObject({ paceMatch: { leader: 'LEADER_SALADIN' } })

  setSelected({ session, roster: [{ playerId: 'them' }] })
  await settle()
  expect(app.calls.at(-1)).toEqual({ paceMatch: null })

  setSelected({ session, roster })
  await settle()
  expect(app.calls.at(-1)).toMatchObject({ paceMatch: { sessionId: 'session-1' } })

  setSelected({ session: { ...session, phase: 'reported' }, roster })
  await settle()
  expect(app.calls.at(-1)).toEqual({ paceMatch: null })

  setSelected(null)
  await settle()
  app.setAccount(null)
  await settle()
  expect(app.calls.at(-1)).toEqual({ paceMatch: null })

  app.setAccount({ playerId: 'me' })
  await settle()
  expect(app.calls.at(-1)).toMatchObject({ paceMatch: { sessionId: 'session-1' } })

  app.emit(pace('LEADER_SALADIN', null, 4))
  await settle()
  expect(app.calls.at(-1)).toEqual({ paceMatch: null })
  dispose()
})
