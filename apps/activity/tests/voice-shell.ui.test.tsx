import type { MatchController, SelectedMatch } from '../src/client/client/match-controller'
import type { VoiceRuntime } from '../src/client/client/voice-runtime'
import type { DiscordSnapshot } from '../src/client/platform/native-voice'
import type { SelectedSessionStateChange } from '../src/client/stores/connection-store'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import ClientShell from '../src/client/client/ClientShell'
import { t } from '../src/client/client/i18n'
import { A } from '../src/client/client/Link'
import { useMatches } from '../src/client/client/MatchProvider'
import { chooseLanguage } from '../src/client/client/preferences'
import { useVoice } from '../src/client/client/VoiceProvider'
import { VoiceSettings } from '../src/client/client/VoiceSettings'
import { createLobbySnapshot } from './ui-fixtures'
import { deferred, discordSnapshot, voiceViewForPath } from './voice-fixtures'

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  desktop: true,
  signedIn: true,
  voice: null as VoiceRuntime | null,
  matches: null as MatchController | null,
  listen: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  stop: vi.fn(() => {}),
  listeners: new Map<string, (event: { payload: DiscordSnapshot }) => void>(),
  user: {
    accountId: 'account-one',
    playerId: 'player-one',
    discordId: 'discord-one',
    displayName: 'CivUp Host',
    avatarUrl: null,
    steamId: null,
    isModerator: false,
  },
}))
vi.mock('@tauri-apps/api/core', async original => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  invoke: bridge.invoke,
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: bridge.listen }))
vi.mock('../src/client/client/account', () => ({ account: () => (bridge.signedIn ? bridge.user : null) }))
vi.mock('../src/client/client/AccountRouteRuntime', () => ({ AccountRouteRuntime: () => null }))
vi.mock('../src/client/client/SocialPanel', () => ({
  SocialRuntime: () => null,
  FriendsPanel: () => null,
  InboxPanel: () => null,
}))
vi.mock('../src/client/client/notification-runtime', () => ({
  NotificationRuntime: () => null,
  setNotificationGameFocus: vi.fn(),
  localDelivery: { enableSound: vi.fn(async () => {}), adapter: { deliver: vi.fn(async () => {}) } },
}))
vi.mock('../src/client/platform/desktop-platform', () => ({
  isDesktop: () => bridge.desktop,
  isEmbedded: () => false,
  desktopPlatform: {
    locale: async () => 'en',
    currentLinks: async () => [],
    setLocale: vi.fn(async () => {}),
    minimize: vi.fn(),
    maximize: vi.fn(),
    close: vi.fn(),
  },
}))
vi.mock('../src/client/stores', async original => ({
  ...(await original<typeof import('../src/client/stores')>()),
  connectToSession: bridge.connect,
  disconnect: bridge.disconnect,
  resetDraft: vi.fn(),
  setAuthenticatedUser: vi.fn(),
}))
vi.mock('../src/client/lib/activity-request', () => ({
  activityApiGet: bridge.get,
  activityApiPost: bridge.post,
}))

function selectedMatch(id = 'match-one', spectator = false): SelectedMatch {
  return {
    session: {
      sessionId: id,
      matchId: null,
      phase: 'open',
      mode: '1v1',
      hostId: spectator ? 'other' : 'player-one',
      version: 1,
      participantCount: 2,
      targetSize: 2,
      closed: false,
      createdAt: 1,
      updatedAt: 1,
    },
    roster: [
      ...(spectator ? [] : [{ playerId: 'player-one', displayName: 'CivUp Host', avatarUrl: null, slotIndex: 0 }]),
      { playerId: 'other', displayName: 'Jun', avatarUrl: null, slotIndex: 1 },
    ],
    lobby: createLobbySnapshot({ id, hostId: spectator ? 'other' : 'player-one' }),
    socketPath: `/parties/session/${id}`,
    sessionAccessToken: null,
  }
}

function SelectionControls() {
  const matches = useMatches()
  bridge.matches = matches
  bridge.voice = useVoice()
  return (
    <button
      onClick={() => {
        void matches.open('match-two')
      }}
    >
      Open other match
    </button>
  )
}

let status: DiscordSnapshot
beforeEach(() => {
  chooseLanguage('en')
  bridge.desktop = true
  bridge.signedIn = true
  bridge.voice = null
  bridge.matches = null
  bridge.post.mockReset()
  bridge.get.mockReset().mockImplementation(async (path: string) => {
    const view = voiceViewForPath(path)
    if (view) return { ...view, venue: { kind: 'native' }, canManage: false }
    if (path.startsWith('/api/lobby/user/')) return { id: 'match-one' }
    if (path === '/api/sessions/match-one' || path === '/api/sessions/match-two')
      return selectedMatch(path.split('/').at(-1))
    throw new Error(`Unexpected test request: ${path}`)
  })
  bridge.invoke.mockReset()
  bridge.connect.mockClear()
  bridge.disconnect.mockClear()
  bridge.stop.mockClear()
  bridge.listeners.clear()
  bridge.listen.mockImplementation(async (name, callback) => {
    bridge.listeners.set(name, callback)
    return () => {
      bridge.stop()
      bridge.listeners.delete(name)
    }
  })
  status = discordSnapshot({
    callStatus: 'connected',
    roomKey: 'all',
    rooms: [
      {
        key: 'all',
        members: [
          {
            playerId: 'player-one',
            displayName: 'Discord Host',
            avatarUrl: null,
            role: 'player',
            memberId: 'me-opaque',
            selfMuted: false,
            selfDeafened: false,
            speaking: false,
            locallyMuted: false,
            volume: 100,
          },
          {
            playerId: 'viewer',
            displayName: 'Rye',
            avatarUrl: null,
            role: 'spectator',
            memberId: 'viewer-opaque',
            selfMuted: null,
            selfDeafened: null,
            speaking: null,
            locallyMuted: false,
            volume: 100,
          },
        ],
      },
    ],
  })
  bridge.invoke.mockImplementation(async (command, request) => {
    if (command === 'companion_state')
      return {
        associationIntent: null,
        game: { version: 1, enabled: false, connected: false, gameForeground: null },
      }
    if (command === 'companion_visible_session') return null
    if (command === 'discord_snapshot') return status
    if (command === 'discord_action' && request.action.type === 'disconnect') {
      status = discordSnapshot({
        revision: 2,
        ownerId: 'owner-disconnected',
        voiceIntentTicket: 'intent-disconnected',
        status: 'disabled',
        sessionId: null,
      })
      bridge.listeners.get('discord-state')?.({ payload: status })
      return { revision: 2, voiceIntentTicket: status.voiceIntentTicket }
    }
    throw new Error(`Unexpected test IPC: ${command}`)
  })
  window.history.replaceState(null, '', '/one')
})

function mount() {
  const Router = createRouter({
    routes: [
      {
        path: '/',
        component: ClientShell,
        children: [
          {
            path: '/one',
            component: () => (
              <>
                <A href="/two">Other page</A>
                <VoiceSettings />
                <SelectionControls />
              </>
            ),
          },
          { path: '/two', component: () => <h1>Other page</h1> },
        ],
      },
    ],
  })
  return render(() => <Router />)
}

function publish(change: Partial<DiscordSnapshot>) {
  status = { ...status, ...change, revision: status.revision + 1 }
  bridge.listeners.get('discord-state')?.({ payload: status })
  return { revision: status.revision, voiceIntentTicket: status.voiceIntentTicket }
}

function actions() {
  return bridge.invoke.mock.calls.filter(([command]) => command === 'discord_action').map(([, request]) => request)
}

test('one deliberate dock Join authorizes, observes selection, and joins with each exact issued ticket', async () => {
  status = discordSnapshot({ status: 'disabled', accountId: null, playerId: null, sessionId: null })
  const invoke = bridge.invoke.getMockImplementation()!
  bridge.invoke.mockImplementation(async (command, request) => {
    if (command !== 'discord_action') return invoke(command, request)
    if (request.action.type === 'enable') return publish({ voiceIntentTicket: 'ticket-enabled' })
    if (request.action.type === 'selectSession') return publish({ voiceIntentTicket: 'ticket-selected' })
    if (request.action.type === 'join')
      return publish({ voiceIntentTicket: 'ticket-joined', callStatus: 'connected', roomKey: 'all' })
    throw new Error('Unexpected test action')
  })
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  const join = await dock.findByRole('button', { name: t('voice_join') })
  expect(join).toHaveProperty('disabled', false)
  expect(screen.queryByRole('button', { name: 'Connect Discord' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Mute microphone' })).toBeNull()
  expect(actions()).toHaveLength(0)
  fireEvent.click(join)
  await waitFor(() => expect(bridge.voice?.connecting()).toBe(true))
  await waitFor(() => expect(bridge.voice?.pending()).toBe(false))
  expect(bridge.voice?.connecting()).toBe(true)
  expect(dock.getByRole('button', { name: 'Leave voice' })).toHaveProperty('disabled', false)
  expect(actions().map(request => request.action.type)).toEqual(['enable'])
  publish({ status: 'authorizing', accountId: 'account-one', playerId: 'player-one' })
  flush()
  publish({ status: 'ready' })
  await waitFor(() => expect(actions().map(request => request.action.type)).toEqual(['enable', 'selectSession']))
  expect(actions()[1].voiceIntentTicket).toBe('ticket-enabled')
  expect(actions().some(request => request.action.type === 'join')).toBe(false)
  publish({ sessionId: 'match-one' })
  await waitFor(() => expect(bridge.voice?.owned()?.callStatus).toBe('connected'))
  expect(actions().map(request => request.action.type)).toEqual(['enable', 'selectSession', 'join'])
  expect(actions()[2].voiceIntentTicket).toBe('ticket-selected')
  expect(screen.getAllByRole('button', { name: 'Disconnect Discord' })).toHaveLength(1)
  fireEvent.click(screen.getByRole('link', { name: 'Other page' }))
  await screen.findByRole('heading', { name: 'Other page' })
  expect(dock.getByRole('button', { name: 'Open voice rooms' })).toBeTruthy()
  expect(actions()).toHaveLength(3)
})

test('configuration failure remains visible beside Join after ingress completes and can be retried', async () => {
  status = discordSnapshot({ status: 'disabled', sessionId: null })
  const invoke = bridge.invoke.getMockImplementation()!
  bridge.invoke.mockImplementation(async (command, request) => {
    if (command !== 'discord_action') return invoke(command, request)
    expect(request.action.type).toBe('enable')
    return publish({ voiceIntentTicket: `attempt-${actions().length}` })
  })
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  fireEvent.click(await dock.findByRole('button', { name: t('voice_join') }))
  await waitFor(() => expect(bridge.voice?.pending()).toBe(false))
  expect(bridge.voice?.connecting()).toBe(true)
  publish({ errorCode: 'voice_unavailable' })
  expect(await unavailableReason()).toBe('In-app voice is unavailable right now.')
  expect(dock.queryByRole('alert')).toBeNull()
  expect(dock.getByRole('button', { name: t('voice_join') })).toHaveProperty('disabled', false)
  expect(actions()).toHaveLength(1)
  fireEvent.click(dock.getByRole('button', { name: t('voice_join') }))
  await waitFor(() => expect(actions()).toHaveLength(2))
  publish({ errorCode: null })
  publish({ errorCode: 'voice_unavailable' })
  await waitFor(() => expect(dock.getByRole('button', { name: t('voice_join') })).toHaveProperty('disabled', false))
  expect(await unavailableReason()).toBe('In-app voice is unavailable right now.')
  expect(actions().map(request => request.action.type)).toEqual(['enable', 'enable'])
})

test.each(['authorizing', 'selecting'] as const)(
  'Leave during %s cancels a pending Join instead of joining later',
  async stage => {
    status = discordSnapshot({ status: stage === 'authorizing' ? 'disabled' : 'ready', sessionId: null })
    const invoke = bridge.invoke.getMockImplementation()!
    bridge.invoke.mockImplementation(async (command, request) => {
      if (command !== 'discord_action') return invoke(command, request)
      if (request.action.type === 'enable')
        return publish({ voiceIntentTicket: 'ticket-enabled', status: 'authorizing' })
      if (request.action.type === 'selectSession') return publish({ voiceIntentTicket: 'ticket-selecting' })
      if (request.action.type === 'leave')
        return publish({ voiceIntentTicket: 'ticket-left', callStatus: 'disconnected' })
      throw new Error('Unexpected test action')
    })
    mount()
    const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
    fireEvent.click(await dock.findByRole('button', { name: t('voice_join') }))
    await dock.findByRole('button', { name: 'Leave voice' })
    fireEvent.click(dock.getByRole('button', { name: 'Leave voice' }))
    await waitFor(() => expect(bridge.voice?.leavePending()).toBe(false))
    publish({ status: 'ready', sessionId: 'match-one' })
    flush()
    await waitFor(() => expect(bridge.voice?.joinPending()).toBe(false))
    expect(actions().some(request => request.action.type === 'join')).toBe(false)
    expect(await dock.findByRole('button', { name: t('voice_join') })).toHaveProperty('disabled', false)
  },
)

test('a missing SDK has a different explanation and offers no unusable Join or connection action', async () => {
  status = discordSnapshot({
    available: false,
    status: 'disabled',
    unavailableReason: 'sdk_missing',
    accountId: null,
    playerId: null,
    sessionId: null,
  })
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  expect(await unavailableReason()).toBe(
    'Discord voice files are missing from this installation. Reinstall the desktop app.',
  )
  expect(dock.queryByRole('alert')).toBeNull()
  expect(dock.queryByRole('button', { name: t('voice_join') })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Connect Discord' })).toBeNull()
  expect(actions()).toHaveLength(0)
})

test('without a selected match there is one optional Discord connection action, not an enable gate in settings', async () => {
  status = discordSnapshot({ status: 'disabled', sessionId: null })
  const get = bridge.get.getMockImplementation()!
  bridge.get.mockImplementation(async (path: string) => (path.startsWith('/api/lobby/user/') ? null : get(path)))
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  await dock.findByRole('button', { name: 'Connect Discord' })
  expect(screen.getAllByRole('button', { name: 'Connect Discord' })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: t('voice_join') })).toBeNull()
  expect(actions()).toHaveLength(0)
})

test('a ready Discord connection without audio support does not offer a silent Join action', async () => {
  status = discordSnapshot({ capabilities: { ...discordSnapshot().capabilities, voice: false } })
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  await waitFor(() => expect(bridge.voice?.snapshot()?.capabilities.voice).toBe(false))
  expect(dock.queryByRole('button', { name: t('voice_join') })).toBeNull()
  expect(dock.queryByRole('button', { name: 'Mute microphone' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Connect Discord' })).toBeNull()
  expect(actions()).toHaveLength(0)
})

test('failed native status reads have a visible refresh action that does not authorize Discord', async () => {
  status = discordSnapshot({ status: 'disabled', sessionId: null })
  const invoke = bridge.invoke.getMockImplementation()!
  let failed = false
  bridge.invoke.mockImplementation(async (command, request) => {
    if (command === 'discord_snapshot' && !failed) {
      failed = true
      throw { code: 'sdk_failed' }
    }
    return invoke(command, request)
  })
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  fireEvent.click(await dock.findByRole('button', { name: 'Refresh' }))
  expect(await dock.findByRole('button', { name: t('voice_join') })).toHaveProperty('disabled', false)
  expect(dock.queryByRole('alert')).toBeNull()
  expect(actions()).toHaveLength(0)
})

test.each(['ticket', 'owner'] as const)('a changed %s during selection cannot continue the old Join', async changed => {
  status = discordSnapshot({ sessionId: null })
  const invoke = bridge.invoke.getMockImplementation()!
  bridge.invoke.mockImplementation(async (command, request) => {
    if (command !== 'discord_action') return invoke(command, request)
    expect(request.action.type).toBe('selectSession')
    return publish({ voiceIntentTicket: 'ticket-selecting' })
  })
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  fireEvent.click(await dock.findByRole('button', { name: t('voice_join') }))
  await waitFor(() => expect(actions()).toHaveLength(1))
  publish({
    sessionId: 'match-one',
    voiceIntentTicket: 'ticket-other-action',
    ...(changed === 'owner' ? { ownerId: 'replacement-owner' } : {}),
  })
  await waitFor(() => expect(bridge.voice?.joinPending()).toBe(false))
  expect(actions().map(request => request.action.type)).toEqual(['selectSession'])
  expect(await dock.findByRole('button', { name: t('voice_join') })).toHaveProperty('disabled', false)
  expect(dock.queryByRole('alert')).toBeNull()
})

test('an IPC rejection is visible beside the action rather than silently returning to Join', async () => {
  status = discordSnapshot({ status: 'disabled', sessionId: null })
  const invoke = bridge.invoke.getMockImplementation()!
  bridge.invoke.mockImplementation(async (command, request) => {
    if (command !== 'discord_action') return invoke(command, request)
    throw { code: 'sdk_failed' }
  })
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  fireEvent.click(await dock.findByRole('button', { name: t('voice_join') }))
  expect((await dock.findByRole('alert')).textContent).toBe('Could not connect to Discord. Try again.')
  expect(await dock.findByRole('button', { name: t('voice_join') })).toHaveProperty('disabled', false)
})

test('signed-out players are never offered an authorization or Join action', async () => {
  bridge.signedIn = false
  status = discordSnapshot({ status: 'disabled', accountId: null, playerId: null, sessionId: null })
  mount()
  const dock = within(screen.getByRole('complementary', { name: 'Voice' }))
  await screen.findByRole('complementary', { name: 'Voice' })
  expect(dock.queryByRole('button', { name: 'Connect Discord' })).toBeNull()
  expect(dock.queryByRole('button', { name: t('voice_join') })).toBeNull()
  expect(actions()).toHaveLength(0)
})

test('one mounted native dock/settings owner retains the selected feed and expanded actual room list across navigation', async () => {
  const rendered = mount()
  const dock = await screen.findByRole('button', { name: 'Open voice rooms' })
  fireEvent.click(dock)
  flush()
  await within(await screen.findByRole('region', { name: 'Voice rooms' })).findByRole('button', { name: 'Rye' })
  expect(screen.getByRole('heading', { name: 'Players' })).toBeTruthy()
  expect(screen.getByLabelText('Microphone')).toBeTruthy()
  const connections = bridge.connect.mock.calls.length
  fireEvent.click(screen.getByRole('link', { name: 'Other page' }))
  await screen.findByRole('heading', { name: 'Other page' })
  expect(screen.getByRole('button', { name: 'Open voice rooms' })).toBe(dock)
  expect(dock.getAttribute('aria-expanded')).toBe('true')
  expect(within(screen.getByRole('region', { name: 'Voice rooms' })).getByRole('button', { name: 'Rye' })).toBeTruthy()
  expect(bridge.connect).toHaveBeenCalledTimes(connections)
  expect(bridge.invoke.mock.calls.filter(([command]) => command === 'discord_snapshot')).toHaveLength(1)
  expect(bridge.invoke.mock.calls.filter(([command]) => command === 'companion_state')).toHaveLength(1)
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'discord_action')).toBe(false)
  rendered.unmount()
  expect(bridge.listeners.size).toBe(0)
})

test('the collapsed dock microphone follows actual local speaking without replacing its control', async () => {
  mount()
  const toggle = await screen.findByRole('button', { name: 'Open voice rooms' })
  const mic = screen.getByRole('button', { name: 'Mute microphone' })
  mic.focus()
  const rooms = (speaking: boolean | null) =>
    status.rooms.map(room => ({
      ...room,
      members: room.members.map(member => (member.playerId === status.playerId ? { ...member, speaking } : member)),
    }))
  for (const speaking of [null, false, true, false]) {
    publish({ rooms: rooms(speaking), inputDetected: true, pttActive: true })
    flush()
    expect(screen.getByRole('button', { name: 'Mute microphone' })).toBe(mic)
    expect(document.activeElement).toBe(mic)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(mic.getAttribute('data-speaking')).toBe(speaking === true ? 'true' : null)
    expect(mic.getAttribute('aria-description')).toBe(speaking === true ? 'Speaking' : null)
  }
  const activeRooms = rooms(true)
  for (const change of [{ selfMuted: true }, { selfDeafened: true }, { roomKey: 'team:0' }]) {
    publish({ rooms: activeRooms, selfMuted: false, selfDeafened: false, roomKey: 'all' })
    flush()
    expect(mic.getAttribute('data-speaking')).toBe('true')
    publish(change)
    flush()
    expect(mic.hasAttribute('data-speaking')).toBe(false)
  }
  publish({ callStatus: 'disconnected', rooms: activeRooms })
  flush()
  expect(mic.isConnected).toBe(false)
  publish({ callStatus: 'connected', roomKey: 'all', rooms: activeRooms, accountId: 'another-account' })
  flush()
  expect(screen.queryByRole('button', { name: 'Mute microphone' })).toBeNull()
})

test('optional Discord disconnect clears native UI without signing the persisted CivUp account out', async () => {
  mount()
  await screen.findByRole('button', { name: 'Open voice rooms' })
  fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: 'Disconnect Discord' }))
  await waitFor(() =>
    expect(
      within(screen.getByRole('complementary', { name: 'Voice' })).getByRole('button', { name: t('voice_join') }),
    ).toBeTruthy(),
  )
  expect(within(screen.getByRole('banner')).getByRole('link', { name: 'Profile' })).toBeTruthy()
  expect(bridge.invoke.mock.calls.some(([command]) => command === 'account_sign_out')).toBe(false)
  expect(screen.queryByLabelText('Microphone')).toBeNull()
})

test('the real dock keeps Leave available when the provider loses voice capability during a call', async () => {
  mount()
  await screen.findByRole('button', { name: 'Open voice rooms' })
  bridge.listeners.get('discord-state')?.({
    payload: {
      ...status,
      revision: 2,
      capabilities: { ...status.capabilities, voice: false },
    },
  })
  flush()
  expect(screen.getByRole('button', { name: 'Leave voice' })).toHaveProperty('disabled', false)
  expect(screen.queryByRole('button', { name: t('voice_join') })).toBeNull()
})

test.each(['player', 'spectator'] as const)(
  'a connected %s snapshot before delayed restore pins the selected feed without another native event',
  async role => {
    const restore = deferred<{ id: string }>()
    const read = bridge.get.getMockImplementation()!
    bridge.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/lobby/user/')) return restore.promise
      if (path === '/api/sessions/match-one') return selectedMatch('match-one', role === 'spectator')
      return read(path)
    })
    const invoke = bridge.invoke.getMockImplementation()!
    bridge.invoke.mockImplementation(async (command, request) => {
      if (command === 'discord_action' && request.action.type === 'leave')
        return { revision: 2, voiceIntentTicket: 'ticket-after-leave' }
      if (command === 'discord_action' && request.action.type === 'selectSession')
        return { revision: 4, voiceIntentTicket: 'ticket-other-match' }
      return invoke(command, request)
    })
    mount()
    await waitFor(() => expect(bridge.voice?.owned()?.callStatus).toBe('connected'))
    expect(bridge.connect).not.toHaveBeenCalled()
    restore.resolve({ id: 'match-one' })
    await waitFor(() => expect(bridge.connect).toHaveBeenCalledTimes(1))
    const disconnects = bridge.disconnect.mock.calls.length
    expect(bridge.invoke.mock.calls.some(([command]) => command === 'discord_action')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Open other match' }))
    await screen.findByText('Leave this conversation to open the other match?')
    expect(bridge.get).not.toHaveBeenCalledWith('/api/sessions/match-two')
    expect(bridge.connect).toHaveBeenCalledTimes(1)
    expect(bridge.disconnect).toHaveBeenCalledTimes(disconnects)
    fireEvent.click(screen.getByRole('button', { name: 'Leave and open match' }))
    await waitFor(() =>
      expect(
        bridge.invoke.mock.calls.some(
          ([command, request]) => command === 'discord_action' && request.action.type === 'leave',
        ),
      ).toBe(true),
    )
    expect(bridge.get).not.toHaveBeenCalledWith('/api/sessions/match-two')
    bridge.listeners.get('discord-state')?.({
      payload: {
        ...status,
        revision: 3,
        voiceIntentTicket: 'ticket-after-leave',
        callStatus: 'disconnected',
        roomKey: null,
      },
    })
    await waitFor(() => expect(bridge.get).toHaveBeenCalledWith('/api/sessions/match-two'))
    await waitFor(() => expect(bridge.connect).toHaveBeenCalledTimes(2))
    expect(bridge.post).not.toHaveBeenCalled()
    expect(bridge.connect.mock.calls[0]![1]).toBe('match-one')
    expect(bridge.connect.mock.calls[1]![1]).toBe('match-two')
    expect(bridge.connect.mock.calls[0]![2]).toBeNull()
    expect(bridge.connect.mock.calls[0]![3].keepAfterDraft).toBe(true)
    expect(bridge.voice?.owned()?.sessionId).toBe('match-one')
  },
)

test('an ordinary browser spectator receives off-to-external and new room links from its selected feed before any click', async () => {
  bridge.desktop = false
  bridge.get.mockImplementation(async (path: string) => {
    const view = voiceViewForPath(path)
    if (view) return view
    if (path.startsWith('/api/lobby/user/')) return { id: 'match-one' }
    if (path === '/api/sessions/match-one') return selectedMatch('match-one', true)
    throw new Error(`Unexpected browser test request: ${path}`)
  })
  mount()
  await waitFor(() => expect(bridge.voice?.venue.view()?.venue.kind).toBe('disabled'))
  await waitFor(() => expect(bridge.connect).toHaveBeenCalledTimes(1))
  const selected = bridge.connect.mock.calls[0]!
  const callback = selected[3].onStateChanged as (event: SelectedSessionStateChange) => void
  const view = voiceViewForPath('/api/sessions/match-one/voice')!
  callback({
    type: 'voice-state',
    voice: {
      ...view,
      revision: 1,
      venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/voice-one' }] },
    },
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Open voice rooms' }))
  await screen.findByRole('button', { name: 'All' })
  callback({
    type: 'voice-state',
    voice: {
      ...view,
      revision: 2,
      venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/voice-two' }] },
    },
  })
  await waitFor(() =>
    expect(bridge.voice?.venue.view()?.venue).toEqual({
      kind: 'external',
      rooms: [{ key: 'all', url: 'https://example.com/voice-two' }],
    }),
  )
  expect(bridge.voice?.snapshot()).toBeNull()
  expect(bridge.invoke).not.toHaveBeenCalled()
  expect(bridge.post).not.toHaveBeenCalled()
  expect(bridge.connect).toHaveBeenCalledTimes(1)
  expect(bridge.get.mock.calls.filter(([path]) => String(path).endsWith('/voice'))).toHaveLength(1)
  expect(bridge.matches?.isMember('match-one')).toBe(false)
})

async function unavailableReason() {
  const toggle = await waitFor(() => {
    const element = document.querySelector<HTMLButtonElement>('.voice-toggle[data-unavailable]')
    if (!element) throw new Error('Voice is not marked unavailable')
    return element
  })
  fireEvent.focusIn(toggle)
  const tooltip = await screen.findByRole('tooltip')
  expect(toggle.getAttribute('aria-describedby')).toContain(tooltip.id)
  const text = tooltip.textContent
  fireEvent.focusOut(toggle)
  return text
}
