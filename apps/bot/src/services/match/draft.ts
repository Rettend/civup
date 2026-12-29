import type { DbBatchItem } from '../db/batch.ts'
import type {
  ActivateDraftInput,
  ActivateDraftResult,
  CancelDraftInput,
  CancelDraftResult,
  CreateDraftMatchInput,
} from './types.ts'
import type { Database } from '@civup/db'
import type { DraftDoublePickMetrics, DraftState, GameMode, LeaderDataVersion } from '@civup/game'
import { and, eq, sql } from 'drizzle-orm'
import { matchBans, matches, matchParticipants, players, seasons } from '@civup/db'
import {
  getCivBlitzComponent,
  getDraftBanCount,
  isCivBlitzFormatId,
  isRedDeathFormatId,
  parseGameSettingsAgreement,
  getRankedSettingsStartError,
  validateRankedSettings,
} from '@civup/game'
import { getRankedSeason, RANKED_OFF_SEASON_MESSAGE } from '../season/index.ts'
import { isRankedAgreement } from '../season/policy.ts'
import { draftLeaderData, getGameSettingsFromDraftData } from './draft-data.ts'
import { getPendingResultError } from './held-guard.ts'

const MATCH_PARTICIPANT_INSERT_COLUMN_COUNT = 9
const D1_MAX_SQL_VARIABLES = 100

export class RankedOffSeasonError extends Error {
  constructor() {
    super(RANKED_OFF_SEASON_MESSAGE)
    this.name = 'RankedOffSeasonError'
  }
}

export async function createDraftMatch(db: Database, input: CreateDraftMatchInput): Promise<void> {
  const now = input.startedAt ?? Date.now()
  const settings = input.gameSettings == null ? null : parseGameSettingsAgreement(input.gameSettings)
  if (settings && !settings.ok) throw new Error(settings.error)
  const draftData =
    settings?.ok || input.leaderDataVersion
      ? JSON.stringify({
          gameSettings: settings?.value,
          ...(input.leaderDataVersion ? draftLeaderData(input.leaderDataVersion) : {}),
        })
      : null
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid draft start time.')
  const seasonId = sql<string | null>`(SELECT ${seasons.id} FROM ${seasons}
    WHERE ${seasons.startsAt} <= ${now} AND (${seasons.endsAt} IS NULL OR ${seasons.endsAt} > ${now})
      AND (${seasons.active} = 1 OR ${seasons.endsAt} IS NOT NULL)
    ORDER BY ${seasons.startsAt} DESC LIMIT 1)`

  const ranked = settings?.ok === true && isRankedAgreement(settings.value)
  // One round trip for the reads and one for the writes: each D1 call from the session adds to the draft start delay.
  const [[existingMatch], [existingParticipant], rankedSeason] = await Promise.all([
    db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1),
    db
      .select({ playerId: matchParticipants.playerId })
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, input.matchId))
      .limit(1),
    ranked ? getRankedSeason(db, now) : Promise.resolve(null),
  ])

  // Last line of defense: callers check earlier to give a better answer, but no ranked match may start off-season.
  // Calls without settings only come from older tests and tools; real starts always carry the lobby's settings.
  if (ranked && (!existingMatch || existingMatch.status === 'cancelled') && !rankedSeason) {
    throw new RankedOffSeasonError()
  }

  const writes: DbBatchItem[] = []
  if (!existingMatch) {
    writes.push(
      db.insert(matches).values({
        id: input.matchId,
        gameMode: input.mode,
        status: 'drafting',
        seasonId,
        createdAt: now,
        completedAt: null,
        draftData,
      }),
    )
  } else if (existingMatch.status === 'cancelled') {
    writes.push(
      db.delete(matchBans).where(eq(matchBans.matchId, input.matchId)),
      db.delete(matchParticipants).where(eq(matchParticipants.matchId, input.matchId)),
      db
        .update(matches)
        .set({
          gameMode: input.mode,
          status: 'drafting',
          seasonId,
          draftData,
          createdAt: now,
          completedAt: null,
        })
        .where(eq(matches.id, input.matchId)),
    )
  }

  const uniquePlayers = new Map<string, (typeof input.seats)[number]>()
  for (const seat of input.seats) {
    if (!uniquePlayers.has(seat.playerId)) {
      uniquePlayers.set(seat.playerId, seat)
    }
  }

  for (const seat of uniquePlayers.values()) {
    const updateValues: { displayName: string; avatarUrl?: string } = {
      displayName: seat.displayName,
    }
    if (seat.avatarUrl) updateValues.avatarUrl = seat.avatarUrl

    writes.push(
      db
        .insert(players)
        .values({
          id: seat.playerId,
          displayName: seat.displayName,
          avatarUrl: seat.avatarUrl ?? null,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: players.id,
          set: updateValues,
        }),
    )
  }

  const participantsCleared = existingMatch?.status === 'cancelled'
  if ((participantsCleared || !existingParticipant) && input.seats.length > 0) {
    const participantValues = input.seats.map(seat => ({
      matchId: input.matchId,
      playerId: seat.playerId,
      team: seat.team ?? null,
      civId: null,
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    }))

    for (const chunk of splitValuesForD1InsertLimit(participantValues, MATCH_PARTICIPANT_INSERT_COLUMN_COUNT)) {
      writes.push(db.insert(matchParticipants).values(chunk))
    }
  }

  await runWrites(db, writes)
}

async function runWrites(db: Database, writes: DbBatchItem[]): Promise<void> {
  if (writes.length === 0) return
  const runner = db as { batch?: (queries: [DbBatchItem, ...DbBatchItem[]]) => Promise<unknown> }
  if (typeof runner.batch === 'function') {
    await runner.batch(writes as [DbBatchItem, ...DbBatchItem[]])
    return
  }
  for (const write of writes) await write
}

export function splitValuesForD1InsertLimit<T>(
  values: T[],
  columnCount: number,
  maxVariables: number = D1_MAX_SQL_VARIABLES,
): T[][] {
  if (values.length === 0) return []
  if (!Number.isInteger(columnCount) || columnCount <= 0) return [values]

  const maxRowsPerInsert = Math.max(1, Math.floor(maxVariables / columnCount))
  const chunks: T[][] = []
  for (let index = 0; index < values.length; index += maxRowsPerInsert) {
    chunks.push(values.slice(index, index + maxRowsPerInsert))
  }
  return chunks
}

export async function activateDraftMatch(db: Database, input: ActivateDraftInput): Promise<ActivateDraftResult> {
  const matchId = input.state.matchId

  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)

  if (!match) {
    return { error: `Match **${matchId}** not found.` }
  }

  if (match.status === 'cancelled' || match.status === 'completed') {
    return { error: `Match **${matchId}** cannot be activated (status: ${match.status}).` }
  }

  const rawSettings = input.gameSettings ?? getGameSettingsFromDraftData(match.draftData)
  const settings = rawSettings == null ? null : parseGameSettingsAgreement(rawSettings)
  if (settings && !settings.ok) return { error: settings.error }
  const gameSettings = settings?.ok ? settings.value : undefined
  const settingsError = getRankedSettingsStartError(
    validateRankedSettings({
      agreement: gameSettings,
      mode: match.gameMode as GameMode,
      roster: input.state.seats,
      redDeath: isRedDeathFormatId(input.state.formatId),
      permanentAlly: input.permanentAlly,
      mapVoteResult: input.mapVoteResult,
    }),
  )
  if (gameSettings && settingsError) return { error: settingsError }

  const participantRows = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))

  if (participantRows.length === 0) {
    return { error: `Match **${matchId}** has no participants.` }
  }

  const { leaderDataVersion, bbgBetaVersion } = draftLeaderData(input.leaderDataVersion, match.draftData)
  const civByPlayer = mapCivsFromDraftState(input.state, leaderDataVersion)
  const permanentAlly = isPermanentAllyFfaDraft(match.gameMode as GameMode, input.state, input.permanentAlly)
  const doublePickMetrics = normalizeDoublePickMetrics(input.doublePickMetrics)
  const draftData = JSON.stringify({
    ...(gameSettings ? { gameSettings } : {}),
    completedAt: input.completedAt,
    hostId: input.hostId,
    banCount: getDraftBanCount(input.state),
    leaderDataVersion,
    bbgBetaVersion,
    mapVoteResult: input.mapVoteResult ?? null,
    redDeath: isRedDeathFormatId(input.state.formatId),
    civBlitz: isCivBlitzFormatId(input.state.formatId),
    permanentAlly,
    hiddenDraft: input.hiddenDraft === true,
    ...(doublePickMetrics ? { doublePickMetrics } : {}),
    state: input.state,
  })

  if (match.status === 'active') {
    for (const participant of participantRows) {
      const nextCivId = civByPlayer.get(participant.playerId) ?? null
      if (participant.civId === nextCivId) continue

      await db
        .update(matchParticipants)
        .set({ civId: nextCivId })
        .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.playerId, participant.playerId)))
    }

    await db.update(matches).set({ draftData }).where(eq(matches.id, matchId))

    return {
      alreadyActive: true,
      match: {
        ...match,
        draftData,
      },
      participants: participantRows.map(participant => ({
        ...participant,
        civId: civByPlayer.get(participant.playerId) ?? null,
      })),
    }
  }

  for (const participant of participantRows) {
    await db
      .update(matchParticipants)
      .set({ civId: civByPlayer.get(participant.playerId) ?? null })
      .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.playerId, participant.playerId)))
  }

  await db.delete(matchBans).where(eq(matchBans.matchId, matchId))

  const banRows = input.state.bans
    .map(ban => {
      const seat = input.state.seats[ban.seatIndex]
      if (!seat) return null
      return {
        matchId,
        civId: ban.civId,
        bannedBy: seat.playerId,
        phase: ban.stepIndex,
      }
    })
    .filter(row => row !== null)

  for (const chunk of splitValuesForD1InsertLimit(banRows, 4)) await db.insert(matchBans).values(chunk)

  await db
    .update(matches)
    .set({
      status: 'active',
      draftData,
    })
    .where(eq(matches.id, matchId))

  return {
    alreadyActive: false,
    match: {
      ...match,
      status: 'active',
      draftData,
    },
    participants: participantRows.map(participant => ({
      ...participant,
      civId: civByPlayer.get(participant.playerId) ?? null,
    })),
  }
}

export async function cancelDraftMatch(db: Database, input: CancelDraftInput): Promise<CancelDraftResult> {
  const matchId = input.state.matchId
  if (input.allowActive) {
    const pending = await getPendingResultError(db, matchId)
    if (pending) return pending
  }

  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)

  if (!match) {
    return { error: `Match **${matchId}** not found.` }
  }

  if ((match.status === 'active' && input.allowActive !== true) || match.status === 'completed') {
    return { error: `Match **${matchId}** cannot be cancelled (status: ${match.status}).` }
  }

  const participantRows = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))

  if (participantRows.length === 0) {
    return { error: `Match **${matchId}** has no participants.` }
  }

  if (match.status === 'cancelled') {
    return { match, participants: participantRows }
  }

  const { leaderDataVersion, bbgBetaVersion } = draftLeaderData(input.leaderDataVersion, match.draftData)
  const gameSettings = input.gameSettings ?? getGameSettingsFromDraftData(match.draftData)
  const civByPlayer = mapCivsFromDraftState(input.state, leaderDataVersion)
  const doublePickMetrics = normalizeDoublePickMetrics(input.doublePickMetrics)

  for (const participant of participantRows) {
    await db
      .update(matchParticipants)
      .set({ civId: civByPlayer.get(participant.playerId) ?? null })
      .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.playerId, participant.playerId)))
  }

  await db.delete(matchBans).where(eq(matchBans.matchId, matchId))

  await db
    .update(matches)
    .set({
      status: 'cancelled',
      completedAt: input.cancelledAt,
      draftData: JSON.stringify({
        ...(gameSettings ? { gameSettings } : {}),
        cancelledAt: input.cancelledAt,
        reason: input.reason,
        hostId: input.hostId,
        banCount: getDraftBanCount(input.state),
        leaderDataVersion,
        bbgBetaVersion,
        mapVoteResult: input.mapVoteResult ?? null,
        redDeath: isRedDeathFormatId(input.state.formatId),
        civBlitz: isCivBlitzFormatId(input.state.formatId),
        permanentAlly: isPermanentAllyFfaDraft(match.gameMode as GameMode, input.state, input.permanentAlly),
        hiddenDraft: input.hiddenDraft === true,
        ...(doublePickMetrics ? { doublePickMetrics } : {}),
        state: input.state,
      }),
    })
    .where(eq(matches.id, matchId))

  const [updatedMatch] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)

  const updatedParticipants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))

  return { match: updatedMatch!, participants: updatedParticipants }
}

function isPermanentAllyFfaDraft(gameMode: GameMode, state: DraftState, permanentAlly?: boolean): boolean {
  return gameMode === 'ffa' && !isRedDeathFormatId(state.formatId) && permanentAlly === true
}

function normalizeDoublePickMetrics(metrics: DraftDoublePickMetrics | undefined): DraftDoublePickMetrics | null {
  if (!metrics || metrics.groups <= 0) return null
  return {
    groups: Math.max(0, Math.round(metrics.groups)),
    fallbackStarted: Math.max(0, Math.round(metrics.fallbackStarted)),
    fallbackResolved: Math.max(0, Math.round(metrics.fallbackResolved)),
    bothMissedTimeouts: Math.max(0, Math.round(metrics.bothMissedTimeouts)),
    fallbackTimeouts: Math.max(0, Math.round(metrics.fallbackTimeouts)),
  }
}

function mapCivsFromDraftState(state: DraftState, leaderDataVersion: LeaderDataVersion): Map<string, string | null> {
  const civByPlayer = new Map<string, string | null>()
  const pickBySeat = new Map<number, string>()
  for (const pick of state.picks) {
    if (!pickBySeat.has(pick.seatIndex)) {
      pickBySeat.set(pick.seatIndex, pick.civId)
    }
  }

  const civBlitzLeaderBySeat = new Map<number, string>()
  const civBlitzState = state.civBlitz
  if (civBlitzState) {
    for (const [rawSeatIndex, kit] of Object.entries(civBlitzState.lockedKits)) {
      const seatIndex = Number(rawSeatIndex)
      if (!Number.isInteger(seatIndex)) continue
      const leaderAbilityId = kit.leaderAbility
      if (!leaderAbilityId) continue

      const component = getCivBlitzComponent(leaderAbilityId, leaderDataVersion, {
        excludeBbgExpanded: civBlitzState.excludeBbgExpanded,
      })
      if (component?.category === 'leaderAbility') {
        civBlitzLeaderBySeat.set(seatIndex, component.sourceLeaderId)
      }
    }
  }

  state.seats.forEach((seat, seatIndex) => {
    civByPlayer.set(seat.playerId, civBlitzLeaderBySeat.get(seatIndex) ?? pickBySeat.get(seatIndex) ?? null)
  })

  return civByPlayer
}
