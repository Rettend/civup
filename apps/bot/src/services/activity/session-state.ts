import type { SessionConfig, SessionPhase, SessionRecord, SessionRoster } from '../../session-runtime/session-record.ts'
import type { LeaderboardModeSnapshot } from '../leaderboard/snapshot.ts'
import type { LobbyArrangeMarker } from '../lobby/types.ts'
import type { TournamentLobbySnapshot } from '../tournament/index.ts'
import type { Database } from '@civup/db'
import type { CompetitiveTier, GameMode, LeaderboardMode } from '@civup/game'
import type { PlacementForecast, PublicRatingCalibration, RatingPolicy, RatingSkill } from '@civup/rating'
import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { sessionDirectory, sessionDirectoryMembers } from '@civup/db'
import {
  GAME_MODES,
  parseGameSettingsAgreement,
  resolveBanCount,
  slotToTeamIndex,
  startPlayerCountOptions,
  toBalanceLeaderboardMode,
} from '@civup/game'
import { createRating, PUBLIC_RATING_BANDS, PUBLIC_RATING_START } from '@civup/rating'
import { getServerDraftTimerDefaults } from '../config/index.ts'
import { buildLeaderboardRankByPlayer } from '../leaderboard/rank.ts'
import { getSharedLeaderboardModeSnapshot } from '../leaderboard/snapshot.ts'
import { buildLobbyRankSnapshot } from '../lobby/rank.ts'
import { loadPlayerRankAssignments } from '../ranked/player-ranks.ts'
import { getRankedSeason } from '../season/index.ts'
import { buildTournamentLobbySnapshot } from '../tournament/index.ts'

const LEADERBOARD_RANK_CACHE_MAX_ENTRIES = 16
const leaderboardRankCache = new Map<string, Map<string, number>>()

export interface ActivityOverviewOptionSnapshot {
  kind: 'lobby' | 'match'
  id: string
  lobbyId: string
  matchId: string | null
  channelId: string | null
  mode: GameMode
  status: 'open' | 'closed' | 'drafting' | 'completed'
  reported?: boolean
  participantCount: number
  targetSize: number
  redDeath: boolean
  civBlitz: boolean
  hostId: string
  memberPlayerIds: string[]
  players?: ActivityOverviewPlayerSnapshot[]
  updatedAt: number
}

export interface ActivityOverviewPlayerSnapshot {
  playerId: string
  displayName: string
  avatarUrl?: string | null
  team?: number | null
}

export interface ActivityOverviewSnapshot {
  channelId: string
  options: ActivityOverviewOptionSnapshot[]
}

export interface LobbySnapshot {
  id: string
  revision: number
  mode: string
  hostId: string
  status: string
  steamLobbyLink: string | null
  minRole: SessionConfig['minRole']
  maxRole: SessionConfig['maxRole']
  lobbyRank?: {
    tier: CompetitiveTier
    leaderPoolSize: number | null
  } | null
  lastArrange: LobbyArrangeMarker | null
  memberPlayerIds: string[]
  entries: ({
    playerId: string
    displayName: string
    avatarUrl?: string | null
    balanceRating?: {
      mu: number
      sigma: number
      gamesPlayed: number
      wins?: number
      rank?: number | null
      ratingSystem: 'rp'
      publicRating: number | null
      /** Overall skill for win chance. Missing for new players. */
      skill?: RatingSkill
      seasonGames?: number
      seasonWins?: number
      seasonNumber?: number
      pastRanks?: Array<{ seasonNumber: number; tier: CompetitiveTier; label?: string; division?: number }>
      /** The role this mode's rating alone gives. Null when it gives none yet; absent when unknown. */
      modeRank?: { tier: CompetitiveTier; division?: number } | null
    }
    rankedRole?: {
      label?: string
      division?: number
      overallRating?: number | null
      tier: CompetitiveTier
      sourceMode: LeaderboardMode | null
    } | null
  } | null)[]
  placement?: PlacementForecast
  /** The lobby ladder's rating rules. The RP part is left out while RP is hidden. */
  ratingRules?: {
    ratingPolicy: RatingPolicy
    publicRating?: { formulaVersion: string; offset: number; calibration: PublicRatingCalibration }
  }
  minPlayers: number
  targetSize: number
  draftConfig: Omit<SessionConfig, 'minRole' | 'maxRole'>
  tournament?: TournamentLobbySnapshot | null
  /** False between seasons, when lobbies can only be normal games. */
  rankedAvailable?: boolean
  repeatDraft?: RepeatDraftSnapshot | null
  serverDefaults: {
    banTimerSeconds: number | null
    pickTimerSeconds: number | null
  }
}

export interface RepeatDraftSnapshot {
  kind: 'resume' | 'complete'
  matchId: string
}

export interface ActivitySessionDirectoryEntry {
  sessionId: string
  phase: SessionPhase
  mode: GameMode
  guildId: string | null
  channelId: string | null
  hostId: string
  messageId: string | null
  matchId: string | null
  steamLobbyLink: string | null
  version: number
  roster: SessionRoster
  config: SessionConfig
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  closedAt: number | null
}

type ActivityDirectoryRow = typeof sessionDirectory.$inferSelect

const ACTIVITY_DIRECTORY_PHASES = ['open', 'draft', 'swap', 'active'] as const
const ACTIVITY_TARGET_PHASES = ['open', 'draft', 'swap', 'active', 'reported'] as const
const LIVE_ACTIVITY_OVERVIEW_STATUSES = new Set<string>(['open', 'closed', 'drafting', 'completed', 'active'])

export async function buildActivityOverviewSnapshotFromDirectory(
  db: Database,
  channelId: string,
  options: { guildId?: string | null } = {},
): Promise<ActivityOverviewSnapshot | null> {
  const sessions = await getActivitySessionsByChannel(db, channelId, options)
  const snapshotOptions = sessions
    .flatMap(session => buildActivityOverviewOptions(session))
    .sort(compareActivityOverviewOptions)

  if (snapshotOptions.length === 0) return null
  return { channelId, options: snapshotOptions }
}

export function mergeActivityOverviewSnapshotForSessionUpdate(
  current: ActivityOverviewSnapshot | null,
  record: SessionRecord,
): ActivityOverviewSnapshot | null {
  const channelId = record.projectionState.channelId
  if (!channelId) return current
  const options = [
    ...(current?.channelId === channelId ? current.options : []).filter(
      option => option.lobbyId !== record.id && LIVE_ACTIVITY_OVERVIEW_STATUSES.has(option.status),
    ),
    ...(isLiveActivityOverviewPhase(record.phase) ? buildActivityOverviewOptionsFromSessionRecord(record) : []),
  ].sort(compareActivityOverviewOptions)

  return options.length > 0 ? { channelId, options } : null
}

export async function getActivitySessionsByChannel(
  db: Database,
  channelId: string,
  options: { guildId?: string | null } = {},
): Promise<ActivitySessionDirectoryEntry[]> {
  const conditions = [
    eq(sessionDirectory.channelId, channelId),
    inArray(sessionDirectory.phase, [...ACTIVITY_DIRECTORY_PHASES]),
  ]
  if (options.guildId) conditions.push(eq(sessionDirectory.guildId, options.guildId))
  // No ORDER BY: it makes SQLite walk the channel's whole history instead of using the phase index.
  const rows = await db
    .select()
    .from(sessionDirectory)
    .where(and(...conditions))

  return rows.sort(compareActivityDirectoryRowsByUpdatedAtDesc).flatMap(parseActivitySessionDirectoryEntry)
}

function compareActivityDirectoryRowsByUpdatedAtDesc(left: ActivityDirectoryRow, right: ActivityDirectoryRow): number {
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  return left.sessionId.localeCompare(right.sessionId)
}

function isLiveActivityOverviewPhase(phase: SessionRecord['phase']): boolean {
  return phase === 'open' || phase === 'draft' || phase === 'swap' || phase === 'active'
}

export async function getActivitySessionById(
  db: Database,
  sessionId: string,
): Promise<ActivitySessionDirectoryEntry | null> {
  const [row] = await db
    .select()
    .from(sessionDirectory)
    .where(and(eq(sessionDirectory.sessionId, sessionId), inArray(sessionDirectory.phase, [...ACTIVITY_TARGET_PHASES])))
    .limit(1)

  return row ? (parseActivitySessionDirectoryEntry(row)[0] ?? null) : null
}

export async function getActivitySessionByStableId(
  db: Database,
  sessionId: string,
): Promise<ActivitySessionDirectoryEntry | null> {
  const [row] = await db.select().from(sessionDirectory).where(eq(sessionDirectory.sessionId, sessionId)).limit(1)
  return row ? (parseActivitySessionDirectoryEntry(row)[0] ?? null) : null
}

export async function getOpenActivitySessionsForUser(
  db: Database,
  playerId: string,
): Promise<ActivitySessionDirectoryEntry[]> {
  const rows = await db
    .select({ session: sessionDirectory })
    .from(sessionDirectoryMembers)
    .innerJoin(sessionDirectory, eq(sessionDirectory.sessionId, sessionDirectoryMembers.sessionId))
    .where(
      and(
        eq(sessionDirectoryMembers.playerId, playerId),
        isNull(sessionDirectoryMembers.leftAt),
        inArray(sessionDirectory.phase, ['open', 'draft', 'swap', 'active']),
      ),
    )
    .orderBy(desc(sessionDirectory.updatedAt))

  return rows.flatMap(row => parseActivitySessionDirectoryEntry(row.session))
}

export function buildActivityOverviewOptions(session: ActivitySessionDirectoryEntry): ActivityOverviewOptionSnapshot[] {
  const status = mapSessionPhaseToActivityStatus(session.phase, session.config.closed === true)
  if (!status) return []
  const matchId = session.phase === 'open' ? null : (session.matchId ?? session.sessionId)
  const id = session.phase === 'open' ? session.sessionId : (matchId ?? session.sessionId)

  return [
    {
      kind: session.phase === 'open' ? 'lobby' : 'match',
      id,
      lobbyId: session.sessionId,
      matchId,
      channelId: session.channelId,
      mode: session.mode,
      status,
      reported: session.phase === 'reported',
      participantCount: countFilledSlots(session.roster.slots),
      targetSize: session.roster.slots.length,
      redDeath: session.config.redDeath,
      civBlitz: session.config.civBlitz,
      hostId: session.hostId,
      memberPlayerIds: session.roster.participants.map(member => member.playerId),
      players: buildActivityOverviewPlayers(session.mode, session.roster),
      updatedAt: session.updatedAt,
    },
  ]
}

export function buildActivityOverviewOptionsFromSessionRecord(record: SessionRecord): ActivityOverviewOptionSnapshot[] {
  const status = mapSessionPhaseToActivityStatus(record.phase, record.config.closed === true)
  if (!status) return []

  const matchId = record.phase === 'open' ? null : (record.matchId ?? record.id)
  const id = record.phase === 'open' ? record.id : (matchId ?? record.id)
  return [
    {
      kind: record.phase === 'open' ? 'lobby' : 'match',
      id,
      lobbyId: record.id,
      matchId,
      channelId: record.projectionState.channelId,
      mode: record.mode,
      status,
      reported: record.phase === 'reported',
      participantCount: countFilledSlots(record.roster.slots),
      targetSize: record.roster.slots.length,
      redDeath: record.config.redDeath,
      civBlitz: record.config.civBlitz,
      hostId: record.hostId,
      memberPlayerIds: record.roster.participants.map(member => member.playerId),
      players: buildActivityOverviewPlayers(record.mode, record.roster),
      updatedAt: record.updatedAt,
    },
  ]
}

function buildActivityOverviewPlayers(mode: GameMode, roster: SessionRoster): ActivityOverviewPlayerSnapshot[] {
  const memberByPlayerId = new Map(roster.participants.map(member => [member.playerId, member]))
  const players: ActivityOverviewPlayerSnapshot[] = []
  const seen = new Set<string>()

  for (let slotIndex = 0; slotIndex < roster.slots.length; slotIndex += 1) {
    const playerId = roster.slots[slotIndex]
    if (!playerId || seen.has(playerId)) continue
    const member = memberByPlayerId.get(playerId)
    seen.add(playerId)
    players.push({
      playerId,
      displayName: member?.displayName ?? playerId,
      avatarUrl: member?.avatarUrl ?? null,
      team: slotToTeamIndex(mode, slotIndex, roster.slots.length),
    })
  }

  for (const member of roster.participants) {
    if (seen.has(member.playerId)) continue
    seen.add(member.playerId)
    players.push({
      playerId: member.playerId,
      displayName: member.displayName ?? member.playerId,
      avatarUrl: member.avatarUrl ?? null,
      team: null,
    })
  }

  return players
}

type BalanceSnapshotInput = LeaderboardModeSnapshot | null | Promise<LeaderboardModeSnapshot | null>

export async function buildLobbySnapshotFromSessionRecord(
  db: Database | null | undefined,
  kv: KVNamespace,
  record: SessionRecord,
  balanceSnapshot?: BalanceSnapshotInput,
): Promise<LobbySnapshot> {
  return buildLobbySnapshotFromSessionParts(
    db,
    kv,
    {
      id: record.id,
      version: record.version,
      mode: record.mode,
      guildId: record.guildId,
      hostId: record.hostId,
      phase: record.phase,
      steamLobbyLink: record.projectionState.steamLobbyLink,
      minRole: record.config.minRole,
      maxRole: record.config.maxRole,
      lastArrange: record.lastArrange,
      roster: record.roster,
      config: record.config,
    },
    balanceSnapshot,
  )
}

export async function buildLobbySnapshotFromDirectoryEntry(
  db: Database | null | undefined,
  kv: KVNamespace,
  session: ActivitySessionDirectoryEntry,
  balanceSnapshot?: BalanceSnapshotInput,
): Promise<LobbySnapshot> {
  return buildLobbySnapshotFromSessionParts(
    db,
    kv,
    {
      id: session.sessionId,
      version: session.version,
      mode: session.mode,
      guildId: session.guildId,
      hostId: session.hostId,
      phase: session.phase,
      steamLobbyLink: session.steamLobbyLink,
      minRole: session.config.minRole,
      maxRole: session.config.maxRole,
      lastArrange: null,
      roster: session.roster,
      config: session.config,
    },
    balanceSnapshot,
  )
}

export function lobbyPlacement(
  placement: PlacementForecast,
  entries: LobbySnapshot['entries'],
  viewerId?: string | null,
): PlacementForecast {
  const { policy, startsAt, statesByPlayerId, modeStatesByPlayerId } = placement
  const filter = (states: PlacementForecast['statesByPlayerId']) => {
    const selected: PlacementForecast['statesByPlayerId'] = {}
    for (const entry of entries) {
      if (entry && states[entry.playerId]) selected[entry.playerId] = states[entry.playerId]!
    }
    if (viewerId && states[viewerId]) selected[viewerId] = states[viewerId]!
    return selected
  }
  return {
    policy,
    startsAt,
    statesByPlayerId: filter(statesByPlayerId),
    ...(viewerId ? { viewerIncluded: true } : {}),
    ...(modeStatesByPlayerId ? { modeStatesByPlayerId: filter(modeStatesByPlayerId) } : {}),
  }
}

export async function attachLobbyBalanceRatingsToSnapshot(
  kv: KVNamespace,
  mode: GameMode,
  snapshot: LobbySnapshot,
  balanceSnapshot?: LeaderboardModeSnapshot | null,
): Promise<LobbySnapshot> {
  const leaderboardMode = toBalanceLeaderboardMode(mode, {
    redDeath: snapshot.draftConfig.redDeath,
    civBlitz: snapshot.draftConfig.civBlitz,
  })
  if (!leaderboardMode) return snapshot

  const leaderboardSnapshot =
    balanceSnapshot === undefined ? await getSharedLeaderboardModeSnapshot(kv, leaderboardMode) : balanceSnapshot
  if (!leaderboardSnapshot) return snapshot

  const placement = leaderboardSnapshot.placement
  if (placement) snapshot = { ...snapshot, placement: lobbyPlacement(placement, snapshot.entries) }
  const rules = placement ? undefined : leaderboardSnapshot.ratingRules
  const ratingRules: Pick<LobbySnapshot, 'ratingRules'> = rules
    ? {
        ratingRules: {
          ratingPolicy: rules.ratingPolicy,
          ...(leaderboardSnapshot.publicReadsEnabled
            ? {
                publicRating: {
                  formulaVersion: rules.formulaVersion,
                  offset: rules.publicRatingOffset,
                  calibration: rules.calibration,
                },
              }
            : {}),
        },
      }
    : {}
  const rankByPlayerId = getLeaderboardRankByPlayer(leaderboardSnapshot, leaderboardMode)
  const seatedPlayerIds = new Set(snapshot.entries.map(entry => entry?.playerId))
  const balanceRatingByPlayerId = new Map(
    leaderboardSnapshot.rows
      .filter(row => seatedPlayerIds.has(row.playerId))
      .map(row => [
        row.playerId,
        {
          mu: row.mu,
          sigma: row.sigma,
          gamesPlayed: row.gamesPlayed,
          wins: row.wins,
          seasonGames: row.seasonGames,
          seasonWins: row.seasonWins,
          seasonNumber: leaderboardSnapshot.seasonNumber,
          pastRanks: row.pastRanks,
          rank: rankByPlayerId.get(row.playerId) ?? null,
          ...(leaderboardSnapshot.publicReadsEnabled && row.rankMinimum !== undefined
            ? { modeRank: modeRankFromMinimum(row.rankMinimum) }
            : {}),
          ratingSystem: 'rp' as const,
          publicRating: leaderboardSnapshot.publicReadsEnabled ? (row.publicRating ?? null) : null,
        },
      ]),
  )

  let hasAttachedRatings = false
  const entries = snapshot.entries.map(entry => {
    if (!entry) return null

    const skill = leaderboardSnapshot.skillsByPlayerId?.[entry.playerId]
    const balanceRating = balanceRatingByPlayerId.get(entry.playerId) ?? {
      ...createRating(entry.playerId),
      gamesPlayed: 0,
      wins: 0,
      rank: null,
      ratingSystem: 'rp' as const,
      // A player new to this mode starts at the newcomer RP of the mode.
      publicRating: leaderboardSnapshot.publicReadsEnabled ? PUBLIC_RATING_START : null,
      ...(leaderboardSnapshot.publicReadsEnabled ? { modeRank: null } : {}),
    }

    hasAttachedRatings = true
    return {
      ...entry,
      balanceRating: {
        ...balanceRating,
        ...(skill ? { skill } : {}),
        seasonNumber: leaderboardSnapshot.seasonNumber,
        pastRanks: leaderboardSnapshot.pastRanksByPlayerId?.[entry.playerId] ?? [],
      },
    }
  })

  if (!hasAttachedRatings) return { ...snapshot, ...ratingRules }
  return {
    ...snapshot,
    ...ratingRules,
    entries,
  }
}

function modeRankFromMinimum(minimum: number | null): { tier: CompetitiveTier; division?: number } | null {
  const band = minimum == null ? null : PUBLIC_RATING_BANDS.find(candidate => candidate.minimum === minimum)
  if (!band) return null
  return { tier: band.tier as CompetitiveTier, ...(band.division ? { division: band.division } : {}) }
}

function getLeaderboardRankByPlayer(snapshot: LeaderboardModeSnapshot, mode: LeaderboardMode): Map<string, number> {
  if (!snapshot.publicReadsEnabled || snapshot.rows.some(row => row.publicRating == null)) return new Map()
  const cacheKey = `${mode}:${snapshot.updatedAt}:${snapshot.rows.length}:${snapshot.seasonNumber ?? ''}`
  const cached = leaderboardRankCache.get(cacheKey)
  if (cached) return cached

  const rankByPlayerId = buildLeaderboardRankByPlayer(snapshot)
  leaderboardRankCache.set(cacheKey, rankByPlayerId)
  while (leaderboardRankCache.size > LEADERBOARD_RANK_CACHE_MAX_ENTRIES) {
    const oldestKey = leaderboardRankCache.keys().next().value
    if (!oldestKey) break
    leaderboardRankCache.delete(oldestKey)
  }
  return rankByPlayerId
}

/** Takes the snapshot as a promise so its reads run alongside these. */
export async function attachTournamentLobbySnapshot(
  db: Database,
  sessionId: string,
  roster: SessionRoster,
  pendingSnapshot: Promise<LobbySnapshot>,
): Promise<LobbySnapshot> {
  const [snapshot, tournament, rankedSeason] = await Promise.all([
    pendingSnapshot,
    buildTournamentLobbySnapshot(
      db,
      sessionId,
      roster.participants.map(member => member.playerId),
    ),
    getRankedSeason(db),
  ])
  const rankedAvailable = rankedSeason != null
  if (!tournament && snapshot.tournament == null) return { ...snapshot, rankedAvailable }
  return { ...snapshot, tournament, rankedAvailable }
}

function parseActivitySessionDirectoryEntry(row: ActivityDirectoryRow): ActivitySessionDirectoryEntry[] {
  if (!isActivitySessionPhase(row.phase) || !isGameMode(row.mode)) return []
  const roster = parseSessionRoster(row.rosterJson)
  const config = parseSessionConfig(row.configJson, row.mode)
  if (!roster || !config) return []

  return [
    {
      sessionId: row.sessionId,
      phase: row.phase,
      mode: row.mode,
      guildId: row.guildId,
      channelId: row.channelId,
      hostId: row.hostId,
      messageId: row.messageId,
      matchId: row.matchId,
      steamLobbyLink: row.steamLobbyLink,
      version: row.version,
      roster,
      config,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastActivityAt: row.lastActivityAt,
      closedAt: row.closedAt,
    },
  ]
}

async function buildLobbySnapshotFromSessionParts(
  db: Database | null | undefined,
  kv: KVNamespace,
  session: {
    id: string
    version: number
    mode: GameMode
    guildId: string | null
    hostId: string
    phase: SessionPhase
    steamLobbyLink: string | null
    minRole: SessionConfig['minRole']
    maxRole: SessionConfig['maxRole']
    lastArrange: LobbyArrangeMarker | null
    roster: SessionRoster
    config: SessionConfig
  },
  balanceSnapshot: BalanceSnapshotInput | undefined,
): Promise<LobbySnapshot> {
  const leaderboardMode = toBalanceLeaderboardMode(session.mode, {
    redDeath: session.config.redDeath,
    civBlitz: session.config.civBlitz,
  })
  const [serverDefaults, resolvedRankAssignments, board] = await Promise.all([
    getServerDraftTimerDefaults(kv),
    !session.config.redDeath && !session.config.civBlitz
      ? loadPlayerRankAssignments(
          db,
          kv,
          session.guildId,
          session.roster.participants.map(member => member.playerId),
        )
      : null,
    balanceSnapshot !== undefined
      ? balanceSnapshot
      : leaderboardMode
        ? getSharedLeaderboardModeSnapshot(kv, leaderboardMode)
        : null,
  ])
  const memberByPlayerId = new Map(session.roster.participants.map(member => [member.playerId, member]))
  const memberPlayerIds = session.roster.participants.map(member => member.playerId)
  const entries = session.roster.slots.map(playerId => {
    if (!playerId) return null
    const member = memberByPlayerId.get(playerId)
    if (!member) return null
    const rankedRole = resolvedRankAssignments?.byPlayerId[playerId] ?? null
    return {
      playerId,
      displayName: member.displayName ?? playerId,
      avatarUrl: member.avatarUrl ?? null,
      rankedRole:
        rankedRole && !rankedRole.unranked
          ? {
              tier: rankedRole.tier,
              sourceMode: rankedRole.sourceMode,
              ...(rankedRole.policyVersion
                ? {
                    division: PUBLIC_RATING_BANDS.find(band => band.minimum === rankedRole.divisionMinimum)?.division,
                    overallRating: rankedRole.overallRating,
                  }
                : {}),
            }
          : null,
    }
  })
  const targetSize = session.roster.slots.length
  const slottedPlayerIds = session.roster.slots.filter((playerId): playerId is string => playerId != null)
  const lobbyRank = await buildLobbyRankSnapshot(db, kv, session.guildId, slottedPlayerIds, {
    mode: session.mode,
    playerCount: slottedPlayerIds.length,
    banCount: session.config.banCount,
    leaderDataVersion: session.config.leaderDataVersion,
    redDeath: session.config.redDeath,
    civBlitz: session.config.civBlitz,
    assignments: resolvedRankAssignments,
  })

  const snapshot: LobbySnapshot = {
    id: session.id,
    revision: session.version,
    mode: session.mode,
    hostId: session.hostId,
    status: mapSessionPhaseToLobbySnapshotStatus(session.phase),
    steamLobbyLink: session.steamLobbyLink,
    minRole: session.minRole,
    maxRole: session.maxRole,
    lobbyRank,
    lastArrange: session.lastArrange,
    memberPlayerIds,
    entries,
    minPlayers:
      startPlayerCountOptions(session.mode, targetSize, {
        redDeath: session.config.redDeath,
        permanentAlly: session.config.permanentAlly,
      })[0] ?? targetSize,
    targetSize,
    draftConfig: {
      ...(session.config.gameSettings ? { gameSettings: session.config.gameSettings } : {}),
      banTimerSeconds: session.config.banTimerSeconds,
      pickTimerSeconds: session.config.pickTimerSeconds,
      leaderPoolSize: session.config.leaderPoolSize,
      leaderDataVersion: session.config.leaderDataVersion,
      mapVoteEnabled: session.config.mapVoteEnabled,
      banCount: resolveBanCount(session.mode, session.config.banCount),
      blindBans: session.config.blindBans,
      blindPicks: session.config.blindPicks,
      simultaneousPick: session.config.simultaneousPick,
      permanentAlly: session.config.permanentAlly,
      redDeath: session.config.redDeath,
      dealOptionsSize: session.config.dealOptionsSize,
      civBlitz: session.config.civBlitz,
      civBlitzOptionCount: session.config.civBlitzOptionCount,
      civBlitzExcludeBbgExpanded: session.config.civBlitzExcludeBbgExpanded,
      randomDraft: session.config.randomDraft,
      hiddenDraft: session.config.hiddenDraft,
      duplicateFactions: session.config.duplicateFactions,
      closed: session.config.closed === true,
      matchVoice: session.config.matchVoice === true,
    },
    serverDefaults,
  }
  return attachLobbyBalanceRatingsToSnapshot(kv, session.mode, snapshot, board)
}

function parseSessionRoster(raw: string): SessionRoster | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SessionRoster>
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.participants) || !Array.isArray(parsed.slots))
      return null
    const participants = parsed.participants.flatMap(candidate => {
      if (!candidate || typeof candidate !== 'object') return []
      const member = candidate as Partial<SessionRoster['participants'][number]>
      if (typeof member.playerId !== 'string' || member.playerId.length === 0) return []
      return [
        {
          playerId: member.playerId,
          displayName: typeof member.displayName === 'string' ? member.displayName : null,
          avatarUrl: typeof member.avatarUrl === 'string' ? member.avatarUrl : null,
          joinedAt: typeof member.joinedAt === 'number' ? member.joinedAt : 0,
          ...(Array.isArray(member.partyIds)
            ? { partyIds: member.partyIds.filter((partyId): partyId is string => typeof partyId === 'string') }
            : {}),
          slotIndex: typeof member.slotIndex === 'number' ? member.slotIndex : null,
        },
      ]
    })
    return {
      participants,
      slots: parsed.slots.map(slot => (typeof slot === 'string' ? slot : null)),
    }
  } catch {
    return null
  }
}

function parseSessionConfig(raw: string, mode: GameMode): SessionConfig | null {
  try {
    const parsed = JSON.parse(raw) as Partial<SessionConfig>
    if (!parsed || typeof parsed !== 'object') return null
    const settings = parsed.gameSettings == null ? null : parseGameSettingsAgreement(parsed.gameSettings)
    if (settings && !settings.ok) return null
    return {
      ...(settings?.ok ? { gameSettings: settings.value } : {}),
      banTimerSeconds: typeof parsed.banTimerSeconds === 'number' ? parsed.banTimerSeconds : null,
      pickTimerSeconds: typeof parsed.pickTimerSeconds === 'number' ? parsed.pickTimerSeconds : null,
      leaderPoolSize: typeof parsed.leaderPoolSize === 'number' ? parsed.leaderPoolSize : null,
      leaderDataVersion: parsed.leaderDataVersion === 'beta' ? 'beta' : 'live',
      mapVoteEnabled: parsed.mapVoteEnabled === true,
      banCount: resolveBanCount(mode, parsed.banCount),
      blindBans: parsed.blindBans !== false,
      blindPicks: parsed.blindPicks === true,
      simultaneousPick: parsed.simultaneousPick === true,
      permanentAlly:
        mode === 'ffa' && parsed.redDeath !== true && parsed.civBlitz !== true ? parsed.permanentAlly !== false : false,
      redDeath: parsed.redDeath === true,
      dealOptionsSize: typeof parsed.dealOptionsSize === 'number' ? parsed.dealOptionsSize : null,
      civBlitz: parsed.civBlitz === true,
      civBlitzOptionCount: typeof parsed.civBlitzOptionCount === 'number' ? parsed.civBlitzOptionCount : 4,
      civBlitzExcludeBbgExpanded: parsed.civBlitzExcludeBbgExpanded !== false,
      randomDraft: parsed.randomDraft === true,
      hiddenDraft: parsed.hiddenDraft === true,
      duplicateFactions: parsed.duplicateFactions === true,
      closed: parsed.closed === true,
      matchVoice: parsed.matchVoice === true,
      minRole: parsed.minRole ?? null,
      maxRole: parsed.maxRole ?? null,
    }
  } catch {
    return null
  }
}

export function compareActivityOverviewOptions(
  left: ActivityOverviewOptionSnapshot,
  right: ActivityOverviewOptionSnapshot,
): number {
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  if (left.mode !== right.mode) return left.mode.localeCompare(right.mode)
  return left.id.localeCompare(right.id)
}

function mapSessionPhaseToActivityStatus(
  phase: SessionPhase,
  closed: boolean,
): ActivityOverviewOptionSnapshot['status'] | null {
  switch (phase) {
    case 'open':
      return closed ? 'closed' : 'open'
    case 'draft':
      return 'drafting'
    case 'swap':
      return 'completed'
    case 'active':
      return 'completed'
    case 'reported':
      return 'completed'
    case 'cancelled':
      return null
  }
}

function mapSessionPhaseToLobbySnapshotStatus(phase: SessionPhase): string {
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
      return 'cancelled'
  }
}

function countFilledSlots(slots: readonly (string | null)[]): number {
  let count = 0
  for (const slot of slots) {
    if (slot != null) count += 1
  }
  return count
}

function isActivitySessionPhase(value: string): value is ActivitySessionDirectoryEntry['phase'] {
  return (
    value === 'open' ||
    value === 'draft' ||
    value === 'swap' ||
    value === 'active' ||
    value === 'reported' ||
    value === 'cancelled'
  )
}

function isGameMode(value: unknown): value is GameMode {
  return typeof value === 'string' && GAME_MODES.includes(value as GameMode)
}
