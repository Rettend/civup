import type { MatchReporterIdentity } from './types.ts'
import type {
  DraftDoublePickMetrics,
  DraftState,
  GameMode,
  GameSettingsAgreement,
  LeaderboardMode,
  LeaderDataVersion,
  ResolvedMapVoteResult,
} from '@civup/game'
import {
  betaLeaderDataVersionLabel,
  formatModeLabel,
  parseGameMode,
  parseGameSettingsAgreement,
  toLeaderboardMode,
} from '@civup/game'

interface ParsedDraftData {
  gameSettings?: unknown
  manualReport?: unknown
  completedAt?: unknown
  hostId?: unknown
  reportedById?: unknown
  mapVoteResult?: unknown
  redDeath?: unknown
  civBlitz?: unknown
  permanentAlly?: unknown
  hiddenDraft?: unknown
  leaderDataVersion?: unknown
  bbgBetaVersion?: unknown
  doublePickMetrics?: unknown
  state?: {
    seats?: Array<{ playerId?: unknown; displayName?: unknown; avatarUrl?: unknown; team?: unknown }>
  }
}

export interface StoredGameModeContext {
  gameSettings?: GameSettingsAgreement
  mode: GameMode
  redDeath: boolean
  civBlitz: boolean
  permanentAlly: boolean
  leaderDataVersion: LeaderDataVersion
  bbgBetaVersion?: string | null
  leaderboardMode: LeaderboardMode | null
  ranked: boolean
  label: string
}

function parseDraftData(draftData: string | null): ParsedDraftData | null {
  if (!draftData) return null
  try {
    return JSON.parse(draftData) as ParsedDraftData
  } catch {
    return null
  }
}

export function getHostIdFromDraftData(draftData: string | null): string | null {
  const parsed = parseDraftData(draftData)
  if (!parsed) return null

  if (typeof parsed.hostId === 'string' && parsed.hostId.length > 0) {
    return parsed.hostId
  }

  const hostId = parsed.state?.seats?.[0]?.playerId
  return typeof hostId === 'string' && hostId.length > 0 ? hostId : null
}

export function getCompletedAtFromDraftData(draftData: string | null): number | null {
  const parsed = parseDraftData(draftData)
  if (!parsed) return null
  return typeof parsed.completedAt === 'number' && Number.isFinite(parsed.completedAt)
    ? Math.round(parsed.completedAt)
    : null
}

export function getReporterIdentityFromDraftData(draftData: string | null): MatchReporterIdentity | null {
  const parsed = parseDraftData(draftData)
  const userId =
    typeof parsed?.reportedById === 'string' && parsed.reportedById.trim().length > 0
      ? parsed.reportedById.trim()
      : null
  if (!userId) return null

  const seat = parsed?.state?.seats?.find(candidate => candidate?.playerId === userId)
  const displayName =
    typeof seat?.displayName === 'string' && seat.displayName.trim().length > 0 ? seat.displayName.trim() : null
  const avatarUrl =
    typeof seat?.avatarUrl === 'string' && seat.avatarUrl.trim().length > 0 ? seat.avatarUrl.trim() : null

  return {
    userId,
    displayName,
    avatarUrl,
  }
}

export function getRedDeathFromDraftData(draftData: string | null): boolean {
  const parsed = parseDraftData(draftData)
  return parsed?.redDeath === true
}

export function getGameSettingsFromDraftData(draftData: string | null): unknown {
  return parseDraftData(draftData)?.gameSettings
}

export function getCivBlitzFromDraftData(draftData: string | null): boolean {
  const parsed = parseDraftData(draftData)
  return parsed?.civBlitz === true
}

export function getHiddenDraftFromDraftData(draftData: string | null): boolean {
  const parsed = parseDraftData(draftData)
  return parsed?.hiddenDraft === true
}

export function getLeaderDataVersionFromDraftData(
  draftData: string | null,
  fallback: LeaderDataVersion = 'live',
): LeaderDataVersion {
  const parsed = parseDraftData(draftData)
  return normalizeStoredLeaderDataVersion(parsed?.leaderDataVersion, fallback)
}

function storedBetaVersion(data: ParsedDraftData | null): string | null {
  return typeof data?.bbgBetaVersion === 'string' && data.bbgBetaVersion ? data.bbgBetaVersion : null
}

export function draftLeaderData(version: LeaderDataVersion = 'live', draftData: string | null = null) {
  const stored = parseDraftData(draftData)
  const leaderDataVersion = normalizeStoredLeaderDataVersion(stored?.leaderDataVersion, version)
  const betaVersion = stored?.leaderDataVersion === 'beta' ? storedBetaVersion(stored) : betaLeaderDataVersionLabel
  return { leaderDataVersion, bbgBetaVersion: leaderDataVersion === 'beta' ? (betaVersion ?? undefined) : undefined }
}

function getPermanentAllyFromParsedDraftData(mode: GameMode | null, parsed: ParsedDraftData | null): boolean {
  if (mode !== 'ffa' || parsed?.redDeath === true || parsed?.civBlitz === true) return false
  if (typeof parsed?.permanentAlly === 'boolean') return parsed.permanentAlly
  if (parsed?.manualReport === true) return false
  if (Array.isArray(parsed?.state?.seats) && parsed.state.seats.some(seat => seat?.team != null)) return true
  return true
}

export function isManualReportDraftData(draftData: string | null): boolean {
  const parsed = parseDraftData(draftData)
  return parsed?.manualReport === true
}

export function getDraftStateFromDraftData(draftData: string | null): DraftState | null {
  const parsed = parseDraftData(draftData)
  return parsed?.state && typeof parsed.state === 'object' ? (parsed.state as DraftState) : null
}

export function getDoublePickMetricsFromDraftData(draftData: string | null): DraftDoublePickMetrics | undefined {
  const parsed = parseDraftData(draftData)
  const raw = parsed?.doublePickMetrics
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined

  const metrics = raw as Partial<DraftDoublePickMetrics>
  const normalized = {
    groups: normalizeMetricCount(metrics.groups),
    fallbackStarted: normalizeMetricCount(metrics.fallbackStarted),
    fallbackResolved: normalizeMetricCount(metrics.fallbackResolved),
    bothMissedTimeouts: normalizeMetricCount(metrics.bothMissedTimeouts),
    fallbackTimeouts: normalizeMetricCount(metrics.fallbackTimeouts),
  }
  return normalized.groups > 0 ? normalized : undefined
}

export function getMapVoteResultFromDraftData(draftData: string | null): ResolvedMapVoteResult | null {
  const parsed = parseDraftData(draftData)
  const result = parsed?.mapVoteResult
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null

  const candidate = result as Partial<ResolvedMapVoteResult>
  if (typeof candidate.mapType !== 'string') return null
  if (typeof candidate.mapScript !== 'string') return null
  if (typeof candidate.winningSeatCount !== 'number' || !Number.isFinite(candidate.winningSeatCount)) return null

  return candidate as ResolvedMapVoteResult
}

export function getStoredGameModeContext(gameMode: string, draftData: string | null): StoredGameModeContext | null {
  const mode = parseGameMode(gameMode)
  if (!mode) return null

  const parsed = parseDraftData(draftData)
  const redDeath = parsed?.redDeath === true
  const civBlitz = parsed?.civBlitz === true
  const permanentAlly = getPermanentAllyFromParsedDraftData(mode, parsed)
  const leaderDataVersion = normalizeStoredLeaderDataVersion(parsed?.leaderDataVersion)
  const seatCount = Array.isArray(parsed?.state?.seats) ? parsed.state.seats.length : undefined
  const settings = parsed?.gameSettings == null ? null : parseGameSettingsAgreement(parsed.gameSettings)
  const gameSettings = settings?.ok ? settings.value : undefined
  const normal = (parsed?.gameSettings as { playType?: unknown } | null | undefined)?.playType === 'normal'
  const leaderboardMode = civBlitz || normal ? null : toLeaderboardMode(mode, { redDeath })
  return {
    ...(gameSettings ? { gameSettings } : {}),
    mode,
    redDeath,
    civBlitz,
    permanentAlly: civBlitz ? false : permanentAlly,
    leaderDataVersion,
    ...(leaderDataVersion === 'beta' ? { bbgBetaVersion: storedBetaVersion(parsed) } : {}),
    leaderboardMode,
    ranked: leaderboardMode != null,
    label: formatModeLabel(mode, mode, { redDeath, civBlitz, targetSize: seatCount }),
  }
}

function normalizeMetricCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, Math.round(value))
}

function normalizeStoredLeaderDataVersion(value: unknown, fallback: LeaderDataVersion = 'live'): LeaderDataVersion {
  if (value === 'beta') return 'beta'
  if (value === 'live') return 'live'
  return fallback
}
