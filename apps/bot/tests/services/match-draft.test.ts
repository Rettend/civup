import type { DraftInput, DraftSeat, DraftState, GameSettingsAgreement } from '@civup/game'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { matchBans, matches, matchParticipants, playerRatingEvents, playerRatings } from '@civup/db'
import {
  betaLeaderDataVersionLabel,
  civBlitz2v2,
  createDraft,
  default2v2,
  defaultFfa,
  draftFormatMap,
  getCivBlitzRegistry,
  isDraftError,
  processDraftInput,
  swapSeatPicks,
} from '@civup/game'
import { getStoredGameModeContext } from '../../src/services/match/draft-data.ts'
import { splitValuesForD1InsertLimit } from '../../src/services/match/draft.ts'
import {
  activateDraftMatch,
  cancelDraftMatch,
  createDraftMatch,
  reportMatch,
  resolveMatchByModerator,
} from '../../src/services/match/index.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'
import { trackSqlite } from '../helpers/tracked-sqlite.ts'

describe('draft match activation', () => {
  test('Normal retains settings through activation, reporting and correction without RP', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    const gameSettings: GameSettingsAgreement = {
      schemaVersion: 1,
      policyVersion: 1,
      revision: 3,
      playType: 'normal',
      ruleset: 'standard',
      values: { speed: 'marathon', barbarians: true },
    }
    const seats = create2v2Seats()
    const options = { allowDirectTerminalWriteForTests: true }
    try {
      await createDraftMatch(db, { matchId: 'normal-settings', mode: '2v2', seats, gameSettings })
      const activated = await activateDraftMatch(db, {
        state: buildCompleted2v2DraftState('normal-settings', seats),
        completedAt: Date.now(),
        hostId: 'p1',
      })
      expect(activated).not.toHaveProperty('error')
      const reported = await reportMatch(
        db,
        kv,
        { matchId: 'normal-settings', reporterId: 'p1', placements: '<@p1>' },
        options,
      )
      expect('error' in reported).toBe(false)
      const corrected = await resolveMatchByModerator(
        db,
        kv,
        { matchId: 'normal-settings', placements: '<@p2>', resolvedAt: Date.now() },
        options,
      )
      expect('error' in corrected).toBe(false)
      const [stored] = await db.select().from(matches).where(eq(matches.id, 'normal-settings'))
      expect(stored?.status).toBe('completed')
      expect(JSON.parse(stored!.draftData!)).not.toHaveProperty('bbgBetaVersion')
      expect(getStoredGameModeContext('2v2', stored?.draftData ?? null)).toMatchObject({
        leaderboardMode: null,
        ranked: false,
        gameSettings,
      })
      expect((await db.select().from(matchParticipants)).find(row => row.playerId === 'p2')?.placement).toBe(1)
      expect(await db.select().from(playerRatingEvents)).toEqual([])
      expect(await db.select().from(playerRatings)).toEqual([])
      expect(getStoredGameModeContext('2v2', null)?.leaderboardMode).toBe('duo')
      expect(getStoredGameModeContext('ffa', JSON.stringify({ redDeath: true }))?.leaderboardMode).toBe('red-death')
    } finally {
      sqlite.close()
    }
  })

  test('a cancelled draft stores the full allowance even before the first visible ban', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      const matchId = 'cancel-visible-bans'
      const seats = create2v2Seats()
      const format = draftFormatMap.get('default-2v2-visible-bans')!
      const pool = Array.from({ length: 14 }, (_, i) => `leader-${i}`)
      const state = createDraft(matchId, format, seats, pool, { banCount: 5 })
      await createDraftMatch(db, { matchId, mode: '2v2', seats })
      const result = await cancelDraftMatch(db, { state, reason: 'cancel', cancelledAt: Date.now(), hostId: 'p1' })
      if ('error' in result) throw new Error(result.error)
      expect(JSON.parse(result.match.draftData!)).toMatchObject({ banCount: 5, state: { bans: [] } })
    } finally {
      sqlite.close()
    }
  })

  test('stores five bans for each of twelve players with their original phase and player', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      const matchId = 'large-ffa'
      const seats = createBigTeamSeats(12).map(({ playerId, displayName }) => ({ playerId, displayName }))
      const pool = Array.from({ length: 72 }, (_, i) => `leader-${i}`)
      let state = createDraft(matchId, defaultFfa, seats, pool, { banCount: 5 })
      state = applyDraftInput(state, { type: 'START' }, true)
      for (const seatIndex of seats.keys()) {
        const civIds = pool.slice(seatIndex * 5, seatIndex * 5 + 5)
        state = applyDraftInput(state, { type: 'BAN', seatIndex, civIds }, true)
      }
      for (const seatIndex of seats.keys())
        state = applyDraftInput(state, { type: 'PICK', seatIndex, civId: pool[60 + seatIndex]! }, true)
      expect(state.status).toBe('complete')
      await createDraftMatch(db, { matchId, mode: 'ffa', seats })
      const result = await activateDraftMatch(db, { state, completedAt: 1_700_000_000_000, hostId: 'p1' })
      expect('error' in result).toBe(false)
      const bans = await db.select().from(matchBans).where(eq(matchBans.matchId, matchId))
      expect(bans).toHaveLength(60)
      for (const seat of seats) expect(bans.filter(b => b.bannedBy === seat.playerId && b.phase === 0)).toHaveLength(5)
    } finally {
      sqlite.close()
    }
  })

  test('activates a drafting match and stores the completed roster', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      const matchId = 'match-draft-activation'
      const seats = create2v2Seats()
      const completedState = buildCompleted2v2DraftState(matchId, seats)

      await createDraftMatch(db, {
        matchId,
        mode: '2v2',
        seats,
        leaderDataVersion: 'beta',
      })
      const [drafting] = await db.select().from(matches).where(eq(matches.id, matchId))
      const initial = JSON.parse(drafting!.draftData!)
      expect(initial.leaderDataVersion).toBe('beta')
      expect(initial.bbgBetaVersion).toBe(betaLeaderDataVersionLabel ?? undefined)

      const result = await activateDraftMatch(db, {
        state: completedState,
        completedAt: 1_700_000_000_000,
        hostId: seats[0]?.playerId ?? 'p1',
      })

      expect('error' in result).toBe(false)
      if ('error' in result) return

      expect(result.alreadyActive).toBe(false)
      expect(result.match.status).toBe('active')
      expect(result.participants).toHaveLength(4)

      const [storedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
      expect(storedMatch?.status).toBe('active')
      const storedDraftData = storedMatch?.draftData
        ? (JSON.parse(storedMatch.draftData) as { leaderDataVersion?: string; bbgBetaVersion?: string })
        : null
      expect(storedDraftData?.leaderDataVersion).toBe('beta')
      expect(storedDraftData?.bbgBetaVersion).toBe(betaLeaderDataVersionLabel ?? undefined)

      const storedBans = await db.select().from(matchBans).where(eq(matchBans.matchId, matchId))
      expect(storedBans.length).toBeGreaterThan(0)
    } finally {
      sqlite.close()
    }
  })

  test('cancelling an older beta keeps the original release', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      const matchId = 'older-beta'
      const seats = create2v2Seats()
      const version = { leaderDataVersion: 'beta', bbgBetaVersion: '7.4.0' }
      await createDraftMatch(db, { matchId, mode: '2v2', seats })
      await db
        .update(matches)
        .set({ draftData: JSON.stringify(version) })
        .where(eq(matches.id, matchId))
      const result = await cancelDraftMatch(db, {
        state: buildCompleted2v2DraftState(matchId, seats),
        reason: 'cancel',
        hostId: 'p1',
        cancelledAt: Date.now(),
      })
      if ('error' in result) throw new Error(result.error)
      expect(JSON.parse(result.match.draftData!)).toMatchObject(version)
    } finally {
      sqlite.close()
    }
  })

  test('stores double-pick metrics in draft data when provided', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      const matchId = 'match-draft-double-pick-metrics'
      const seats = create2v2Seats()
      const completedState = buildCompleted2v2DraftState(matchId, seats)

      await createDraftMatch(db, {
        matchId,
        mode: '2v2',
        seats,
      })

      const metrics = {
        groups: 1,
        fallbackStarted: 1,
        fallbackResolved: 1,
        bothMissedTimeouts: 0,
        fallbackTimeouts: 0,
      }
      const result = await activateDraftMatch(db, {
        state: completedState,
        completedAt: 1_700_000_000_000,
        hostId: seats[0]?.playerId ?? 'p1',
        doublePickMetrics: metrics,
      })

      expect('error' in result).toBe(false)
      if ('error' in result) return

      const [storedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
      const storedDraftData = storedMatch?.draftData
        ? (JSON.parse(storedMatch.draftData) as { doublePickMetrics?: typeof metrics })
        : null

      expect(storedDraftData?.doublePickMetrics).toEqual(metrics)
    } finally {
      sqlite.close()
    }
  })

  test.each(['live', 'beta'] as const)('stores %s CivBlitz source leaders', async leaderDataVersion => {
    const { db, sqlite } = await createTestDatabase()

    try {
      const matchId = 'match-draft-civblitz-leaders'
      const seats = create2v2Seats()
      const registry = getCivBlitzRegistry(leaderDataVersion)
      const leaderAbilityComponents = registry.components
        .filter(component => component.category === 'leaderAbility')
        .slice(0, seats.length)
      const lockedKits: NonNullable<DraftState['civBlitz']>['lockedKits'] = {}
      expect(leaderAbilityComponents).toHaveLength(seats.length)

      leaderAbilityComponents.forEach((component, index) => {
        lockedKits[index] = { leaderAbility: component.id }
      })

      await createDraftMatch(db, {
        matchId,
        mode: '2v2',
        seats,
      })

      const result = await activateDraftMatch(db, {
        state: {
          matchId,
          formatId: civBlitz2v2.id,
          seats,
          steps: civBlitz2v2.getSteps(seats.length),
          currentStepIndex: 0,
          submissions: {},
          bans: [],
          picks: [],
          availableCivIds: [],
          civBlitz: {
            optionCount: 4,
            excludeBbgExpanded: true,
            componentPools: registry.componentPools,
            optionsBySeat: {},
            submissions: {},
            lockedKits,
            reveal: null,
            conflictBans: [],
            maxRedrafts: 1,
          },
          status: 'complete',
          cancelReason: null,
          pendingBlindBans: [],
        },
        completedAt: 1_700_000_000_000,
        hostId: seats[0]?.playerId ?? 'p1',
        leaderDataVersion,
      })

      expect('error' in result).toBe(false)
      if ('error' in result) return

      const expectedLeaderByPlayer = new Map(
        leaderAbilityComponents.map((component, index) => [seats[index]!.playerId, component.sourceLeaderId]),
      )
      const civByPlayer = new Map(result.participants.map(participant => [participant.playerId, participant.civId]))
      for (const seat of seats) {
        expect(civByPlayer.get(seat.playerId)).toBe(expectedLeaderByPlayer.get(seat.playerId))
      }

      const storedParticipants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
      const storedCivByPlayer = new Map(
        storedParticipants.map(participant => [participant.playerId, participant.civId]),
      )
      for (const seat of seats) {
        expect(storedCivByPlayer.get(seat.playerId)).toBe(expectedLeaderByPlayer.get(seat.playerId))
      }

      const [storedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
      const storedDraftData = storedMatch?.draftData
        ? (JSON.parse(storedMatch.draftData) as { civBlitz?: boolean })
        : null
      expect(storedDraftData).toMatchObject({ civBlitz: true, leaderDataVersion })
    } finally {
      sqlite.close()
    }
  })

  test('re-syncs an active match after a swap without rewriting the whole draft', async () => {
    const { db, sqlite } = await createTestDatabase()
    const sqlTracker = trackSqlite(sqlite)

    try {
      const matchId = 'match-draft-sync'
      const seats = create2v2Seats()
      const completedState = buildCompleted2v2DraftState(matchId, seats)

      await createDraftMatch(db, {
        matchId,
        mode: '2v2',
        seats,
      })

      const activated = await activateDraftMatch(db, {
        state: completedState,
        completedAt: 1_700_000_000_000,
        hostId: seats[0]?.playerId ?? 'p1',
      })
      if ('error' in activated) throw new Error(activated.error)
      const bansBeforeSync = await db.select().from(matchBans).where(eq(matchBans.matchId, matchId))

      const swappedPicks = swapSeatPicks(completedState, 0, 2)
      if ('error' in swappedPicks) throw new Error(swappedPicks.error)

      sqlTracker.reset()

      const synced = await activateDraftMatch(db, {
        state: {
          ...completedState,
          picks: swappedPicks,
        },
        completedAt: 1_700_000_005_000,
        hostId: seats[0]?.playerId ?? 'p1',
      })

      expect('error' in synced).toBe(false)
      if ('error' in synced) return

      expect(synced.alreadyActive).toBe(true)
      expect(sqlTracker.counts.rowsWritten).toBe(3)

      const storedParticipants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
      const bansAfterSync = await db.select().from(matchBans).where(eq(matchBans.matchId, matchId))
      const civByPlayer = new Map(storedParticipants.map(participant => [participant.playerId, participant.civId]))

      expect(bansAfterSync).toEqual(bansBeforeSync)
      expect(civByPlayer.get('p1')).toBe(completedState.picks.find(pick => pick.seatIndex === 2)?.civId ?? null)
      expect(civByPlayer.get('p3')).toBe(completedState.picks.find(pick => pick.seatIndex === 0)?.civId ?? null)
      expect(civByPlayer.get('p2')).toBe(completedState.picks.find(pick => pick.seatIndex === 1)?.civId ?? null)
      expect(civByPlayer.get('p4')).toBe(completedState.picks.find(pick => pick.seatIndex === 3)?.civId ?? null)

      const [storedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
      const storedDraftData = storedMatch?.draftData
        ? (JSON.parse(storedMatch.draftData) as { state?: { picks?: DraftState['picks'] } })
        : null
      expect(storedDraftData?.state?.picks).toEqual(swappedPicks)
    } finally {
      sqlTracker.restore()
      sqlite.close()
    }
  })

  test('splits 12 participant inserts to stay under the D1 variable limit', () => {
    const chunks = splitValuesForD1InsertLimit(
      Array.from({ length: 12 }, (_value, index) => index),
      9,
    )

    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toHaveLength(11)
    expect(chunks[1]).toHaveLength(1)
  })

  test('restarts a cancelled session match with the new draft roster', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      const matchId = 'match-draft-restart-cancelled'
      await createDraftMatch(db, {
        matchId,
        mode: '1v1',
        seats: [
          { playerId: 'p1', displayName: 'P1' },
          { playerId: 'p2', displayName: 'P2' },
        ],
      })
      await db
        .update(matches)
        .set({
          status: 'cancelled',
          completedAt: 1_700_000_000_000,
          draftData: '{"old":true}',
        })
        .where(eq(matches.id, matchId))
      await db.update(matchParticipants).set({ civId: 'old-civ' }).where(eq(matchParticipants.matchId, matchId))
      await db.insert(matchBans).values({
        matchId,
        civId: 'old-ban',
        bannedBy: 'p1',
        phase: 0,
      })

      await createDraftMatch(db, {
        matchId,
        mode: '1v1',
        seats: [
          { playerId: 'p2', displayName: 'P2' },
          { playerId: 'p3', displayName: 'P3' },
        ],
      })

      const [storedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
      const storedParticipants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
      const storedBans = await db.select().from(matchBans).where(eq(matchBans.matchId, matchId))

      expect(storedMatch).toMatchObject({
        status: 'drafting',
        completedAt: null,
        draftData: null,
      })
      expect(storedParticipants.map(participant => participant.playerId).sort()).toEqual(['p2', 'p3'])
      expect(storedParticipants.every(participant => participant.civId == null)).toBe(true)
      expect(storedBans).toEqual([])
    } finally {
      sqlite.close()
    }
  })

  test('creates a 6v6 draft match', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      const matchId = 'match-draft-6v6'
      const seats = createBigTeamSeats(12)

      await createDraftMatch(db, {
        matchId,
        mode: '6v6',
        seats,
      })

      const storedParticipants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))

      expect(storedParticipants).toHaveLength(12)
      expect(storedParticipants.filter(participant => participant.team === 0)).toHaveLength(6)
      expect(storedParticipants.filter(participant => participant.team === 1)).toHaveLength(6)
    } finally {
      sqlite.close()
    }
  })
})

function create2v2Seats(): DraftSeat[] {
  return [
    { playerId: 'p1', displayName: 'P1', team: 0 },
    { playerId: 'p2', displayName: 'P2', team: 1 },
    { playerId: 'p3', displayName: 'P3', team: 0 },
    { playerId: 'p4', displayName: 'P4', team: 1 },
  ]
}

function createBigTeamSeats(playerCount: 10 | 12): DraftSeat[] {
  const playersPerTeam = playerCount / 2
  const seats: DraftSeat[] = []

  for (let index = 0; index < playerCount; index++) {
    seats.push({
      playerId: `p${index + 1}`,
      displayName: `P${index + 1}`,
      team: index < playersPerTeam ? 0 : 1,
    })
  }

  return seats
}

function createTestCivPool(): string[] {
  return Array.from({ length: 24 }, (_value, index) => `civ-${index + 1}`)
}

function buildCompleted2v2DraftState(matchId: string, seats: DraftSeat[]): DraftState {
  let state = createDraft(matchId, default2v2, seats, createTestCivPool())
  state = applyDraftInput(state, { type: 'START' }, default2v2.blindBans)

  while (state.status !== 'complete') {
    const step = state.steps[state.currentStepIndex]
    if (!step) throw new Error('Expected an active draft step')

    const activeSeatIndices =
      step.seats === 'all' ? Array.from({ length: state.seats.length }, (_value, index) => index) : [...step.seats]

    if (step.action === 'ban') {
      const reserved = new Set<string>()
      for (const seatIndex of activeSeatIndices) {
        if (state.submissions[seatIndex]) continue
        const civIds = pickAvailableCivs(state.availableCivIds, step.count, reserved)
        for (const civId of civIds) reserved.add(civId)
        state = applyDraftInput(state, { type: 'BAN', seatIndex, civIds }, default2v2.blindBans)
      }
      continue
    }

    const currentStepIndex = state.currentStepIndex
    for (const seatIndex of activeSeatIndices) {
      const picksMade = state.submissions[seatIndex]?.length ?? 0
      if (picksMade >= step.count) continue

      const alreadyChosen = new Set(Object.values(state.submissions).flat())
      const [civId] = pickAvailableCivs(state.availableCivIds, 1, alreadyChosen)
      if (!civId) throw new Error('Expected an available civ for the next pick')

      state = applyDraftInput(state, { type: 'PICK', seatIndex, civId }, default2v2.blindBans)
      if (state.status === 'complete' || state.currentStepIndex !== currentStepIndex) break
    }
  }

  return state
}

function applyDraftInput(state: DraftState, input: DraftInput, blindBans: boolean): DraftState {
  const result = processDraftInput(state, input, blindBans)
  if (isDraftError(result)) throw new Error(result.error)
  return result.state
}

function pickAvailableCivs(availableCivIds: string[], count: number, blocked: Set<string>): string[] {
  const picked: string[] = []

  for (const civId of availableCivIds) {
    if (blocked.has(civId)) continue
    picked.push(civId)
    if (picked.length >= count) return picked
  }

  throw new Error(`Expected ${count} available civs, found ${picked.length}`)
}
