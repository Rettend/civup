import type { MatchServices, SelectedMatch } from '../src/client/client/match-controller'
import type { DiscordAction, DiscordActionReceipt, DiscordSnapshot } from '../src/client/platform/native-voice'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createRoot, flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { ApiError } from '@civup/utils'
import { DiscordSocialPanel } from '../src/client/client/DiscordSocialPanel'
import { t } from '../src/client/client/i18n'
import { createMatchController } from '../src/client/client/match-controller'
import { chooseLanguage } from '../src/client/client/preferences'
import { createVoiceRuntime } from '../src/client/client/voice-runtime'
import { VoiceControls } from '../src/client/client/VoiceControls'
import { VoiceVenueControl } from '../src/client/client/VoiceVenue'
import { nativeVoice } from '../src/client/platform/native-voice'
import { createLobbySnapshot } from './ui-fixtures'
import { deferred, discordSnapshot, voiceViewForPath } from './voice-fixtures'

const external = vi.hoisted(() => ({ open: vi.fn(async () => true) }))
const ipc = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', async original => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  invoke: ipc.invoke,
}))
vi.mock('../src/client/platform/external-links', () => ({ openExternalLink: external.open }))

const cleanups: (() => void)[] = []
beforeEach(() => {
  chooseLanguage('en')
  external.open.mockClear()
  ipc.invoke.mockReset()
})
afterEach(() => cleanups.splice(0).forEach(dispose => dispose()))
async function setup(unbound = false, snapshotOverrides: Partial<DiscordSnapshot> = {}) {
  const selected: SelectedMatch = {
    session: {
      sessionId: 'match-one',
      matchId: null,
      phase: 'open',
      mode: '1v1',
      hostId: 'host',
      version: 1,
      participantCount: 1,
      targetSize: 2,
      closed: false,
      createdAt: 1,
      updatedAt: 1,
    },
    roster: [{ playerId: 'host', displayName: 'Host', avatarUrl: null, slotIndex: 0 }],
    lobby: createLobbySnapshot({ id: 'match-one', hostId: 'host' }),
    socketPath: '/parties/session/match-one',
    sessionAccessToken: null,
  }
  const services: MatchServices = {
    get: vi.fn(async path => {
      if (path === '/api/sessions/match-one') return selected as never
      throw new ApiError('Not found', 404)
    }),
    post: vi.fn(async () => ({}) as never),
    resolveSessionId: async id => id,
    connect: vi.fn(),
    disconnect: vi.fn(),
    readHint: () => null,
    writeHint: vi.fn(),
  }
  const matches = createRoot(dispose => {
    cleanups.push(dispose)
    return createMatchController(services)
  })
  await matches.restore('player-one', 'account-one')
  await matches.open('match-one')
  let identity = { accountId: 'account-one', playerId: 'player-one' }
  let receive!: (value: DiscordSnapshot) => void
  const native = {
    snapshot: vi.fn(async () => discordSnapshot({ sessionId: unbound ? null : 'match-one', ...snapshotOverrides })),
    subscribe: vi.fn(async (callback: (value: DiscordSnapshot) => void) => {
      receive = callback
      return vi.fn(() => {})
    }),
    act: vi.fn(async (_snapshot: DiscordSnapshot, _action: DiscordAction) => ({
      revision: 2,
      voiceIntentTicket: 'intent-accepted',
    })),
  }
  const voice = createRoot(dispose => {
    cleanups.push(dispose)
    return createVoiceRuntime({
      native,
      matches,
      identity: () => identity,
      venue: {
        get: async () => ({
          sessionId: 'match-one',
          revision: 1,
          phase: 'open',
          venue: { kind: 'native' },
          roomKeys: ['all'],
          canJoin: true,
          canManage: false,
          removed: false,
          cleanupPending: false,
          placement: null,
        }),
        save: vi.fn(),
        moderate: vi.fn(),
      },
    })
  })
  voice.select('match-one')
  await voice.start()
  flush()
  cleanups.push(() => voice.dispose())
  render(() => (
    <>
      <span>{voice.owned()?.callStatus}</span>
      <button
        onClick={() => {
          void voice.prepare(voice.owned())
        }}
      >
        Open voice rooms
      </button>
      <DiscordSocialPanel
        snapshot={voice.owned()}
        pending={voice.pending()}
        failed={!!voice.errorCode()}
        onAction={action => {
          void voice.act(action, voice.owned())
        }}
      />
      <VoiceControls
        canJoin={true}
        canLeave={
          voice.joinPending() || voice.leavePending() || voice.preparing() || voice.owned()?.callStatus === 'connected'
        }
        canMute={false}
        canDeafen={false}
        muted={null}
        deafened={null}
        onJoin={() => {
          void voice.join(voice.owned())
        }}
        onLeave={() => {
          void voice.leave(voice.owned())
        }}
        onMute={() => {}}
        onDeafen={() => {}}
      />
    </>
  ))
  return {
    voice,
    native,
    matches,
    services,
    receive: (value: DiscordSnapshot) => receive(value),
    replace: (id: typeof identity) => {
      identity = id
      voice.select(null)
    },
  }
}

test('connection failure diagnostics include only the fixed stage and numeric SDK metadata', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const { receive } = await setup()
    receive(
      discordSnapshot({
        revision: 3,
        status: 'error',
        errorCode: 'sdk_authorization_required',
        errorStage: 'authorizeResult',
        sdkError: { errorType: 2, errorCode: 50001, status: 403 },
      }),
    )
    expect(log).toHaveBeenCalledWith('Discord connection state failed', {
      code: 'sdk_authorization_required',
      status: 'error',
      stage: 'authorizeResult',
      sdk: { errorType: 2, errorCode: 50001, status: 403 },
    })
  } finally {
    log.mockRestore()
  }
})

test.each(['joining', 'connected'] as const)(
  'a deliberate Join stays pinned on its first %s frame before another native event',
  async callStatus => {
    const { voice, matches, native, services, receive } = await setup()
    fireEvent.click(screen.getByRole('button', { name: t('voice_join') }))
    await waitFor(() => expect(voice.pending()).toBe(false))
    expect(native.act.mock.calls.map(([, action]) => action.type)).toEqual(['join'])
    receive(
      discordSnapshot({
        revision: 3,
        voiceIntentTicket: 'intent-accepted',
        callStatus,
        roomKey: callStatus === 'connected' ? 'all' : null,
      }),
    )
    flush()
    await matches.open('match-two')
    flush()
    expect(matches.voiceSelection()).toBe(true)
    expect(matches.selected()?.session.sessionId).toBe('match-one')
    expect(services.get).not.toHaveBeenCalledWith('/api/sessions/match-two')
    expect(services.connect).toHaveBeenCalledTimes(1)
    expect(native.act).toHaveBeenCalledTimes(1)
    expect(services.post).not.toHaveBeenCalled()
  },
)

test('an acknowledged ordinary Leave clears the pin so another match opens without a confirmation workaround', async () => {
  const { voice, matches, native, services, receive } = await setup()
  receive(discordSnapshot({ revision: 2, callStatus: 'connected', roomKey: 'all' }))
  flush()
  await voice.syncBinding()
  native.act.mockImplementation(async (_snapshot, action) => {
    expect(action.type).toBe('leave')
    receive(discordSnapshot({ revision: 3, voiceIntentTicket: 'ticket-left', callStatus: 'disconnected' }))
    return { revision: 3, voiceIntentTicket: 'ticket-left' }
  })
  expect(await voice.leave(voice.owned())).toBe(true)
  flush()
  const selected = matches.selected()!
  vi.mocked(services.get).mockResolvedValueOnce({
    ...selected,
    session: { ...selected.session, sessionId: 'match-two' },
  })
  await matches.open('match-two')
  flush()
  expect(matches.voiceSelection()).toBe(false)
  expect(matches.selected()?.session.sessionId).toBe('match-two')
  expect(services.get).toHaveBeenCalledWith('/api/sessions/match-two')
  expect(services.connect).toHaveBeenCalledTimes(2)
  expect(native.act.mock.calls.map(([, action]) => action.type)).toEqual(['leave'])
  expect(services.post).not.toHaveBeenCalled()
})

test('a delayed room selection retains the spectator feed and never chains Join after Leave', async () => {
  const { native, voice, matches, services, receive } = await setup(true)
  const binding = deferred<void>()
  native.act.mockImplementation(async (_snapshot, action) => {
    if ((action as { type: string }).type === 'selectSession') {
      await binding.promise
    } else if ((action as { type: string }).type === 'leave') {
      receive(
        discordSnapshot({
          revision: 3,
          voiceIntentTicket: 'intent-after-leave',
          sessionId: 'match-one',
          callStatus: 'disconnected',
        }),
      )
    }
    return { revision: 2, voiceIntentTicket: 'intent-selected' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Open voice rooms' }))
  flush()
  expect(matches.isMember('match-one')).toBe(false)
  expect(services.connect).toHaveBeenCalledTimes(1)
  expect(screen.getByText('disconnected')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Leave voice' }))
  binding.resolve()
  await waitFor(() => expect(voice.leavePending()).toBe(false))
  expect(native.act.mock.calls.map(([, action]) => (action as { type: string }).type)).toEqual([
    'selectSession',
    'leave',
  ])
  expect(services.connect).toHaveBeenCalledTimes(1)
})

test.each(['player', 'spectator'] as const)(
  'busy-clear reconciliation pins an initially connected %s after delayed restoration without another native event',
  async role => {
    const restored = deferred<{ id: string }>()
    const match = (id: string): SelectedMatch => ({
      session: {
        sessionId: id,
        matchId: null,
        phase: 'open',
        mode: '1v1',
        hostId: 'host',
        version: 1,
        participantCount: 1,
        targetSize: 2,
        closed: false,
        createdAt: 1,
        updatedAt: 1,
      },
      roster: [
        { playerId: role === 'player' ? 'player-one' : 'host', displayName: 'Player', avatarUrl: null, slotIndex: 0 },
      ],
      lobby: createLobbySnapshot({ id, hostId: 'host' }),
      socketPath: `/parties/session/${id}`,
      sessionAccessToken: null,
    })
    let receive!: (value: DiscordSnapshot) => void
    let voice!: ReturnType<typeof createVoiceRuntime>
    const services: MatchServices = {
      get: vi.fn(async path => {
        if (path.startsWith('/api/lobby/user/')) return (await restored.promise) as never
        return match(path.split('/').at(-1)!) as never
      }),
      post: vi.fn(async () => ({}) as never),
      resolveSessionId: async id => id,
      connect: vi.fn(value => {
        if (value.session.sessionId === 'match-one') {
          expect(matches.busy()).toBe(true)
          // Selection can be committed before restore's final busy-clear.
          voice.select('match-one')
        }
      }),
      disconnect: vi.fn(),
      readHint: () => null,
      writeHint: vi.fn(),
    }
    const matches = createRoot(dispose => {
      cleanups.push(dispose)
      return createMatchController(services)
    })
    const native = {
      snapshot: async () => discordSnapshot({ callStatus: 'connected', roomKey: 'all' }),
      subscribe: async (callback: typeof receive) => {
        receive = callback
        return () => {}
      },
      act: vi.fn(async (_snapshot: DiscordSnapshot, action: DiscordAction) => {
        expect(action.type).toBe('leave')
        receive(discordSnapshot({ revision: 2, voiceIntentTicket: 'ticket-left', callStatus: 'disconnected' }))
        return { revision: 2, voiceIntentTicket: 'ticket-left' }
      }),
    }
    voice = createRoot(dispose => {
      cleanups.push(dispose)
      return createVoiceRuntime({
        matches,
        native,
        identity: () => ({ accountId: 'account-one', playerId: 'player-one' }),
        venue: {
          get: async id => voiceViewForPath(`/api/sessions/${id}/voice`)!,
          save: vi.fn(),
          moderate: vi.fn(),
        },
      })
    })
    cleanups.push(() => {
      voice.dispose()
      matches.dispose()
    })
    const restoring = matches.restore('player-one', 'account-one')
    voice.select(null)
    await voice.start()
    restored.resolve({ id: 'match-one' })
    await restoring
    flush()
    expect(matches.isMember('match-one')).toBe(role === 'player')
    await voice.syncBinding()
    await matches.open('match-two')
    flush()
    expect(matches.voiceSelection()).toBe(true)
    expect(matches.selected()?.session.sessionId).toBe('match-one')
    expect(services.get).not.toHaveBeenCalledWith('/api/sessions/match-two')
    expect(services.connect).toHaveBeenCalledTimes(1)
    expect(native.act).not.toHaveBeenCalled()
    await matches.confirmVoiceSelection(() => voice.leave(voice.owned()))
    expect(services.get).toHaveBeenCalledWith('/api/sessions/match-two')
    expect(services.connect).toHaveBeenCalledTimes(2)
    expect(services.post).not.toHaveBeenCalled()
  },
)

test('an account switch during the binding wait cannot recapture a new owner and send the old Join', async () => {
  const { native, voice, receive, replace } = await setup(true)
  const binding = deferred<void>()
  native.act.mockImplementation(async (_snapshot, action) => {
    if ((action as { type: string }).type === 'selectSession') await binding.promise
    return { revision: 2, voiceIntentTicket: 'intent-selected' }
  })
  fireEvent.click(screen.getByRole('button', { name: 'Open voice rooms' }))
  await waitFor(() => expect(native.act).toHaveBeenCalledTimes(1))
  replace({ accountId: 'account-two', playerId: 'player-two' })
  receive(discordSnapshot({ revision: 4, ownerId: 'owner-two', accountId: 'account-two', playerId: 'player-two' }))
  binding.resolve()
  await waitFor(() => expect(voice.pending()).toBe(false))
  expect(native.act).toHaveBeenCalledTimes(1)
  expect(native.act.mock.calls[0]?.[0].ownerId).toBe('owner-one')
  expect(voice.owned()?.accountId).toBe('account-two')
})

test('the direct Join flow cannot cross an account switch while its selection receipt is delayed', async () => {
  const { native, voice, receive, replace } = await setup(true)
  voice.venue.receive({ ...voice.venue.view()!, revision: 2, roomKeys: ['all', 'team:0', 'team:1'] })
  flush()
  const receipt = deferred<DiscordActionReceipt>()
  native.act.mockImplementation(async (_snapshot, action) => {
    expect(action.type).toBe('selectSession')
    return receipt.promise
  })
  const joined = voice.requestJoin(voice.owned(), 'team:1')
  await waitFor(() => expect(native.act).toHaveBeenCalledTimes(1))
  replace({ accountId: 'account-two', playerId: 'player-two' })
  receive(discordSnapshot({ revision: 4, ownerId: 'owner-two', accountId: 'account-two', playerId: 'player-two' }))
  receipt.resolve({ revision: 2, voiceIntentTicket: 'old-selection-ticket' })
  expect(await joined).toBe(false)
  flush()
  expect(native.act.mock.calls.map(([, action]) => action.type)).toEqual(['selectSession'])
  expect(voice.owned()?.accountId).toBe('account-two')
  expect(voice.joinPending()).toBe(false)
})

test.each(['joined', 'left', 'room removed'] as const)(
  'a chosen-room Join keeps its click intent through delayed authorization and selection: %s',
  async outcome => {
    const { native, voice, receive } = await setup(true, { status: 'disabled', accountId: null, playerId: null })
    voice.venue.receive({ ...voice.venue.view()!, revision: 2, roomKeys: ['all', 'team:0', 'team:1'] })
    flush()
    native.act.mockImplementation(async (_snapshot, action) => {
      const ticket = `ticket-${action.type}`
      if (action.type === 'leave') receive(discordSnapshot({ revision: 6, voiceIntentTicket: ticket, sessionId: null }))
      return {
        revision: action.type === 'enable' ? 2 : action.type === 'selectSession' ? 4 : 6,
        voiceIntentTicket: ticket,
      }
    })
    const joining = voice.requestJoin(voice.snapshot(), 'team:1')
    await waitFor(() => expect(native.act).toHaveBeenCalledTimes(1))
    receive(discordSnapshot({ revision: 3, voiceIntentTicket: 'ticket-enable', sessionId: null }))
    await waitFor(() => expect(native.act).toHaveBeenCalledTimes(2))
    expect(native.act.mock.calls[1]?.[0].voiceIntentTicket).toBe('ticket-enable')
    if (outcome === 'left') await voice.leave(voice.snapshot())
    if (outcome === 'room removed') {
      voice.venue.receive({ ...voice.venue.view()!, revision: 3, roomKeys: ['all'] })
      flush()
    }
    receive(discordSnapshot({ revision: 7, voiceIntentTicket: 'ticket-selectSession', sessionId: 'match-one' }))
    expect(await joining).toBe(outcome === 'joined')
    expect(native.act.mock.calls.map(([, action]) => action)).toEqual([
      { type: 'enable' },
      { type: 'selectSession', sessionId: 'match-one' },
      ...(outcome === 'joined' ? [{ type: 'join', roomKey: 'team:1' }] : outcome === 'left' ? [{ type: 'leave' }] : []),
    ])
    if (outcome === 'joined') expect(native.act.mock.calls[2]?.[0].voiceIntentTicket).toBe('ticket-selectSession')
  },
)

test.each(['failed', 'cancelled'] as const)(
  'a %s setup starting with an unowned native snapshot releases its temporary match pin but keeps the selected feed',
  async outcome => {
    const { native, voice, matches, services, receive } = await setup(true, {
      status: 'disabled',
      accountId: null,
      playerId: null,
      sessionId: null,
    })
    const disconnects = vi.mocked(services.disconnect).mock.calls.length
    const joining = voice.requestJoin(voice.snapshot())
    await waitFor(() => expect(native.act).toHaveBeenCalledTimes(1))
    if (outcome === 'failed') {
      receive(
        discordSnapshot({
          revision: 3,
          voiceIntentTicket: 'intent-accepted',
          status: 'disabled',
          accountId: null,
          playerId: null,
          sessionId: null,
          errorCode: 'voice_unavailable',
        }),
      )
    } else {
      native.act.mockImplementation(async (_snapshot, action) => {
        expect(action.type).toBe('leave')
        receive(
          discordSnapshot({
            revision: 3,
            voiceIntentTicket: 'ticket-left',
            status: 'disabled',
            accountId: null,
            playerId: null,
            sessionId: null,
          }),
        )
        return { revision: 3, voiceIntentTicket: 'ticket-left' }
      })
      expect(await voice.leave(voice.snapshot())).toBe(true)
    }
    expect(await joining).toBe(false)
    flush()
    expect(voice.joinPending()).toBe(false)
    expect(services.connect).toHaveBeenCalledTimes(1)
    expect(vi.mocked(services.disconnect).mock.calls.length).toBe(disconnects)
    const selected = matches.selected()!
    vi.mocked(services.get).mockResolvedValueOnce({
      ...selected,
      session: { ...selected.session, sessionId: 'match-two' },
    })
    await matches.open('match-two')
    flush()
    expect(matches.voiceSelection()).toBe(false)
    expect(services.get).toHaveBeenCalledWith('/api/sessions/match-two')
    expect(matches.selected()?.session.sessionId).toBe('match-two')
    expect(services.connect).toHaveBeenCalledTimes(2)
  },
)

test('failed setup cleanup preserves a real call observed while its selection was pending', async () => {
  const { native, voice, matches, services, receive } = await setup(true)
  const joining = voice.requestJoin(voice.snapshot())
  await waitFor(() => expect(native.act).toHaveBeenCalledTimes(1))
  receive(
    discordSnapshot({
      revision: 3,
      voiceIntentTicket: 'ticket-observed-call',
      callStatus: 'connected',
      roomKey: 'all',
    }),
  )
  expect(await joining).toBe(false)
  flush()
  await matches.open('match-two')
  flush()
  expect(matches.voiceSelection()).toBe(true)
  expect(services.get).not.toHaveBeenCalledWith('/api/sessions/match-two')
  expect(services.connect).toHaveBeenCalledTimes(1)
})

test('local peer controls cannot follow the same player into a different call room', async () => {
  const { native, voice, receive } = await setup()
  const member = {
    playerId: 'other',
    memberId: 'peer-one',
    displayName: 'Jun',
    avatarUrl: null,
    role: 'player' as const,
    selfMuted: false,
    selfDeafened: false,
    speaking: false,
    locallyMuted: false,
    volume: 100,
  }
  const captured = discordSnapshot({
    revision: 2,
    callStatus: 'connected',
    roomKey: 'all',
    rooms: [{ key: 'all', members: [member] }],
  })
  receive(captured)
  flush()
  expect(await voice.peer(member, { volume: 130 }, captured)).toBe(true)
  expect(native.act.mock.calls[0]?.[1]).toEqual({ type: 'peer', memberId: 'peer-one', muted: false, volume: 130 })
  native.act.mockClear()
  receive({ ...captured, revision: 3, roomKey: 'team:0', rooms: [{ key: 'team:0', members: [member] }] })
  flush()
  expect(await voice.peer(member, { muted: true }, captured)).toBe(false)
  expect(native.act).not.toHaveBeenCalled()
})

test('an external-room click retains a spectator’s existing selected feed without SDK admission or claimed voice presence', async () => {
  const { voice, matches, services, native, receive } = await setup()
  voice.venue.receive({
    sessionId: 'match-one',
    revision: 2,
    phase: 'open',
    venue: { kind: 'external', rooms: [{ key: 'all', url: 'https://example.com/voice' }] },
    roomKeys: ['all'],
    canJoin: true,
    canManage: false,
    removed: false,
    cleanupPending: false,
    placement: null,
  })
  render(() => (
    <VoiceVenueControl
      state={voice.venue}
      onExternalOpen={() => {
        voice.observeSession()
      }}
    />
  ))
  await screen.findByRole('button', { name: 'All' })
  fireEvent.click(screen.getByRole('button', { name: 'All' }))
  expect(external.open).toHaveBeenCalledWith('https://example.com/voice')
  expect(services.connect).toHaveBeenCalledTimes(1)
  expect(matches.isMember('match-one')).toBe(false)
  expect(native.act).not.toHaveBeenCalled()
  expect(services.post).not.toHaveBeenCalled()
  receive(discordSnapshot({ revision: 4, ownerId: 'owner-disconnected', status: 'disabled', sessionId: null }))
  flush()
  expect(services.connect).toHaveBeenCalledTimes(1)
  expect(matches.isMember('match-one')).toBe(false)
  expect(screen.queryByText('Connected')).toBeNull()
})

test('the actual IPC adapter fences a delayed Join delivered after Leave, then accepts only a new deliberate Join', async () => {
  const { native, voice, receive, services, matches } = await setup()
  const relationship = {
    relationshipId: 'friend-opaque',
    displayName: 'Rye',
    username: 'rye',
    avatarUrl: null,
    kind: 'friend' as const,
    online: true,
    playing: false,
    operations: [],
  }
  receive(discordSnapshot({ revision: 2, friends: [relationship] }))
  await screen.findByText('Rye')
  native.act.mockImplementation(nativeVoice.act)
  const held = deferred<void>()
  let delayed = true
  let ticket = 'intent-one'
  let revision = 2
  let startedCalls = 0
  const requests: { ownerId: string; voiceIntentTicket?: string; action: DiscordAction }[] = []
  ipc.invoke.mockImplementation(async (command, request) => {
    expect(command).toBe('discord_action')
    const input = request as (typeof requests)[number]
    requests.push(input)
    if (input.action.type === 'join' && delayed) {
      delayed = false
      await held.promise
    }
    if (
      input.ownerId !== 'owner-one' ||
      (['join', 'move', 'selectSession'].includes(input.action.type) && input.voiceIntentTicket !== ticket)
    )
      throw { code: 'voice_changed' }
    ticket = `intent-${++revision}`
    const receipt = { revision, voiceIntentTicket: ticket }
    if (input.action.type === 'leave')
      receive(discordSnapshot({ revision, voiceIntentTicket: ticket, friends: [relationship] }))
    if (input.action.type === 'join') {
      startedCalls++
      receive(discordSnapshot({ revision, voiceIntentTicket: ticket, callStatus: 'joining', friends: [relationship] }))
      receive(
        discordSnapshot({
          revision: ++revision,
          voiceIntentTicket: ticket,
          callStatus: 'connected',
          roomKey: 'all',
          friends: [relationship],
        }),
      )
    }
    return receipt
  })
  fireEvent.click(screen.getByRole('button', { name: t('voice_join') }))
  await waitFor(() => expect(requests).toHaveLength(1))
  flush()
  expect(screen.getByText('disconnected')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Leave voice' }))
  await waitFor(() => expect(voice.leavePending()).toBe(false))
  expect(requests[0]?.voiceIntentTicket).toBe('intent-one')
  expect(requests[1]?.voiceIntentTicket).toBeUndefined()
  const leaveTicket = ticket
  held.resolve()
  await waitFor(() => expect(voice.pending()).toBe(false))
  expect(startedCalls).toBe(0)
  expect(voice.discord?.currentIntent()?.voiceIntentTicket).toBe(leaveTicket)
  expect(voice.owned()?.ownerId).toBe('owner-one')
  expect(screen.getByText('Rye')).toBeTruthy()
  expect(matches.isMember('match-one')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: t('voice_join') }))
  await screen.findByText('connected')
  expect(requests.at(-1)?.voiceIntentTicket).toBe(leaveTicket)
  expect(startedCalls).toBe(1)
  expect(services.connect).toHaveBeenCalledTimes(1)
  expect(services.post).not.toHaveBeenCalled()
})

test.each([false, true])(
  'a delayed raw Join receipt cannot replace Leave or a replacement owner (new owner: %s)',
  async replaceOwner => {
    const { native, voice, receive } = await setup()
    const receipt = deferred<DiscordActionReceipt>()
    native.act.mockImplementation(nativeVoice.act)
    ipc.invoke.mockImplementation(async (_command, request) => {
      if (request.action.type === 'join') return receipt.promise
      expect(request.action.type).toBe('leave')
      receive(discordSnapshot({ revision: 4, voiceIntentTicket: 'ticket-after-leave' }))
      return { revision: 4, voiceIntentTicket: 'ticket-after-leave' }
    })
    const joining = voice.join(voice.owned())
    await waitFor(() => expect(ipc.invoke).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Leave voice' }))
    await waitFor(() => expect(voice.leavePending()).toBe(false))
    if (replaceOwner)
      receive(discordSnapshot({ revision: 5, ownerId: 'replacement-owner', voiceIntentTicket: 'replacement-ticket' }))
    receipt.resolve({ revision: replaceOwner ? 99 : 3, voiceIntentTicket: 'obsolete-join-ticket' })
    await joining
    expect(voice.discord?.currentIntent()?.voiceIntentTicket).toBe(
      replaceOwner ? 'replacement-ticket' : 'ticket-after-leave',
    )
    expect(voice.owned()?.callStatus).toBe('disconnected')
    expect(ipc.invoke).toHaveBeenCalledTimes(2)
  },
)
