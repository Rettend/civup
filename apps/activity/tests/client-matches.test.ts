import type { MatchServices, SelectedMatch } from '../src/client/client/match-controller'
import type { SelectedSessionStateChange } from '../src/client/stores/connection-store'
import { createRoot, flush } from 'solid-js'
import { afterEach, expect, test, vi } from 'vitest'
import { fixRankedSettings } from '@civup/game'
import { ApiError } from '@civup/utils'
import { emptyGameSettings } from '../src/client/client/GameSettingsPanel'
import { createMatchController } from '../src/client/client/match-controller'
import { createLobbySnapshot } from './ui-fixtures'

const disposers: (() => void)[] = []
afterEach(() => {
  disposers.splice(0).forEach(dispose => dispose())
  vi.restoreAllMocks()
})
function selected(id = 'session-new', host = 'host-1'): SelectedMatch {
  return {
    roster: [{ playerId: host, displayName: 'Host', avatarUrl: null, slotIndex: 0 }],
    session: {
      sessionId: id,
      matchId: null,
      phase: 'open',
      mode: '1v1',
      hostId: host,
      version: 1,
      participantCount: 1,
      targetSize: 2,
      closed: false,
      createdAt: 1,
      updatedAt: 1,
      gameSettings: emptyGameSettings(),
    },
    lobby: createLobbySnapshot({
      id,
      mode: '1v1',
      hostId: host,
      entries: [{ playerId: host, displayName: 'Host' }, null],
      targetSize: 2,
    }),
    socketPath: `/parties/session/${id}`,
    sessionAccessToken: null,
  }
}
function setup() {
  const values = new Map<string, unknown>()
  const hints = new Map<string, string>()
  const posts: { path: string; body: unknown }[] = []
  let callback: ((event: SelectedSessionStateChange) => void) | undefined
  const services: MatchServices = {
    get: vi.fn(async <T>(path: string): Promise<T> => {
      if (!values.has(path)) throw new ApiError('Not found', 404)
      return values.get(path) as T
    }) as MatchServices['get'],
    post: vi.fn(async <T>(path: string, body: unknown): Promise<T> => {
      posts.push({ path, body })
      return { session: selected().session } as T
    }) as MatchServices['post'],
    resolveSessionId: vi.fn(async (id: string) => {
      const value = values.get(`resolved:${id}`)
      if (typeof value !== 'string') throw new ApiError('Not found', 404)
      return value
    }),
    connect: vi.fn((_value, change) => {
      callback = change
    }),
    disconnect: vi.fn(),
    readHint: id => hints.get(id) ?? null,
    writeHint: (id, value) => {
      if (value) hints.set(id, value)
      else hints.delete(id)
    },
  }
  const controller = createRoot(dispose => {
    disposers.push(dispose)
    return createMatchController(services)
  })
  return { controller, services, values, hints, posts, event: (event: SelectedSessionStateChange) => callback?.(event) }
}

test('guildless discovery and creation use the bounded API, Normal defaults and a retry-stable create key', async () => {
  const { controller, services, values, posts } = setup()
  await controller.restore('host-1')
  values.set('/api/sessions?limit=25&mode=1v1', { sessions: [selected().session], nextCursor: '1:session-new' })
  values.set('/api/sessions/session-new', selected())
  await controller.discover('1v1')
  flush()
  expect(controller.page().sessions).toHaveLength(1)
  expect(services.get).toHaveBeenCalledWith('/api/sessions?limit=25&mode=1v1')
  await controller.create('1v1', emptyGameSettings())
  flush()
  expect(posts[0]?.path).toBe('/api/sessions')
  expect(posts[0]?.body).toEqual({
    mode: '1v1',
    requestId: expect.any(String),
    gameSettings: expect.objectContaining({ playType: 'normal' }),
  })
  expect(controller.selected()?.session.sessionId).toBe('session-new')
  expect(services.connect).toHaveBeenCalledTimes(1)
  await controller.open('session-new')
  expect(services.connect).toHaveBeenCalledTimes(1)
})

test('joining and starting preserve canonical session identity separately from the persisted match ID', async () => {
  const { controller, values, services, posts, event } = setup()
  await controller.restore('guest-1')
  const joined = selected()
  joined.lobby!.entries[1] = { playerId: 'guest-1', displayName: 'Guest' }
  joined.roster.push({ playerId: 'guest-1', displayName: 'Guest', avatarUrl: null, slotIndex: 1 })
  values.set('/api/sessions/session-new', joined)
  expect(await controller.join('session-new', 1)).toBe(true)
  expect(posts[0]).toEqual({ path: '/api/sessions/session-new/join', body: { targetSlot: 1 } })
  event({
    type: 'session-started',
    lobbyId: 'session-new',
    matchId: 'match-distinct',
    steamLobbyLink: null,
    sessionAccessToken: null,
    mode: '1v1',
  })
  flush()
  expect(controller.selected()?.session).toMatchObject({
    sessionId: 'session-new',
    matchId: 'match-distinct',
    phase: 'draft',
  })
  expect(services.connect).toHaveBeenCalledTimes(1)
  event({
    type: 'session-state',
    snapshot: {
      session: { ...controller.selected()!.session, phase: 'active', version: 2 },
      roster: joined.roster,
    },
  })
  flush()
  expect(controller.selected()?.session.phase).toBe('active')
  values.set('/api/sessions/session-new', {
    ...selected(),
    lobby: null,
    session: { ...selected().session, phase: 'reported', version: 3 },
  })
  await controller.refresh()
  flush()
  expect(controller.selected()?.session.phase).toBe('reported')
})

test('canonical lifecycle frames update version and roster without another read or socket', async () => {
  const { controller, values, services, event } = setup()
  await controller.restore('host-1')
  values.set('/api/sessions/session-new', selected())
  await controller.open('session-new')
  const reads = vi.mocked(services.get).mock.calls.length
  const snapshot = {
    session: {
      ...selected().session,
      matchId: 'match-one',
      phase: 'active' as const,
      version: 8,
      hostId: 'replacement',
    },
    roster: [{ playerId: 'replacement', displayName: 'Replacement', avatarUrl: null, slotIndex: 0 }],
  }
  event({ type: 'session-state', snapshot })
  flush()
  expect(controller.selected()).toMatchObject(snapshot)
  expect(controller.isMember('session-new')).toBe(false)
  event({
    type: 'session-state',
    snapshot: { ...snapshot, session: { ...snapshot.session, version: 7, phase: 'draft' } },
  })
  event({
    type: 'session-started',
    lobbyId: 'session-new',
    matchId: 'match-one',
    mode: '1v1',
    sessionAccessToken: null,
    steamLobbyLink: null,
  })
  flush()
  expect(controller.selected()?.session.phase).toBe('active')
  expect(controller.selected()?.session.version).toBe(8)
  event({ type: 'lobby', lobbyId: 'session-new', snapshot: selected().lobby })
  flush()
  expect(controller.selected()?.lobby).toBeNull()
  expect(controller.selected()?.session.hostId).toBe('replacement')
  const disconnects = vi.mocked(services.disconnect).mock.calls.length
  event({
    type: 'session-state',
    snapshot: { ...snapshot, terminalPending: true, session: { ...snapshot.session, version: 9, phase: 'reported' } },
  })
  flush()
  expect(vi.mocked(services.disconnect).mock.calls.length).toBe(disconnects)
  event({
    type: 'session-state',
    snapshot: { ...snapshot, terminalPending: false, session: { ...snapshot.session, version: 9, phase: 'reported' } },
  })
  flush()
  expect(controller.selected()?.session).toMatchObject({ phase: 'reported', version: 9 })
  expect(services.connect).toHaveBeenCalledTimes(1)
  expect(vi.mocked(services.get).mock.calls.length).toBe(reads)
})

test('a lobby update never replaces canonical session version with the separate lobby revision', async () => {
  const { controller, values, event } = setup()
  await controller.restore('host-1')
  const initial = selected()
  initial.session.version = 5
  values.set('/api/sessions/session-new', initial)
  await controller.open('session-new')
  event({ type: 'lobby', lobbyId: 'session-new', snapshot: { ...initial.lobby!, revision: 100 } })
  flush()
  expect(controller.selected()?.lobby?.revision).toBe(100)
  expect(controller.selected()?.session.version).toBe(5)
  values.set('/api/sessions/session-new', {
    ...initial,
    session: { ...initial.session, version: 6, phase: 'draft' },
    lobby: null,
  })
  await controller.refresh()
  expect(controller.selected()?.session.phase).toBe('draft')
})

test('a live persisted alias resolves once to its canonical selected session', async () => {
  const { controller, services, values } = setup()
  await controller.restore('host-1')
  values.set('resolved:persisted-live', 'canonical-live')
  const value = selected('canonical-live')
  value.session = { ...value.session, matchId: 'persisted-live', phase: 'active' }
  value.lobby = null
  values.set('/api/sessions/canonical-live', value)
  await controller.open('persisted-live')
  flush()
  expect(controller.selected()?.session).toMatchObject({ sessionId: 'canonical-live', matchId: 'persisted-live' })
  expect(services.resolveSessionId).toHaveBeenCalledWith('persisted-live')
  expect(services.connect).toHaveBeenCalledTimes(1)
  await controller.open('persisted-live')
  expect(services.resolveSessionId).toHaveBeenCalledTimes(1)
})

test('a delayed alias resolution cannot select after its route owner leaves', async () => {
  const { controller, services } = setup()
  await controller.restore('host-1')
  const resolving = deferred<string>()
  vi.mocked(services.resolveSessionId).mockReturnValueOnce(resolving.promise)
  let current = true
  const opening = controller.open('persisted-live', { isCurrent: () => current })
  await vi.waitFor(() => expect(services.resolveSessionId).toHaveBeenCalled())
  current = false
  resolving.resolve('canonical-live')
  await opening
  flush()
  expect(controller.selected()).toBeNull()
  expect(services.get).not.toHaveBeenCalledWith('/api/sessions/canonical-live')
  expect(controller.busy()).toBe(false)
})

test('an ambiguous create exposes its original intent and only an explicit retry repeats that immutable body', async () => {
  const { controller, services, values } = setup()
  await controller.restore('host-1')
  values.set('/api/sessions/session-new', selected())
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(services.post).mockRejectedValueOnce(new TypeError('Synthetic network interruption'))
  await controller.create('1v1', emptyGameSettings())
  flush()
  await controller.create('1v1', { ...emptyGameSettings(), playType: 'ranked' })
  expect(services.post).toHaveBeenCalledTimes(1)
  expect(controller.pendingCreate()).toEqual({ mode: '1v1', playType: 'normal', status: 'uncertain' })
  await controller.retryCreate()
  const calls = vi.mocked(services.post).mock.calls
  expect(calls).toHaveLength(2)
  expect(calls[1]?.[1]).toEqual(calls[0]?.[1])
})

test('restoration prefers current account membership over a stale local hint and never trusts stored rosters', async () => {
  const { controller, values, hints, services } = setup()
  hints.set('host-1', 'stale-session')
  values.set('/api/lobby/user/host-1', selected('current-session').lobby)
  values.set('/api/sessions/current-session', selected('current-session'))
  await controller.restore('host-1')
  flush()
  expect(controller.selected()?.session.sessionId).toBe('current-session')
  expect(services.get).not.toHaveBeenCalledWith('/api/sessions/stale-session')
  expect(hints.get('host-1')).toBe('current-session')
})

test('active-match restoration resolves a distinct match ID to its canonical session', async () => {
  const { controller, values } = setup()
  values.set('/api/match/user/host-1', { matchId: 'stored-match' })
  values.set('resolved:stored-match', 'canonical-session')
  values.set('/api/sessions/canonical-session', selected('canonical-session'))
  await controller.restore('host-1')
  flush()
  expect(controller.selected()?.session.sessionId).toBe('canonical-session')
})

test('account replacement while the injected active-match resolver waits never loads the old canonical session', async () => {
  const { controller, values, services } = setup()
  values.set('/api/match/user/host-1', { matchId: 'stored-match' })
  const resolved = deferred<string>()
  const started = deferred<void>()
  vi.mocked(services.resolveSessionId).mockImplementation(async () => {
    started.resolve()
    return resolved.promise
  })
  const restoring = controller.restore('host-1')
  await started.promise
  await controller.restore('host-b')
  resolved.resolve('old-canonical')
  await restoring
  expect(services.get).not.toHaveBeenCalledWith('/api/sessions/old-canonical')
  expect(controller.selected()).toBeNull()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

test.each(['create', 'join'] as const)(
  '%s drops success when account replacement happens after POST but while selection GET is pending',
  async action => {
    const { controller, services } = setup()
    await controller.restore('host-1', 'account-a')
    const reading = deferred<SelectedMatch>()
    const started = deferred<void>()
    vi.mocked(services.get).mockImplementation(async path => {
      if (path === '/api/sessions/session-new') {
        started.resolve()
        return reading.promise as never
      }
      throw new ApiError('Not found', 404)
    })
    const operation =
      action === 'create' ? controller.create('1v1', emptyGameSettings()) : controller.join('session-new')
    await started.promise
    await controller.restore('host-b', 'account-b')
    reading.resolve(selected())
    expect(await operation).toBe(action === 'create' ? null : false)
    expect(controller.selected()).toBeNull()
    expect(services.connect).not.toHaveBeenCalled()
    expect(controller.pendingCreate()).toBeNull()
  },
)

test.each(['create', 'join'] as const)(
  '%s drops success when another session replaces it during selection GET',
  async action => {
    const { controller, services, values } = setup()
    await controller.restore('host-1')
    const reading = deferred<SelectedMatch>()
    const started = deferred<void>()
    const get = services.get
    vi.mocked(services.get).mockImplementation(async path => {
      if (path === '/api/sessions/session-new') {
        started.resolve()
        return reading.promise as never
      }
      if (values.has(path)) return values.get(path) as never
      throw new ApiError('Not found', 404)
    })
    const operation =
      action === 'create' ? controller.create('1v1', emptyGameSettings()) : controller.join('session-new')
    await started.promise
    values.set('/api/sessions/replacement', selected('replacement'))
    await controller.open('replacement')
    reading.resolve(selected())
    expect(await operation).toBe(action === 'create' ? null : false)
    expect(controller.selected()?.session.sessionId).toBe('replacement')
    expect(get).toHaveBeenCalledWith('/api/sessions/replacement')
  },
)

test('a navigation receipt becomes invalid even if ownership changes after create resolves', async () => {
  const { controller, values } = setup()
  await controller.restore('host-1')
  values.set('/api/sessions/session-new', selected())
  const result = await controller.create('1v1', emptyGameSettings())
  expect(result?.isCurrent()).toBe(true)
  values.set('/api/sessions/replacement', selected('replacement'))
  await controller.open('replacement')
  expect(result?.isCurrent()).toBe(false)
})

test.each(['This lobby is closed.', 'This lobby is private.'])('recognizes join refusal: %s', async message => {
  const { controller, services } = setup()
  await controller.restore('host-1')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(services.post).mockRejectedValueOnce(new ApiError(message, 403))
  expect(await controller.join('session-other')).toBe(false)
  expect(controller.failureMessage()).toBe('lobby_join_denied')
})

test('a deterministic Normal-create rejection permits a fresh Ranked request and ID', async () => {
  const { controller, services, values } = setup()
  await controller.restore('host-1')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(services.post).mockRejectedValueOnce(new ApiError('Invalid settings', 400))
  await controller.create('1v1', emptyGameSettings())
  expect(controller.pendingCreate()).toBeNull()
  values.set('/api/sessions/session-new', selected())
  await controller.create('1v1', { ...emptyGameSettings(), playType: 'ranked' })
  const calls = vi
    .mocked(services.post)
    .mock.calls.map(([, body]) => body as { requestId: string; gameSettings: { playType: string } })
  expect(calls.map(body => body.gameSettings.playType)).toEqual(['normal', 'ranked'])
  expect(calls[0]!.requestId).not.toBe(calls[1]!.requestId)
})

test.each([
  ['host-b', 'account-b'],
  ['host-1', 'account-b'],
])('account replacement clears pending same-mode creation: %s / %s', async (nextPlayer, nextAccount) => {
  const { controller, services, values } = setup()
  await controller.restore('host-1', 'account-a')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(services.post).mockRejectedValueOnce(new TypeError('Synthetic interruption'))
  await controller.create('1v1', emptyGameSettings())
  await controller.restore(nextPlayer, nextAccount)
  expect(controller.pendingCreate()).toBeNull()
  values.set('/api/sessions/session-new', selected('session-new', nextPlayer))
  await controller.create('1v1', { ...emptyGameSettings(), playType: 'ranked' })
  const calls = vi
    .mocked(services.post)
    .mock.calls.map(([, body]) => body as { requestId: string; gameSettings: { playType: string } })
  expect(calls[1]!.gameSettings.playType).toBe('ranked')
  expect(calls[0]!.requestId).not.toBe(calls[1]!.requestId)
})

test('a confirmed create followed by a failed read retries only the read, not another POST', async () => {
  const { controller, services, values } = setup()
  await controller.restore('host-1')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await controller.create('1v1', emptyGameSettings())
  expect(controller.pendingCreate()?.status).toBe('created')
  values.set('/api/sessions/session-new', selected())
  expect((await controller.retryCreate())?.sessionId).toBe('session-new')
  expect(services.post).toHaveBeenCalledTimes(1)
})

test('read-only lobby selection is not membership; a later canonical joined roster is', async () => {
  const { controller, values, services } = setup()
  await controller.restore('viewer')
  const lobby = selected('viewed')
  values.set('/api/sessions/viewed', lobby)
  await controller.open('viewed')
  expect(controller.isMember('viewed')).toBe(false)
  expect(services.connect).toHaveBeenCalledTimes(1)
  lobby.lobby!.entries[1] = { playerId: 'viewer', displayName: 'Viewer' }
  lobby.roster.push({ playerId: 'viewer', displayName: 'Viewer', avatarUrl: null, slotIndex: 1 })
  await controller.join('viewed', 1)
  expect(controller.isMember('viewed')).toBe(true)
})

test('explicit spectator voice interest attaches the selected lifecycle feed without granting a roster seat', async () => {
  const { controller, values, services, event } = setup()
  await controller.restore('viewer', 'account-viewer')
  const lobby = selected('viewed')
  values.set('/api/sessions/viewed', lobby)
  await controller.open('viewed')
  expect(services.connect).toHaveBeenCalledTimes(1)
  expect(controller.setVoiceInterest('viewed', true)).toBe(true)
  expect(services.connect).toHaveBeenCalledTimes(1)
  expect(controller.isMember('viewed')).toBe(false)
  event({
    type: 'voice-state',
    voice: {
      sessionId: 'viewed',
      revision: 2,
      phase: 'open',
      venue: { kind: 'native' },
      roomKeys: ['all'],
      canJoin: true,
      canManage: false,
      removed: false,
      cleanupPending: false,
      placement: null,
    },
  })
  flush()
  expect(controller.voice()?.revision).toBe(2)
  event({
    type: 'session-state',
    snapshot: { session: { ...lobby.session, version: 2, phase: 'draft' }, roster: lobby.roster },
  })
  flush()
  expect(controller.selected()?.session.phase).toBe('draft')
  expect(controller.isMember('viewed')).toBe(false)
  expect(services.connect).toHaveBeenCalledTimes(1)
})

test('a joined call keeps its original lifecycle feed until an explicit successful Leave and match choice', async () => {
  const { controller, values, services, event } = setup()
  await controller.restore('viewer', 'account-viewer')
  values.set('/api/sessions/viewed', selected('viewed'))
  values.set('/api/sessions/next', selected('next'))
  await controller.open('viewed')
  controller.setVoiceInterest('viewed', true)
  await controller.open('next')
  flush()
  expect(controller.voiceSelection()).toBe(true)
  expect(controller.selected()?.session.sessionId).toBe('viewed')
  expect(services.get).not.toHaveBeenCalledWith('/api/sessions/next')
  event({
    type: 'session-state',
    snapshot: { ...selected('viewed'), session: { ...selected('viewed').session, version: 3, phase: 'active' } },
  })
  flush()
  expect(controller.selected()?.session.phase).toBe('active')
  expect(services.connect).toHaveBeenCalledTimes(1)
  expect(await controller.confirmVoiceSelection(async () => false)).toBeNull()
  expect(controller.selected()?.session.sessionId).toBe('viewed')
  await controller.confirmVoiceSelection(async () => true)
  expect(controller.selected()?.session.sessionId).toBe('next')
})

test('a delayed Leave response cannot replay a pending match choice for a replacement account', async () => {
  const { controller, values, services } = setup()
  await controller.restore('viewer', 'account-one')
  values.set('/api/sessions/viewed', selected('viewed'))
  values.set('/api/sessions/next', selected('next'))
  await controller.open('viewed')
  controller.setVoiceInterest('viewed', true)
  await controller.open('next')
  const leaving = deferred<boolean>()
  const selecting = controller.confirmVoiceSelection(() => leaving.promise)
  await controller.restore('viewer', 'account-two')
  leaving.resolve(true)
  expect(await selecting).toBeNull()
  expect(controller.selected()).toBeNull()
  expect(services.get).not.toHaveBeenCalledWith('/api/sessions/next')
})

test('Leave and unbinding clear the call pin but retain the selected spectator lifecycle feed', async () => {
  const { controller, values, services } = setup()
  await controller.restore('viewer')
  values.set('/api/sessions/viewed', selected('viewed'))
  await controller.open('viewed')
  controller.setVoiceInterest('viewed', true)
  const disconnects = vi.mocked(services.disconnect).mock.calls.length
  controller.setVoiceInterest('viewed', false)
  expect(vi.mocked(services.disconnect).mock.calls.length).toBe(disconnects)
  controller.setVoiceInterest(null)
  expect(vi.mocked(services.disconnect).mock.calls.length).toBe(disconnects)
  expect(controller.isMember('viewed')).toBe(false)
})

test('terminal canonical state closes even a retained spectator voice feed and cannot be reattached', async () => {
  const { controller, values, services, event } = setup()
  await controller.restore('viewer')
  values.set('/api/sessions/viewed', selected('viewed'))
  await controller.open('viewed')
  controller.setVoiceInterest('viewed', true)
  const disconnects = vi.mocked(services.disconnect).mock.calls.length
  event({
    type: 'session-state',
    snapshot: {
      session: { ...selected('viewed').session, version: 2, phase: 'reported' },
      roster: selected('viewed').roster,
    },
  })
  flush()
  expect(vi.mocked(services.disconnect).mock.calls.length).toBe(disconnects + 1)
  expect(controller.setVoiceInterest('viewed')).toBe(false)
  expect(services.connect).toHaveBeenCalledTimes(1)
})

test('sign-out closes the selected socket and ignores an outstanding selection response', async () => {
  const { controller, services, hints } = setup()
  await controller.restore('host-1')
  let finish!: (value: SelectedMatch) => void
  vi.mocked(services.get).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      }) as never,
  )
  const pending = controller.open('late-session')
  controller.signOut()
  finish(selected('late-session'))
  await pending
  flush()
  expect(controller.selected()).toBeNull()
  expect(hints.has('host-1')).toBe(false)
  expect(services.connect).not.toHaveBeenCalled()
})

test('expired authentication clears connections and asks for explicit sign-in without replaying mutations', async () => {
  const { controller, services, values, hints } = setup()
  await controller.restore('host-1')
  values.set('/api/sessions/session-new', selected())
  await controller.open('session-new')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(services.post).mockRejectedValueOnce(new ApiError('Unauthorized', 401))
  await controller.join('session-other')
  flush()
  expect(controller.signInRequired()).toBe(true)
  expect(controller.selected()).toBeNull()
  expect(hints.size).toBe(0)
  expect(services.post).toHaveBeenCalledTimes(1)
})

test('Ranked fixes use actual seven-player policy, preserve other values and never guess missing hut or map settings', () => {
  const agreement = {
    ...emptyGameSettings(),
    playType: 'ranked' as const,
    values: { hutFrequencyMultiplier: 3, cultureVictory: false, turnTimer: 'custom' },
  }
  expect(fixRankedSettings(agreement, 7).values).toMatchObject({
    hutFrequencyMultiplier: 2,
    cityStateCount: 11,
    mapSize: 'standard',
    cultureVictory: false,
    turnTimer: 'custom',
  })
  expect(fixRankedSettings(emptyGameSettings(), 7).values.hutFrequencyMultiplier).toBeUndefined()
  expect(fixRankedSettings(emptyGameSettings(), 7).values.mapScript).toBeUndefined()
  const redDeath = { ...agreement, ruleset: 'red-death' as const }
  expect(fixRankedSettings(redDeath, 7)).toBe(redDeath)
})

test('a quiet lobby reload shows new lobbies and keeps the list when it fails', async () => {
  const { controller, values } = setup()
  values.set('/api/sessions?limit=25', { sessions: [], nextCursor: null })
  void controller.restore('host-1')
  flush()
  await controller.discover()
  flush()
  const empty = controller.page()
  await controller.refreshLobbies()
  flush()
  expect(controller.page()).toBe(empty)

  values.set('/api/sessions?limit=25', { sessions: [selected().session], nextCursor: null })
  const reload = controller.refreshLobbies()
  flush()
  expect(controller.discovering()).toBe(false)
  await reload
  flush()
  expect(controller.page().sessions).toHaveLength(1)

  values.delete('/api/sessions?limit=25')
  await controller.refreshLobbies()
  flush()
  expect(controller.page().sessions).toHaveLength(1)
  expect(controller.discoveryFailed()).toBe(false)
})

test('the page learns who is signed in only once lobbies can be read, and again after a sign-out', async () => {
  const { controller, values } = setup()
  values.set('/api/sessions?limit=25', { sessions: [selected().session], nextCursor: null })
  await controller.discover()
  flush()
  expect(controller.user()).toBeNull()
  expect(controller.page().sessions).toHaveLength(0)

  void controller.restore('host-1')
  flush()
  expect(controller.user()).toEqual({ playerId: 'host-1', accountId: 'host-1' })
  await controller.discover()
  flush()
  expect(controller.page().sessions).toHaveLength(1)

  controller.signOut()
  flush()
  expect(controller.user()).toBeNull()
})

test('large team discovery refreshes running matches and keeps them through open lobby pagination', async () => {
  const { controller, values } = setup()
  const path = '/api/sessions?limit=25&mode=4v4%2C5v5%2C6v6'
  const running = [{ ...selected('draft').session, phase: 'draft', players: [] }]
  const page = {
    sessions: Array.from({ length: 25 }, (_, i) => selected(String(i)).session),
    nextCursor: '1:old',
    running,
  }
  values.set(`${path}&running=1`, page)
  void controller.restore('host-1')
  flush()
  await controller.discover('4v4', { running: true })
  flush()
  expect(controller.page().running).toEqual(running)
  const first = controller.page()
  values.set(`${path}&running=1`, structuredClone(page))
  await controller.refreshLobbies('4v4', true)
  flush()
  expect(controller.page()).toBe(first)
  values.set(`${path}&cursor=1%3Aold`, { sessions: [selected().session], nextCursor: null })
  await controller.discover('4v4', { more: true, running: true })
  flush()
  expect(controller.page().running).toEqual(running)
  expect(controller.page().sessions).toHaveLength(26)
  const fresh = { sessions: [selected('fresh').session], nextCursor: null, running: [] }
  values.set('/api/sessions?limit=50&mode=4v4%2C5v5%2C6v6&running=1', fresh)
  await controller.refreshLobbies('4v4', true)
  flush()
  expect(controller.page()).toEqual(fresh)
})

test('servers without grouped modes still show open large team lobbies', async () => {
  const { controller, services, values } = setup()
  void controller.restore('host-1')
  flush()
  values.set('/api/sessions?limit=25', {
    sessions: [selected().session, { ...selected('large').session, mode: '6v6' }],
    nextCursor: null,
  })
  vi.mocked(services.get).mockRejectedValueOnce(new ApiError('Unsupported mode', 400))
  await controller.discover('4v4', { running: true })
  flush()
  expect(controller.page().sessions.map(entry => entry.mode)).toEqual(['6v6'])
  expect(controller.page().running).toBeUndefined()
})

test('the newest quiet request wins even when an older one finishes last', async () => {
  const { controller, values } = setup()
  void controller.restore('host-1')
  flush()
  const pending = deferred<unknown>()
  values.set('/api/sessions?limit=25', pending.promise)
  const older = controller.refreshLobbies()
  values.set('/api/sessions?limit=25', { sessions: [selected('new').session], nextCursor: null })
  await controller.refreshLobbies()
  pending.resolve({ sessions: [], nextCursor: null })
  await older
  flush()
  expect(controller.page().sessions[0]?.sessionId).toBe('new')
})
