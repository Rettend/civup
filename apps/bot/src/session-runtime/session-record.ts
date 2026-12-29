import type { LobbyArrangeMarker, LobbyDraftConfig, LobbyState } from '../services/lobby/types.ts'
import type { DraftLifecyclePayload } from './draft-lifecycle-events.ts'
import type { CompetitiveTier, GameMode, QueueEntry } from '@civup/game'
import type { SessionSummary } from '@civup/session'
import { parseGameSettingsAgreement, resolveBanCount } from '@civup/game'

export type SessionId = string
export type SessionPhase = 'open' | 'draft' | 'swap' | 'active' | 'reported' | 'cancelled'

export interface SessionConfig extends LobbyDraftConfig {
  minRole: CompetitiveTier | null
  maxRole: CompetitiveTier | null
}

export interface SessionRosterMember {
  playerId: string
  displayName: string | null
  avatarUrl: string | null
  joinedAt: number
  partyIds?: string[]
  slotIndex: number | null
}

export interface SessionRoster {
  participants: SessionRosterMember[]
  slots: (string | null)[]
}

export interface SessionProjectionState {
  channelId: string | null
  messageId: string | null
  steamLobbyLink: string | null
}

export interface SessionLifecycleSyncState {
  payload: DraftLifecyclePayload
  attempts: number
  nextRetryAt: number
}

export interface SessionProjectionParticipant {
  playerId: string
  team: number | null
  civId: string | null
  placement?: number | null
  ratingBeforeMu?: number | null
  ratingBeforeSigma?: number | null
  ratingAfterMu?: number | null
  ratingAfterSigma?: number | null
}

export type SessionProjectionSyncPayload =
  | {
      type: 'draft-completed'
      payload: Extract<DraftLifecyclePayload, { outcome: 'complete' }>
      participants: SessionProjectionParticipant[]
    }
  | {
      type: 'draft-cancelled'
      payload: Extract<DraftLifecyclePayload, { outcome: 'cancelled' }>
      participants: SessionProjectionParticipant[]
    }

export interface SessionProjectionSyncState {
  payload: SessionProjectionSyncPayload
  attempts: number
  nextRetryAt: number
}

export interface SessionDraftStartSyncState {
  attempts: number
  nextRetryAt: number
}

export type SessionTerminalSyncCommand =
  | {
      type: 'mark-reported'
      matchId: string
      at: number
      reportedById?: string | null
    }
  | {
      type: 'cancel-session'
      matchId: string
      at: number
      actorId?: string | null
      reason?: string
    }

export type SessionTerminalSyncOwner =
  | { type: 'session' }
  | { type: 'match-change'; matchId: string; requestId: string; fingerprint: string; revision: number }

export interface SessionTerminalSyncState {
  command: SessionTerminalSyncCommand
  /** Server-owned identity; absent only on older stored receipts. Never read from command JSON. */
  owner?: SessionTerminalSyncOwner
  attempts: number
  nextRetryAt: number
}

interface BaseSessionRecord {
  scoutingEnabled?: boolean
  creationRequest?: { actorId: string; fingerprint: string; result?: SessionSummary }
  admissionTransfers?: Record<string, { member: SessionRosterMember; hostId: string; removedVersion: number }>
  admissionAcceptances?: Record<string, { playerId: string }>
  id: SessionId
  phase: SessionPhase
  version: number
  hostId: string
  guildId: string | null
  channelId: string | null
  mode: GameMode
  matchId: string | null
  config: SessionConfig
  roster: SessionRoster
  lastArrange: LobbyArrangeMarker | null
  projectionState: SessionProjectionState
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  closedAt: number | null
  draftStartSync?: SessionDraftStartSyncState | null
  lifecycleEventSequence?: number
  lifecycleSync?: SessionLifecycleSyncState | null
  projectionSync?: SessionProjectionSyncState | null
  terminalSync?: SessionTerminalSyncState | null
  matchChangeRevision?: number
  /** Seated players who marked themselves ready in the open lobby. Saved without a version change. */
  readyPlayerIds?: string[]
  readyVersion?: number
}

export interface OpenSessionRecord extends BaseSessionRecord {
  phase: 'open'
  matchId: null
  closedAt: null
}

export interface DraftSessionRecord extends BaseSessionRecord {
  phase: 'draft'
  matchId: string
  frozenAt: number
  closedAt: null
}

export interface SwapSessionRecord extends BaseSessionRecord {
  phase: 'swap'
  matchId: string
  frozenAt: number
  closedAt: null
}

export interface ActiveSessionRecord extends BaseSessionRecord {
  phase: 'active'
  matchId: string
  frozenAt: number
  closedAt: null
}

export interface ReportedSessionRecord extends BaseSessionRecord {
  phase: 'reported'
  frozenAt: number
  closedAt: number
}

export interface CancelledSessionRecord extends BaseSessionRecord {
  phase: 'cancelled'
  frozenAt: number | null
  closedAt: number
}

export type SessionRecord =
  | OpenSessionRecord
  | DraftSessionRecord
  | SwapSessionRecord
  | ActiveSessionRecord
  | ReportedSessionRecord
  | CancelledSessionRecord

/** Marks a seated player ready or not. Returns null when the lobby is not open or the player has no seat. */
export function setSessionPlayerReady(record: SessionRecord, playerId: string, ready: boolean): SessionRecord | null {
  if (record.phase !== 'open' || !record.roster.slots.includes(playerId)) return null
  const current = record.readyPlayerIds ?? []
  if (current.includes(playerId) === ready) return record
  return withReadyPlayerIds(
    record,
    ready ? [...current, playerId] : current.filter(id => id !== playerId),
    (record.readyVersion ?? 0) + 1,
  )
}

/** Readiness belongs to a player throughout one open lobby mode, regardless of seat. */
export function carrySessionReadyPlayers(previous: SessionRecord | null, next: SessionRecord): SessionRecord {
  const sameLobby = previous?.id === next.id
  const before = sameLobby ? (previous.readyPlayerIds ?? []) : []
  const reset = sameLobby && (previous.mode !== next.mode || previous.phase !== next.phase)
  const kept = !reset && next.phase === 'open' ? before.filter(id => next.roster.slots.includes(id)) : []
  const version = (sameLobby ? (previous.readyVersion ?? 0) : 0) + Number(reset || before.length !== kept.length)
  const current = next.readyPlayerIds ?? []
  if (
    (next.readyVersion ?? 0) === version &&
    current.length === kept.length &&
    current.every((playerId, index) => kept[index] === playerId)
  )
    return next
  return withReadyPlayerIds(next, kept, version)
}

export function readSessionReadyPlayerIds(record: SessionRecord): string[] {
  if (record.phase !== 'open') return []
  return (record.readyPlayerIds ?? []).filter(playerId => record.roster.slots.includes(playerId))
}

function withReadyPlayerIds(record: SessionRecord, readyPlayerIds: string[], readyVersion: number): SessionRecord {
  const { readyPlayerIds: _previous, ...rest } = record
  return { ...rest, readyVersion, ...(readyPlayerIds.length ? { readyPlayerIds } : {}) }
}

export function buildOpenSessionRecordFromLobby(
  lobby: LobbyState,
  queueEntries: readonly QueueEntry[] = [],
): OpenSessionRecord {
  const record = buildSessionRecordFromLobby(lobby, queueEntries)
  if (record.phase !== 'open') {
    throw new Error(`Expected open lobby for session creation, got ${record.phase}`)
  }
  return record
}

export function syncSessionRecordFromLobby(
  existing: SessionRecord | null,
  lobby: LobbyState,
  queueEntries: readonly QueueEntry[] = [],
): SessionRecord {
  const next = buildSessionRecordFromLobby(lobby, queueEntries)
  if (!existing) return next
  if (existing.id !== next.id) {
    throw new Error(`Session id mismatch: expected ${existing.id}, got ${next.id}`)
  }
  if (next.version <= existing.version) return existing
  return preserveFrozenSessionState(existing, next)
}

export function buildSessionRecordFromLobby(
  lobby: LobbyState,
  queueEntries: readonly QueueEntry[] = [],
): SessionRecord {
  const phase = mapLobbyStatusToSessionPhase(lobby.status)
  const closedAt =
    phase === 'reported' || phase === 'cancelled' ? Math.max(lobby.updatedAt, lobby.lastActivityAt, 1) : null
  const base = {
    id: lobby.id,
    phase,
    version: lobby.revision,
    hostId: lobby.hostId,
    guildId: lobby.guildId,
    channelId: lobby.channelId,
    mode: lobby.mode,
    matchId: lobby.matchId,
    config: buildSessionConfig(lobby),
    roster: buildSessionRoster(lobby, queueEntries),
    lastArrange: lobby.lastArrange ?? null,
    projectionState: {
      channelId: lobby.channelId,
      messageId: lobby.messageId,
      steamLobbyLink: lobby.steamLobbyLink,
    },
    createdAt: lobby.createdAt,
    updatedAt: lobby.updatedAt,
    lastActivityAt: lobby.lastActivityAt,
    closedAt,
    draftStartSync: null,
    lifecycleEventSequence: 0,
    lifecycleSync: null,
    projectionSync: null,
    terminalSync: null,
  } satisfies BaseSessionRecord

  switch (phase) {
    case 'open':
      return {
        ...base,
        phase,
        matchId: null,
        closedAt: null,
      }
    case 'draft':
      return {
        ...base,
        phase,
        matchId: lobby.matchId ?? lobby.id,
        frozenAt: lobby.updatedAt,
        closedAt: null,
      }
    case 'swap':
    case 'active':
      return {
        ...base,
        phase,
        matchId: lobby.matchId ?? lobby.id,
        frozenAt: lobby.updatedAt,
        closedAt: null,
      }
    case 'reported':
      return {
        ...base,
        phase,
        matchId: lobby.matchId,
        frozenAt: lobby.updatedAt,
        closedAt: closedAt ?? lobby.updatedAt,
      }
    case 'cancelled':
      return {
        ...base,
        phase,
        frozenAt: lobby.matchId ? lobby.updatedAt : null,
        closedAt: closedAt ?? lobby.updatedAt,
      }
  }
}

export function buildSessionConfig(
  lobby: Pick<LobbyState, 'mode' | 'draftConfig' | 'minRole' | 'maxRole'>,
): SessionConfig {
  const settings =
    lobby.draftConfig.gameSettings == null ? null : parseGameSettingsAgreement(lobby.draftConfig.gameSettings)
  if (settings && !settings.ok) throw new Error(settings.error)
  return {
    ...lobby.draftConfig,
    banCount: resolveBanCount(lobby.mode, lobby.draftConfig.banCount),
    ...(settings?.ok ? { gameSettings: settings.value } : {}),
    minRole: lobby.minRole,
    maxRole: lobby.maxRole,
  }
}

export function buildLobbyStateFromSessionRecord(record: SessionRecord, currentLobby: LobbyState): LobbyState {
  return {
    ...currentLobby,
    id: record.id,
    mode: record.mode,
    status: mapSessionPhaseToLobbyStatus(record.phase, currentLobby.status),
    guildId: record.guildId,
    hostId: record.hostId,
    channelId: record.projectionState.channelId,
    messageId: record.projectionState.messageId,
    matchId: record.matchId,
    steamLobbyLink: record.projectionState.steamLobbyLink,
    minRole: record.config.minRole,
    maxRole: record.config.maxRole,
    lastArrange: record.lastArrange,
    lastActivityAt: record.lastActivityAt,
    memberPlayerIds: record.roster.participants.map(member => member.playerId),
    slots: [...record.roster.slots],
    draftConfig: buildLobbyDraftConfigFromSessionConfig(record.config, record.mode),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.version,
  }
}

export function buildLobbyProjectionFromSessionRecord(record: SessionRecord): LobbyState {
  return {
    id: record.id,
    mode: record.mode,
    status: mapSessionPhaseToLobbyStatus(record.phase, 'cancelled'),
    guildId: record.guildId,
    hostId: record.hostId,
    channelId: record.projectionState.channelId,
    messageId: record.projectionState.messageId,
    matchId: record.matchId,
    steamLobbyLink: record.projectionState.steamLobbyLink,
    minRole: record.config.minRole,
    maxRole: record.config.maxRole,
    lastArrange: record.lastArrange,
    lastActivityAt: record.lastActivityAt,
    memberPlayerIds: record.roster.participants.map(member => member.playerId),
    slots: [...record.roster.slots],
    draftConfig: buildLobbyDraftConfigFromSessionConfig(record.config, record.mode),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revision: record.version,
  }
}

export function buildLobbyDraftConfigFromSessionConfig(config: SessionConfig, mode: GameMode): LobbyDraftConfig {
  return {
    ...(config.gameSettings ? { gameSettings: config.gameSettings } : {}),
    banTimerSeconds: config.banTimerSeconds,
    pickTimerSeconds: config.pickTimerSeconds,
    leaderPoolSize: config.leaderPoolSize,
    leaderDataVersion: config.leaderDataVersion,
    mapVoteEnabled: config.mapVoteEnabled,
    banCount: resolveBanCount(mode, config.banCount),
    blindBans: config.blindBans,
    simultaneousPick: config.simultaneousPick,
    permanentAlly: config.redDeath || config.civBlitz ? false : config.permanentAlly !== false,
    redDeath: config.redDeath,
    dealOptionsSize: config.dealOptionsSize,
    civBlitz: config.civBlitz,
    civBlitzOptionCount: config.civBlitzOptionCount,
    civBlitzExcludeBbgExpanded: config.civBlitzExcludeBbgExpanded,
    blindPicks: config.blindPicks,
    randomDraft: config.randomDraft,
    hiddenDraft: config.hiddenDraft,
    duplicateFactions: config.duplicateFactions,
    closed: config.closed === true,
    matchVoice: config.matchVoice === true,
  }
}

export function buildSessionRosterQueueEntries(record: Pick<SessionRecord, 'roster'>): QueueEntry[] {
  return record.roster.participants.map(member => buildQueueEntryFromRosterMember(member))
}

export function buildSessionRosterSlotEntries(record: Pick<SessionRecord, 'roster'>): QueueEntry[] {
  const memberByPlayerId = new Map(record.roster.participants.map(member => [member.playerId, member]))
  const entries: QueueEntry[] = []
  for (const playerId of record.roster.slots) {
    if (!playerId) continue
    const member = memberByPlayerId.get(playerId)
    if (!member) continue
    entries.push(buildQueueEntryFromRosterMember(member))
  }
  return entries
}

export function buildSessionRoster(
  lobby: Pick<LobbyState, 'memberPlayerIds' | 'slots'>,
  queueEntries: readonly QueueEntry[] = [],
): SessionRoster {
  const queueEntryByPlayerId = new Map(queueEntries.map(entry => [entry.playerId, entry]))
  const slotIndexByPlayerId = new Map<string, number>()
  lobby.slots.forEach((playerId, index) => {
    if (playerId && !slotIndexByPlayerId.has(playerId)) slotIndexByPlayerId.set(playerId, index)
  })

  return {
    participants: lobby.memberPlayerIds.map(playerId => {
      const queueEntry = queueEntryByPlayerId.get(playerId)
      const partyIds = queueEntry?.partyIds?.filter(partyId => partyId !== playerId)
      return {
        playerId,
        displayName: queueEntry?.displayName ?? null,
        avatarUrl: queueEntry?.avatarUrl ?? null,
        joinedAt: queueEntry?.joinedAt ?? 0,
        ...(partyIds && partyIds.length > 0 ? { partyIds } : {}),
        slotIndex: slotIndexByPlayerId.get(playerId) ?? null,
      }
    }),
    slots: [...lobby.slots],
  }
}

function mapLobbyStatusToSessionPhase(status: LobbyState['status']): SessionPhase {
  switch (status) {
    case 'open':
      return 'open'
    case 'drafting':
      return 'draft'
    case 'active':
      return 'active'
    case 'completed':
      return 'reported'
    case 'cancelled':
    case 'scrubbed':
      return 'cancelled'
  }
}

function mapSessionPhaseToLobbyStatus(phase: SessionPhase, currentStatus: LobbyState['status']): LobbyState['status'] {
  switch (phase) {
    case 'open':
      return 'open'
    case 'draft':
      return 'drafting'
    case 'swap':
      return 'active'
    case 'active':
      return 'active'
    case 'reported':
      return 'completed'
    case 'cancelled':
      return currentStatus === 'scrubbed' ? 'scrubbed' : 'cancelled'
  }
}

function buildQueueEntryFromRosterMember(member: SessionRosterMember): QueueEntry {
  return {
    playerId: member.playerId,
    displayName: member.displayName ?? member.playerId,
    avatarUrl: member.avatarUrl,
    joinedAt: member.joinedAt,
    ...(member.partyIds && member.partyIds.length > 0 ? { partyIds: member.partyIds } : {}),
  }
}

function preserveFrozenSessionState(existing: SessionRecord, next: SessionRecord): SessionRecord {
  if (existing.phase === 'open' || next.phase === 'open') {
    return { ...next, scoutingEnabled: existing.scoutingEnabled }
  }

  return {
    ...next,
    config: existing.config,
    roster: existing.roster,
    scoutingEnabled: existing.scoutingEnabled,
    matchChangeRevision: existing.matchChangeRevision,
    frozenAt: existing.frozenAt ?? next.frozenAt,
  } as SessionRecord
}
