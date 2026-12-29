import type { RoomRecord } from '../../src/session-runtime/draft-room-domain.ts'
import type { DraftRuntimeEnv } from '../../src/session-runtime/draft-room.ts'
import type { DraftState, MapVotePick, MapVoteSnapshot } from '@civup/game'
import { describe, expect, test } from 'bun:test'
import {
  CIV_BLITZ_CATEGORIES,
  createDraft,
  draftFormatMap,
  getCivBlitzRegistry,
  isDraftError,
  processDraftInput,
  resolveMapVoteWinner,
} from '@civup/game'
import { createRoomRecord, ROOM_RECORD_KEY } from '../../src/session-runtime/draft-room-domain.ts'
import { censorDraftStateForSeat, SessionDraftRuntime } from '../../src/session-runtime/draft-room.ts'
import { EMPTY_STORED_MAP_VOTE_STATE } from '../../src/session-runtime/map-vote-room-state.ts'
import { createFakeSessionWebSocket } from '../helpers/session-runtime.ts'

class TestStorage {
  alarm: number | null = null

  constructor(private room: RoomRecord | null) {}

  async get<T>(key: string): Promise<T | undefined> {
    return key === ROOM_RECORD_KEY && this.room ? (this.room as T) : undefined
  }

  async put(key: string, value: unknown): Promise<void> {
    if (key === ROOM_RECORD_KEY) this.room = value as RoomRecord
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarm = typeof scheduledTime === 'number' ? scheduledTime : scheduledTime.getTime()
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = null
  }
}

class TestSessionDraftRuntime extends SessionDraftRuntime<DraftRuntimeEnv> {
  readonly waitUntilPromises: Promise<unknown>[]
  readonly sleepDelays: number[] = []

  constructor(storage: TestStorage, env: DraftRuntimeEnv = {}, sockets: WebSocket[] = []) {
    const waitUntilPromises: Promise<unknown>[] = []
    super(
      {
        storage,
        waitUntil: (promise: Promise<unknown>) => {
          waitUntilPromises.push(promise)
          void promise.catch(() => {})
        },
        getWebSockets: () => sockets,
      } as unknown as DurableObjectState,
      env,
    )
    this.waitUntilPromises = waitUntilPromises
  }

  initialize(config: RoomRecord['config']) {
    return this.initializeDraftRuntime(config)
  }

  async runAlarm(now: number): Promise<boolean> {
    return await this.handleDraftRuntimeAlarmIfDue(now)
  }

  async readRoom(): Promise<RoomRecord | null> {
    return await this.getRoomRecord()
  }

  debugActionsEnabledForTest(): boolean {
    return this.debugActiveBotActionsEnabled()
  }

  protected override random(): number {
    return 0
  }

  protected override sleep(ms: number): Promise<void> {
    this.sleepDelays.push(ms)
    return Promise.resolve()
  }
}

describe('map voting previews', () => {
  for (const formatId of ['default-2v2-visible-bans', 'default-ffa']) {
    test(`sends live ballots only to teammates in ${formatId}`, async () => {
      const format = draftFormatMap.get(formatId)!
      const seats = Array.from({ length: 4 }, (_, i) => ({
        playerId: `p${i}`,
        displayName: `Player ${i}`,
        team: format.gameMode === 'ffa' ? undefined : i % 2,
      }))
      const civPool = Array.from({ length: 20 }, (_, i) => `leader-${i}`)
      const config = { matchId: 'votes', hostId: 'p0', formatId, seats, civPool, mapVoteEnabled: true }
      const state = createDraft(config.matchId, format, seats, civPool)
      const sockets = [...seats.map(seat => seat.playerId), 'observer'].map(playerId =>
        createFakeSessionWebSocket({
          id: playerId,
          playerId,
          sessionId: config.matchId,
          kind: 'draft',
          connectedAt: 1,
        }),
      )
      const room = createRoomRecord(config, state, {
        ...EMPTY_STORED_MAP_VOTE_STATE,
        enabled: true,
        phase: 'voting',
        endsAt: Date.now() + 90_000,
      })
      const runtime = new TestSessionDraftRuntime(
        new TestStorage(room),
        {},
        sockets.map(socket => socket.connection),
      )
      const select = async (maps: MapVotePick[]) => {
        await runtime.webSocketMessage(
          sockets[0]!.connection,
          JSON.stringify({ type: 'map-vote-selection', selection: { maps }, requestId: 17 }),
        )
        return sockets.map((socket, index) => {
          const message = socket.messages.pop() as { type: string; mapVote: MapVoteSnapshot; mapVoteRequestId?: number }
          expect(message.type).toBe('update')
          expect(message.mapVoteRequestId).toBe(index === 0 ? 17 : undefined)
          return message.mapVote
        })
      }
      const picks: MapVotePick[] = [
        { map: 'pangaea', position: 'east-vs-west' },
        { map: 'lakes', position: 'close-teammates' },
      ]
      const updates = await select(picks)
      expect(updates[0]!.selection?.maps.map(pick => pick.map)).toEqual(['pangaea', 'lakes'])
      expect(updates[0]!.teammatePicks).toBeUndefined()
      expect(updates[2]!.teammatePicks).toEqual(format.gameMode === 'ffa' ? undefined : { 0: picks })
      for (const index of [1, 3, 4]) {
        expect(updates[index]!.teammatePicks).toBeUndefined()
        expect(updates[index]!.selection?.maps ?? []).toEqual([])
        expect(updates[index]!.revealedVotes).toBeNull()
      }
      const changed: MapVotePick[] = [{ map: 'pangaea', position: 'standard' }]
      expect((await select(changed))[2]!.teammatePicks).toEqual(format.gameMode === 'ffa' ? undefined : { 0: changed })
      for (const snapshot of await select([])) expect(snapshot.teammatePicks).toBeUndefined()
      await runtime.webSocketMessage(
        sockets[0]!.connection,
        JSON.stringify({ type: 'map-vote-selection', selection: null, requestId: 18 }),
      )
      expect(sockets[0]!.messages.pop()).toMatchObject({ type: 'error', mapVoteRequestId: 18 })
      expect(sockets.slice(1).every(socket => !socket.messages.length)).toBe(true)
    })
  }
})

describe('draft runtime alarm recovery', () => {
  test('applies custom timers to the configured ban steps and starts at picks with zero bans', async () => {
    for (const banCount of [0, 5]) {
      const runtime = new TestSessionDraftRuntime(new TestStorage(null))
      const room = await runtime.initialize({
        matchId: 'ban-count',
        hostId: 'p1',
        formatId: 'default-2v2-blind-pick',
        seats: Array.from({ length: 4 }, (_, i) => ({
          playerId: `p${i + 1}`,
          displayName: `Player ${i}`,
          team: i % 2,
        })),
        civPool: Array.from({ length: 14 }, (_, i) => `leader-${i}`),
        banCount,
        timerConfig: { banTimerSeconds: 35, pickTimerSeconds: 70 },
      })
      expect(room.state.steps.map(step => [step.action, step.count, step.timer])).toEqual([
        ...(banCount ? [['ban', 5, 35]] : []),
        ['pick', 1, 70],
      ])
    }
  })

  test('changing or resetting timers preserves the ban allowance of rooms created without a ban count', async () => {
    for (const [formatId, banCount] of [
      ['default-ffa', 2],
      ['default-2v2-visible-bans', 4],
      ['default-1v1', 0],
    ] as const) {
      const format = draftFormatMap.get(formatId)!
      const seats = Array.from({ length: format.gameMode === '1v1' ? 2 : 4 }, (_, i) => ({
        playerId: `p${i + 1}`,
        displayName: `Player ${i + 1}`,
        team: format.gameMode === 'ffa' ? undefined : i % 2,
      }))
      const civPool = Array.from({ length: 20 }, (_, i) => `leader-${i}`)
      const config = { matchId: 'legacy-timers', hostId: 'p1', formatId, seats, civPool }
      const state = createDraft(config.matchId, format, seats, civPool, { banCount })
      const storage = new TestStorage(createRoomRecord(config, state, EMPTY_STORED_MAP_VOTE_STATE))
      const socket = createFakeSessionWebSocket({
        id: 'legacy-host',
        sessionId: config.matchId,
        playerId: config.hostId,
        kind: 'draft',
        connectedAt: 1,
      })
      for (const timer of [35, null]) {
        const runtime = new TestSessionDraftRuntime(storage)
        await runtime.webSocketMessage(
          socket.connection,
          JSON.stringify({ type: 'config', banTimerSeconds: timer, pickTimerSeconds: timer }),
        )
        const updated = (await runtime.readRoom())!.state.steps
        expect(updated.filter(step => step.action === 'ban')).toEqual(
          state.steps.filter(step => step.action === 'ban').map(step => ({ ...step, timer: timer ?? step.timer })),
        )
        expect(updated.find(step => step.action === 'pick')?.timer).toBe(
          timer ?? state.steps.find(step => step.action === 'pick')!.timer,
        )
      }
    }
  })

  test('allows a pending map vote, then revalidates its concrete result before drafting', async () => {
    const format = draftFormatMap.get('default-1v1')!
    const seats = [
      { playerId: 'p1', displayName: 'Player One' },
      { playerId: 'p2', displayName: 'Player Two' },
    ]
    const state = createDraft('settings-vote', format, seats, ['civ-1', 'civ-2', 'civ-3', 'civ-4'])
    const config = {
      matchId: state.matchId,
      hostId: 'p1',
      formatId: format.id,
      seats,
      civPool: state.availableCivIds,
      mapVoteEnabled: true,
      gameSettings: {
        schemaVersion: 1 as const,
        policyVersion: 1 as const,
        revision: 1,
        playType: 'ranked' as const,
        ruleset: 'standard' as const,
        values: { mapType: 'random' as const, mapScript: 'random' as const },
      },
    }
    const socket = () =>
      createFakeSessionWebSocket({
        id: 'conn-p1',
        sessionId: state.matchId,
        playerId: 'p1',
        kind: 'draft',
        connectedAt: 1,
      })
    const pending = new TestSessionDraftRuntime(
      new TestStorage(createRoomRecord(config, state, { ...EMPTY_STORED_MAP_VOTE_STATE, enabled: true })),
    )
    await pending.webSocketMessage(socket().connection, JSON.stringify({ type: 'start' }))
    expect((await pending.readRoom())?.mapVote.phase).toBe('voting')
    expect((await pending.readRoom())?.state.status).toBe('waiting')
    await pending.webSocketMessage(
      socket().connection,
      JSON.stringify({
        type: 'map-vote-selection',
        selection: {
          maps: [
            { map: 'lakes', position: 'close-teammates' },
            { map: 'pangaea', position: 'east-vs-west' },
          ],
        },
      }),
    )
    expect((await pending.readRoom())?.mapVote.selections[0]?.maps).toEqual([
      { map: 'lakes', position: 'standard' },
      { map: 'pangaea', position: 'east-vs-west' },
    ])
    const result = resolveMapVoteWinner([{ maps: ['lakes'] }], () => 0)
    for (const mapType of ['standard', 'east-vs-west'] as const) {
      const runtime = new TestSessionDraftRuntime(
        new TestStorage(
          createRoomRecord(config, state, {
            ...EMPTY_STORED_MAP_VOTE_STATE,
            enabled: true,
            phase: 'done',
            result: { ...result, mapType },
          }),
        ),
      )
      const connection = socket()
      await runtime.webSocketMessage(connection.connection, JSON.stringify({ type: 'start' }))
      expect((await runtime.readRoom())?.state.status).toBe(mapType === 'standard' ? 'active' : 'waiting')
      if (mapType === 'east-vs-west') expect(connection.messages.some(message => message.type === 'error')).toBe(true)
    }
  })
  test('censors blind-pick submissions to opponents but not teammates', () => {
    const state: DraftState = {
      matchId: 'blind-pick-censor-test',
      formatId: 'default-2v2-blind-pick',
      currentStepIndex: 0,
      steps: [
        {
          action: 'pick',
          seats: 'all',
          count: 1,
          timer: 60,
          blind: true,
          blindPickRound: 0,
          fallbackPickOrder: [0, 1, 2, 3],
        },
      ],
      seats: [
        { playerId: 'a1', displayName: 'A1', team: 0 },
        { playerId: 'b1', displayName: 'B1', team: 1 },
        { playerId: 'a2', displayName: 'A2', team: 0 },
        { playerId: 'b2', displayName: 'B2', team: 1 },
      ],
      submissions: {
        0: ['civ-a1'],
        1: ['civ-b1'],
        2: ['civ-a2'],
      },
      bans: [],
      picks: [],
      availableCivIds: ['civ-a1', 'civ-b1', 'civ-a2', 'civ-b2'],
      status: 'active',
      cancelReason: null,
      pendingBlindBans: [],
    }

    expect(censorDraftStateForSeat(state, 0).submissions).toEqual({
      0: ['civ-a1'],
      1: ['__blind__'],
      2: ['civ-a2'],
    })
    expect(censorDraftStateForSeat(state, 1).submissions).toEqual({
      0: ['__blind__'],
      1: ['civ-b1'],
      2: ['__blind__'],
    })
    expect(censorDraftStateForSeat(state, -1).submissions).toEqual({
      0: ['__blind__'],
      1: ['__blind__'],
      2: ['__blind__'],
    })
  })

  test('censors pending blind bans to opponents but not teammates', () => {
    const pendingA = { seatIndex: 0, civId: 'civ-a1', stepIndex: 0 }
    const pendingB = { seatIndex: 1, civId: 'civ-b1', stepIndex: 0 }
    const state: DraftState = {
      matchId: 'blind-ban-censor-test',
      formatId: 'default-2v2',
      currentStepIndex: 0,
      steps: [{ action: 'ban', seats: [0, 1], count: 1, timer: 60 }],
      seats: [
        { playerId: 'a1', displayName: 'A1', team: 0 },
        { playerId: 'b1', displayName: 'B1', team: 1 },
        { playerId: 'a2', displayName: 'A2', team: 0 },
        { playerId: 'b2', displayName: 'B2', team: 1 },
      ],
      submissions: {
        0: ['civ-a1'],
        1: ['civ-b1'],
      },
      bans: [],
      picks: [],
      availableCivIds: ['civ-a1', 'civ-b1'],
      status: 'active',
      cancelReason: null,
      pendingBlindBans: [pendingA, pendingB],
    }

    expect(censorDraftStateForSeat(state, 2).submissions).toEqual({
      0: ['civ-a1'],
      1: ['__blind__'],
    })
    expect(censorDraftStateForSeat(state, -1).submissions).toEqual({
      0: ['__blind__'],
      1: ['__blind__'],
    })
    expect(censorDraftStateForSeat(state, 0).pendingBlindBans).toEqual([pendingA])
    expect(censorDraftStateForSeat(state, 2).pendingBlindBans).toEqual([pendingA])
    expect(censorDraftStateForSeat(state, 1).pendingBlindBans).toEqual([pendingB])
    expect(censorDraftStateForSeat(state, -1).pendingBlindBans).toEqual([])
  })

  test('censors CivBlitz submissions to opponents but not teammates', () => {
    const registry = getCivBlitzRegistry()
    const kitA1 = { unit: registry.componentPools.unit[0] ?? 'unit-a1' }
    const kitB1 = { unit: registry.componentPools.unit[1] ?? 'unit-b1' }
    const kitA2 = { unit: registry.componentPools.unit[2] ?? 'unit-a2' }
    const options = {
      civilizationAbility: [],
      leaderAbility: [],
      infrastructure: [],
      unit: [kitA1.unit, kitB1.unit, kitA2.unit],
    }
    const state: DraftState = {
      matchId: 'civblitz-censor-test',
      formatId: 'civblitz-2v2',
      currentStepIndex: 0,
      steps: [
        {
          action: 'pick',
          seats: 'all',
          count: 1,
          timer: 60,
          blind: true,
          blindPickRound: 0,
          civBlitz: true,
          civBlitzCategories: ['unit'],
        },
      ],
      seats: [
        { playerId: 'a1', displayName: 'A1', team: 0 },
        { playerId: 'b1', displayName: 'B1', team: 1 },
        { playerId: 'a2', displayName: 'A2', team: 0 },
        { playerId: 'b2', displayName: 'B2', team: 1 },
      ],
      submissions: {
        0: ['__civblitz__'],
        1: ['__civblitz__'],
        2: ['__civblitz__'],
      },
      bans: [],
      picks: [],
      availableCivIds: [],
      status: 'active',
      cancelReason: null,
      pendingBlindBans: [],
      civBlitz: {
        optionCount: 4,
        excludeBbgExpanded: true,
        componentPools: registry.componentPools,
        optionsBySeat: { 0: options, 1: options, 2: options, 3: options },
        submissions: { 0: kitA1, 1: kitB1, 2: kitA2 },
        lockedKits: {},
        reveal: null,
        conflictBans: [],
        maxRedrafts: 2,
      },
    }

    expect(censorDraftStateForSeat(state, 0).civBlitz?.submissions).toEqual({
      0: kitA1,
      1: { unit: '__blind__' },
      2: kitA2,
    })
    expect(censorDraftStateForSeat(state, 1).civBlitz?.submissions).toEqual({
      0: { unit: '__blind__' },
      1: kitB1,
      2: { unit: '__blind__' },
    })
    expect(censorDraftStateForSeat(state, -1).civBlitz?.submissions).toEqual({
      0: { unit: '__blind__' },
      1: { unit: '__blind__' },
      2: { unit: '__blind__' },
    })
  })

  test('debug active bot timers can use the lobby fill debug flag', () => {
    const runtime = new TestSessionDraftRuntime(new TestStorage(null), { ENABLE_DEBUG_LOBBY_FILL: '1' })

    expect(runtime.debugActionsEnabledForTest()).toBe(true)
  })

  test('debug active bot timers require the lobby fill debug flag', async () => {
    const format = draftFormatMap.get('default-1v1')
    expect(format).toBeDefined()
    if (!format) return

    const seats = [
      { playerId: 'p1', displayName: 'Player One' },
      { playerId: 'bot:p2', displayName: 'Debug Bot' },
    ]
    const state = createDraft('debug-bot-match', format, seats, ['civ-1', 'civ-2', 'civ-3', 'civ-4'])
    const room = createRoomRecord(
      {
        matchId: 'debug-bot-match',
        hostId: 'p1',
        formatId: format.id,
        seats,
        civPool: ['civ-1', 'civ-2', 'civ-3', 'civ-4'],
      },
      state,
      EMPTY_STORED_MAP_VOTE_STATE,
    )
    const runtime = new TestSessionDraftRuntime(new TestStorage(room))
    expect(runtime.debugActionsEnabledForTest()).toBe(false)

    const socket = createFakeSessionWebSocket({
      id: 'conn-p1',
      sessionId: 'debug-bot-match',
      playerId: 'p1',
      kind: 'draft',
      connectedAt: 1,
    })

    await runtime.webSocketMessage(socket.connection, JSON.stringify({ type: 'start' }))

    expect(runtime.waitUntilPromises).toHaveLength(0)
  })

  test('debug active bot timers submit CivBlitz kits after the bot delay', async () => {
    const format = draftFormatMap.get('civblitz-1v1')
    expect(format).toBeDefined()
    if (!format) return

    const seats = [
      { playerId: 'p1', displayName: 'Player One', team: 0 },
      { playerId: 'bot:p2', displayName: 'Debug Bot', team: 1 },
    ]
    const registry = getCivBlitzRegistry('live', { excludeBbgExpanded: true })
    const state = createDraft('debug-civblitz-bot-match', format, seats, ['rome-trajan'], {
      civBlitz: {
        componentPools: registry.componentPools,
        optionCount: 4,
        excludeBbgExpanded: true,
        random: () => 0,
      },
    })
    const room = createRoomRecord(
      {
        matchId: 'debug-civblitz-bot-match',
        hostId: 'p1',
        formatId: format.id,
        seats,
        civPool: ['rome-trajan'],
        civBlitz: true,
        civBlitzOptionCount: 4,
        civBlitzExcludeBbgExpanded: true,
      },
      state,
      EMPTY_STORED_MAP_VOTE_STATE,
    )
    const runtime = new TestSessionDraftRuntime(new TestStorage(room), { ENABLE_DEBUG_LOBBY_FILL: '1' })
    const socket = createFakeSessionWebSocket({
      id: 'conn-p1',
      sessionId: 'debug-civblitz-bot-match',
      playerId: 'p1',
      kind: 'draft',
      connectedAt: 1,
    })

    await runtime.webSocketMessage(socket.connection, JSON.stringify({ type: 'start' }))
    await Promise.all(runtime.waitUntilPromises)

    const nextRoom = await runtime.readRoom()
    const botKit = nextRoom?.state.civBlitz?.submissions[1]
    expect(runtime.sleepDelays).toContain(5_000)
    expect(nextRoom?.state.submissions[1]).toEqual(['__civblitz__'])
    expect(CIV_BLITZ_CATEGORIES.every(category => typeof botKit?.[category] === 'string')).toBe(true)
  })

  test('debug active bots avoid leaders already blind-picked by teammates', async () => {
    const format = draftFormatMap.get('default-2v2-blind-pick')
    expect(format).toBeDefined()
    if (!format) return

    const seats = [
      { playerId: 'a1', displayName: 'A1', team: 0 },
      { playerId: 'b1', displayName: 'B1', team: 1 },
      { playerId: 'bot:a2', displayName: 'Debug Bot', team: 0 },
      { playerId: 'b2', displayName: 'B2', team: 1 },
    ]
    const state: DraftState = {
      ...createDraft('debug-blind-team-pick-match', format, seats, ['civ-1', 'civ-2', 'civ-3']),
      status: 'active',
      currentStepIndex: 1,
      submissions: { 0: ['civ-1'] },
    }
    const room = createRoomRecord(
      {
        matchId: 'debug-blind-team-pick-match',
        hostId: 'a1',
        formatId: format.id,
        seats,
        civPool: ['civ-1', 'civ-2', 'civ-3'],
      },
      state,
      EMPTY_STORED_MAP_VOTE_STATE,
    )
    const runtime = new TestSessionDraftRuntime(new TestStorage(room), { ENABLE_DEBUG_LOBBY_FILL: '1' })

    await (
      runtime as unknown as {
        runDebugActiveBotAction: (stepIndex: number, seatIndex: number, blindBans: boolean) => Promise<void>
      }
    ).runDebugActiveBotAction(1, 2, format.blindBans)

    const nextRoom = await runtime.readRoom()
    expect(nextRoom?.state.submissions[2]).toEqual(['civ-2'])
  })

  test('timeout-cancels active drafts when timeout resolution cannot recover the step', async () => {
    const seats = [
      { playerId: 'p1', displayName: 'Player One' },
      { playerId: 'p2', displayName: 'Player Two' },
    ]
    const format = draftFormatMap.get('red-death-1v1')
    expect(format).toBeDefined()
    if (!format) return

    const started = processDraftInput(createDraft('match-red-death-timeout', format, seats, ['civ-1']), {
      type: 'START',
    })
    expect(isDraftError(started)).toBe(false)
    if (isDraftError(started)) return

    const state: DraftState = {
      ...started.state,
      availableCivIds: [],
      dealtCivIds: ['civ-1'],
    }
    const room = createRoomRecord(
      {
        matchId: 'match-red-death-timeout',
        hostId: 'p1',
        formatId: 'red-death-1v1',
        seats,
        civPool: ['civ-1'],
      },
      state,
      EMPTY_STORED_MAP_VOTE_STATE,
      {
        timerEndsAt: 100,
        alarmStepIndex: state.currentStepIndex,
      },
    )
    const storage = new TestStorage(room)
    const runtime = new TestSessionDraftRuntime(storage)
    const errors: unknown[][] = []
    const originalConsoleError = console.error
    const originalConsoleLog = console.log
    console.error = (...args: unknown[]) => {
      errors.push(args)
    }
    console.log = () => {}

    try {
      const handled = await runtime.runAlarm(200)
      const nextRoom = await runtime.readRoom()

      expect(handled).toBe(true)
      expect(nextRoom?.state.status).toBe('cancelled')
      expect(nextRoom?.state.cancelReason).toBe('timeout')
      expect(nextRoom?.timerEndsAt).toBeNull()
      expect(nextRoom?.alarmStepIndex).toBe(-1)
      expect(storage.alarm).toBeNull()
      expect(errors.some(args => String(args[0]).includes('timeout resolution failed'))).toBe(true)
    } finally {
      console.error = originalConsoleError
      console.log = originalConsoleLog
    }
  })
})
