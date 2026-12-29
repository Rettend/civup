import type { RankedRoleConfig } from './roles.ts'
import type { Database } from '@civup/db'
import type { CompetitiveTier, LeaderboardMode } from '@civup/game'
import { LEADERBOARD_MODES } from '@civup/game'
import { isOverallRankPolicyVersion } from '@civup/rating'
import { previewSavedDivisionRanks } from './division-rank-runtime.ts'
import { getRankedRoleConfig, normalizeRankedRoleTierId } from './roles.ts'

export interface CurrentRankAssignment {
  divisionMinimum?: number | null
  policyVersion?: import('@civup/rating').OverallRankPolicyVersion
  overallRating?: number | null
  unranked?: boolean
  tier: CompetitiveTier
  sourceMode: LeaderboardMode | null
  appliedRoleId?: string | null
}

export interface RankedRoleAssignments {
  byPlayerId: Record<string, CurrentRankAssignment>
}

export interface RankedRolePlayerPreview {
  playerId: string
  displayName: string
  qualified: boolean
  managed: boolean
  assignment: CurrentRankAssignment
  previousAssignment: CurrentRankAssignment | null
}

export interface RankedRolePreview {
  guildId: string
  evaluatedAt: number
  config: RankedRoleConfig
  playerPreviews: RankedRolePlayerPreview[]
  unrankedCount: number
  distribution: Record<string, number>
}

const CURRENT_ASSIGNMENTS_KEY_PREFIX = 'ranked-roles:current-assignments:'

/** The saved division ranks of a guild. A guild without a division policy has no ranked roles. */
export async function previewRankedRoles(options: {
  db: Database
  kv: KVNamespace
  guildId: string
  playerIds?: string[]
}): Promise<RankedRolePreview> {
  const config = await getRankedRoleConfig(options.kv, options.guildId)
  if (config.divisionPolicy)
    return previewSavedDivisionRanks(options.db, options.kv, options.guildId, options.playerIds)
  return {
    guildId: options.guildId,
    evaluatedAt: Date.now(),
    config,
    playerPreviews: [],
    unrankedCount: 0,
    distribution: {},
  }
}

export function normalizeRankedRoleAssignments(raw: unknown): RankedRoleAssignments {
  const rawByPlayerId = raw && typeof raw === 'object' ? (raw as { byPlayerId?: unknown }).byPlayerId : null
  if (!rawByPlayerId || typeof rawByPlayerId !== 'object') return { byPlayerId: {} }

  const byPlayerId: Record<string, CurrentRankAssignment> = {}
  for (const [playerId, assignment] of Object.entries(rawByPlayerId as Record<string, unknown>)) {
    const normalized = normalizeCurrentRankAssignment(assignment)
    if (!normalized) continue
    byPlayerId[playerId] = normalized
  }

  return { byPlayerId }
}

export async function setCurrentRankAssignments(
  kv: KVNamespace,
  guildId: string,
  assignments: RankedRoleAssignments,
): Promise<void> {
  await kv.put(currentRankAssignmentsKey(guildId), JSON.stringify(assignments))
}

export function currentRankAssignmentsKey(guildId: string): string {
  return `${CURRENT_ASSIGNMENTS_KEY_PREFIX}${guildId}`
}

export function normalizeCurrentRankAssignment(value: unknown): CurrentRankAssignment | null {
  if (!value || typeof value !== 'object') return null
  const tier = normalizeRankedRoleTierId((value as { tier?: unknown }).tier)
  if (!tier) return null
  const sourceMode = LEADERBOARD_MODES.includes((value as { sourceMode?: unknown }).sourceMode as LeaderboardMode)
    ? ((value as { sourceMode?: LeaderboardMode }).sourceMode ?? null)
    : null
  const appliedRoleId = normalizeSnowflake((value as { appliedRoleId?: unknown }).appliedRoleId)
  const division = value as { policyVersion?: unknown; divisionMinimum?: unknown; overallRating?: unknown }

  return {
    tier,
    sourceMode,
    ...(isOverallRankPolicyVersion(division.policyVersion) &&
    (division.divisionMinimum === null || typeof division.divisionMinimum === 'number')
      ? {
          policyVersion: division.policyVersion,
          divisionMinimum: division.divisionMinimum as number | null,
          ...(typeof division.overallRating === 'number' &&
          Number.isFinite(division.overallRating) &&
          division.overallRating >= 0
            ? { overallRating: division.overallRating }
            : {}),
        }
      : {}),
    ...((value as { unranked?: unknown }).unranked === true ? { unranked: true } : {}),
    ...(appliedRoleId ? { appliedRoleId } : {}),
  }
}

function isDiscordSnowflake(value: string): boolean {
  return /^\d{17,20}$/.test(value)
}

function normalizeSnowflake(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return isDiscordSnowflake(trimmed) ? trimmed : null
}
