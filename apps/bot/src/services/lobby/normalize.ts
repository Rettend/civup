import type { LobbyArrangeMarker, LobbyDraftConfig, LobbyState, StoredLobbyState } from './types.ts'
import type { CompetitiveTier, GameMode, LeaderDataVersion } from '@civup/game'
import { nanoid } from 'nanoid'
import {
  CIV_BLITZ_DEFAULT_OPTION_COUNT,
  CIV_BLITZ_MAX_OPTION_COUNT,
  CIV_BLITZ_MIN_OPTION_COUNT,
  createDefaultGameSettingsAgreement,
  defaultPlayerCount,
  getCivBlitzOptionCountMaximum,
  getMaxLeaderPoolSize,
  isBanCount,
  normalizeAvailableLeaderDataVersion,
  normalizeMapVoteEnabled,
  parseGameSettingsAgreement,
  playerCountOptions,
  sameGameSettingsAgreement,
  requiresRedDeathDuplicateFactions,
  resolveBanCount,
} from '@civup/game'
import { normalizeRankedRoleTierId } from '../ranked/roles.ts'
import { normalizeSteamLobbyLink } from '../steam-link.ts'

export const DEFAULT_DRAFT_CONFIG: LobbyDraftConfig = {
  banTimerSeconds: null,
  pickTimerSeconds: null,
  leaderPoolSize: null,
  leaderDataVersion: 'live',
  mapVoteEnabled: false,
  blindBans: true,
  simultaneousPick: false,
  permanentAlly: true,
  redDeath: false,
  dealOptionsSize: null,
  civBlitz: false,
  civBlitzOptionCount: CIV_BLITZ_DEFAULT_OPTION_COUNT,
  civBlitzExcludeBbgExpanded: true,
  blindPicks: true,
  randomDraft: false,
  hiddenDraft: false,
  duplicateFactions: false,
  closed: false,
  // Voice channels are opt-in per lobby. Lobbies saved before this default keep their own choice.
  matchVoice: false,
}

export function parseLobbyState(raw: unknown): LobbyState | null {
  if (!raw || typeof raw !== 'object') return null
  return normalizeLobby(raw as StoredLobbyState)
}

export function normalizeLobby(raw: StoredLobbyState | LobbyState): LobbyState {
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? Math.round(raw.createdAt) : Date.now()
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? Math.round(raw.updatedAt) : createdAt
  const slots = normalizeStoredSlots(raw.mode, raw.slots)

  return {
    ...raw,
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : nanoid(10),
    createdAt,
    updatedAt,
    guildId: normalizeGuildId(raw.guildId),
    channelId: normalizeGuildId(raw.channelId),
    messageId: normalizeGuildId(raw.messageId),
    steamLobbyLink: normalizeSteamLobbyLink(raw.steamLobbyLink),
    slots,
    draftConfig: normalizeDraftConfigForMode(raw.mode, raw.draftConfig, slots.length),
    minRole: normalizeCompetitiveTier(raw.minRole),
    maxRole: normalizeCompetitiveTier(raw.maxRole),
    lastArrange: normalizeLobbyArrangeMarker(raw.lastArrange),
    lastActivityAt: normalizeLobbyLastActivityAt(raw.lastActivityAt, updatedAt, createdAt),
    memberPlayerIds: normalizeMemberPlayerIds(raw.memberPlayerIds),
    revision: normalizeLobbyRevision(raw.revision),
  }
}

export function createEmptySlots(mode: GameMode): (string | null)[] {
  return Array.from({ length: defaultPlayerCount(mode) }, () => null)
}

export function normalizeStoredSlots(mode: GameMode, value: unknown): (string | null)[] {
  const targetSize = resolveStoredSlotCount(mode, value)
  const normalized = Array.from({ length: targetSize }, () => null as string | null)

  if (!Array.isArray(value)) return normalized

  const seen = new Set<string>()
  for (let i = 0; i < targetSize; i++) {
    const raw = value[i]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    normalized[i] = trimmed
    seen.add(trimmed)
  }

  return normalized
}

export function normalizeDraftConfig(
  config: Partial<LobbyDraftConfig> | LobbyDraftConfig | null | undefined,
): LobbyDraftConfig {
  const civBlitz = normalizeCivBlitz(config?.civBlitz)
  const randomDraft = normalizeRandomDraft(config?.randomDraft)
  const hiddenDraft = normalizeHiddenDraft(config?.hiddenDraft)
  const leaderDataVersion = civBlitz ? 'live' : normalizeLeaderDataVersion(config?.leaderDataVersion)
  const civBlitzExcludeBbgExpanded = normalizeCivBlitzExcludeBbgExpanded(config?.civBlitzExcludeBbgExpanded)
  const gameSettings = config?.gameSettings == null ? null : parseGameSettingsAgreement(config.gameSettings)
  if (gameSettings && !gameSettings.ok) throw new Error(gameSettings.error)
  return {
    ...(gameSettings?.ok ? { gameSettings: gameSettings.value } : {}),
    banTimerSeconds: normalizeTimerSeconds(config?.banTimerSeconds),
    pickTimerSeconds: normalizeTimerSeconds(config?.pickTimerSeconds),
    leaderPoolSize: normalizeLeaderPoolSize(config?.leaderPoolSize, leaderDataVersion),
    leaderDataVersion,
    mapVoteEnabled: normalizeMapVoteFlag(config?.mapVoteEnabled),
    ...(isBanCount(config?.banCount) ? { banCount: config.banCount } : {}),
    blindBans: normalizeBlindBans(config?.blindBans),
    simultaneousPick: normalizeSimultaneousPick(config?.simultaneousPick),
    permanentAlly: normalizePermanentAlly(config?.permanentAlly),
    redDeath: civBlitz ? false : normalizeRedDeath(config?.redDeath),
    dealOptionsSize: normalizeDealOptionsSize(config?.dealOptionsSize),
    civBlitz,
    civBlitzOptionCount: normalizeCivBlitzOptionCount(
      config?.civBlitzOptionCount,
      leaderDataVersion,
      civBlitzExcludeBbgExpanded,
    ),
    civBlitzExcludeBbgExpanded,
    blindPicks: normalizeBlindPicks(config?.blindPicks),
    randomDraft: civBlitz || hiddenDraft ? false : randomDraft,
    hiddenDraft: civBlitz ? false : hiddenDraft,
    duplicateFactions: normalizeDuplicateFactions(config?.duplicateFactions),
    closed: normalizeClosed(config?.closed),
    matchVoice: config?.matchVoice === true,
  }
}

export function normalizeDraftConfigForMode(
  mode: GameMode,
  config: Partial<LobbyDraftConfig> | LobbyDraftConfig | null | undefined,
  targetSize?: number,
): LobbyDraftConfig {
  const normalized = normalizeDraftConfig(config)
  const redDeath = normalized.redDeath
  const civBlitz = normalized.civBlitz
  return {
    ...normalized,
    leaderPoolSize: redDeath || civBlitz ? null : normalized.leaderPoolSize,
    leaderDataVersion: redDeath ? 'live' : normalized.leaderDataVersion,
    mapVoteEnabled: normalizeMapVoteEnabled(mode, normalized.mapVoteEnabled, { redDeath }),
    banCount: resolveBanCount(mode, normalized.banCount),
    blindBans: supportsBlindBans(mode, redDeath, targetSize) && !civBlitz ? normalized.blindBans : true,
    simultaneousPick:
      mode === 'ffa' && !redDeath && !civBlitz && !normalized.blindPicks ? normalized.simultaneousPick : false,
    permanentAlly: mode === 'ffa' && !redDeath && !civBlitz ? normalized.permanentAlly : false,
    redDeath,
    dealOptionsSize: redDeath ? normalized.dealOptionsSize : null,
    civBlitz,
    civBlitzOptionCount: civBlitz ? normalized.civBlitzOptionCount : CIV_BLITZ_DEFAULT_OPTION_COUNT,
    civBlitzExcludeBbgExpanded: normalized.civBlitzExcludeBbgExpanded,
    blindPicks: civBlitz ? false : normalized.blindPicks,
    randomDraft: civBlitz || normalized.hiddenDraft ? false : normalized.randomDraft,
    hiddenDraft: civBlitz ? false : normalized.hiddenDraft,
    duplicateFactions: civBlitz
      ? false
      : redDeath
        ? requiresRedDeathDuplicateFactions(mode) || normalized.duplicateFactions
        : normalized.duplicateFactions,
    closed: normalized.closed,
    matchVoice: normalized.matchVoice,
  }
}

/** Red Death has no standard settings, and a lobby that leaves Red Death starts from the PPL preset again. */
export function alignGameSettingsRuleset(config: LobbyDraftConfig): LobbyDraftConfig {
  const agreement = config.gameSettings
  if (!agreement || agreement.ruleset === (config.redDeath ? 'red-death' : 'standard')) return config
  return {
    ...config,
    gameSettings: {
      ...createDefaultGameSettingsAgreement({ redDeath: config.redDeath, playType: agreement.playType }),
      revision: agreement.revision + 1,
    },
  }
}

export function normalizeMemberPlayerIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const candidate of value) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    normalized.push(trimmed)
  }
  return normalized
}

export function normalizeCompetitiveTier(value: unknown): CompetitiveTier | null {
  return normalizeRankedRoleTierId(value)
}

export function normalizeLobbyRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  const rounded = Math.round(value)
  return rounded > 0 ? rounded : 1
}

export function normalizeLobbyLastActivityAt(value: unknown, updatedAt: number, createdAt: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounded = Math.round(value)
    if (rounded > 0) return rounded
  }
  return updatedAt > 0 ? updatedAt : createdAt
}

function normalizeLobbyArrangeMarker(value: unknown): LobbyArrangeMarker | null {
  if (!value || typeof value !== 'object') return null

  const strategy = 'strategy' in value ? value.strategy : undefined
  const at = 'at' in value ? value.at : undefined
  if (strategy !== 'randomize' && strategy !== 'balance' && strategy !== 'shuffle-teams') return null
  if (typeof at !== 'number' || !Number.isFinite(at)) return null

  const roundedAt = Math.round(at)
  if (roundedAt <= 0) return null
  return { strategy, at: roundedAt }
}

export function sameDraftConfig(a: LobbyDraftConfig, b: LobbyDraftConfig): boolean {
  return (
    a.banTimerSeconds === b.banTimerSeconds &&
    a.pickTimerSeconds === b.pickTimerSeconds &&
    a.leaderPoolSize === b.leaderPoolSize &&
    a.leaderDataVersion === b.leaderDataVersion &&
    a.mapVoteEnabled === b.mapVoteEnabled &&
    a.banCount === b.banCount &&
    a.blindBans === b.blindBans &&
    a.simultaneousPick === b.simultaneousPick &&
    a.permanentAlly === b.permanentAlly &&
    a.redDeath === b.redDeath &&
    a.dealOptionsSize === b.dealOptionsSize &&
    a.civBlitz === b.civBlitz &&
    a.civBlitzOptionCount === b.civBlitzOptionCount &&
    a.civBlitzExcludeBbgExpanded === b.civBlitzExcludeBbgExpanded &&
    a.blindPicks === b.blindPicks &&
    a.randomDraft === b.randomDraft &&
    a.hiddenDraft === b.hiddenDraft &&
    a.duplicateFactions === b.duplicateFactions &&
    (a.closed ?? false) === (b.closed ?? false) &&
    (a.matchVoice ?? false) === (b.matchVoice ?? false) &&
    (a.gameSettings == null || b.gameSettings == null
      ? (a.gameSettings ?? null) === (b.gameSettings ?? null)
      : sameGameSettingsAgreement(a.gameSettings, b.gameSettings))
  )
}

function resolveStoredSlotCount(mode: GameMode, value: unknown): number {
  if (!Array.isArray(value)) return defaultPlayerCount(mode)

  const slotCount = Math.round(value.length)
  if (mode === 'ffa' && slotCount === 10) return slotCount
  return playerCountOptions(mode).includes(slotCount) ? slotCount : defaultPlayerCount(mode)
}

export function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function normalizeGuildId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeTimerSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  return rounded >= 0 ? rounded : null
}

function normalizeLeaderPoolSize(value: unknown, version: LeaderDataVersion): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  if (rounded < 1 || rounded > getMaxLeaderPoolSize(version)) return null
  return rounded
}

function normalizeLeaderDataVersion(value: unknown): LeaderDataVersion {
  return normalizeAvailableLeaderDataVersion(value === 'beta' ? 'beta' : 'live')
}

function normalizeSimultaneousPick(value: unknown): boolean {
  return value === true
}

function normalizePermanentAlly(value: unknown): boolean {
  return value !== false
}

function normalizeBlindBans(value: unknown): boolean {
  return value !== false
}

function normalizeMapVoteFlag(value: unknown): boolean {
  return value === true
}

function normalizeRedDeath(value: unknown): boolean {
  return value === true
}

function normalizeCivBlitz(value: unknown): boolean {
  return value === true
}

function normalizeCivBlitzOptionCount(
  value: unknown,
  version: LeaderDataVersion,
  excludeBbgExpanded: boolean,
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return CIV_BLITZ_DEFAULT_OPTION_COUNT
  const rounded = Math.round(value)
  if (rounded < CIV_BLITZ_MIN_OPTION_COUNT || rounded > CIV_BLITZ_MAX_OPTION_COUNT)
    return CIV_BLITZ_DEFAULT_OPTION_COUNT
  return Math.min(rounded, getCivBlitzOptionCountMaximum(version, { excludeBbgExpanded }))
}

function normalizeCivBlitzExcludeBbgExpanded(value: unknown): boolean {
  return value !== false
}

function normalizeBlindPicks(value: unknown): boolean {
  return value === true
}

function normalizeDealOptionsSize(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  if (rounded < 2 || rounded > 10) return null
  return rounded
}

function normalizeRandomDraft(value: unknown): boolean {
  return value === true
}

function normalizeHiddenDraft(value: unknown): boolean {
  return value === true
}

function normalizeDuplicateFactions(value: unknown): boolean {
  return value === true
}

function normalizeClosed(value: unknown): boolean {
  return value === true
}

function supportsBlindBans(mode: GameMode, redDeath: boolean, targetSize?: number): boolean {
  if (redDeath) return false
  if (mode === '2v2') return targetSize == null || targetSize === 4
  return true
}
