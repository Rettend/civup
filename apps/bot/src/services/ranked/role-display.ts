import type { RankedRoleConfig } from './roles.ts'
import { fetchGuildRoles } from './roles.ts'

export interface RankedRoleDisplay {
  name: string
  color: string | null
}

interface StoredRankedRoleDisplayState {
  version?: unknown
  lastSuccessAt?: unknown
  roles?: Record<string, { name?: unknown; color?: unknown } | null>
  missingRoleIds?: unknown
}

interface RankedRoleDisplayState {
  lastSuccessAt: number
  roles: Map<string, RankedRoleDisplay>
  missingRoleIds: Set<string>
}

export const RANKED_ROLE_DISPLAY_KEY_PREFIX = 'ranked-roles:display-refresh:'
export const RANKED_ROLE_DISPLAY_MAX_AGE_MS = 60 * 60 * 1000
export const RANKED_ROLE_DISPLAY_FAILURE_BACKOFF_MS = 60 * 1000
const RANKED_ROLE_DISPLAY_VERSION = 1

const failedAtByGuildId = new Map<string, number>()

/** Every Discord role the ranked role config can show: tier roles, division roles and Unranked. */
export function rankedRoleDisplayRoleIds(config: RankedRoleConfig): string[] {
  const ids = new Set<string>()
  for (const slot of config.tiers) if (slot.roleId) ids.add(slot.roleId)
  for (const roleId of Object.values(config.divisionPolicy?.roleIdsByMinimum ?? {})) if (roleId) ids.add(roleId)
  if (config.unrankedRoleId) ids.add(config.unrankedRoleId)
  return [...ids]
}

/** Cached Discord names and colors, whatever their age. Never calls Discord. */
export async function readCachedRankedRoleDisplay(
  kv: KVNamespace,
  guildId: string,
): Promise<Map<string, RankedRoleDisplay>> {
  return (await readRankedRoleDisplayState(kv, guildId))?.roles ?? new Map()
}

/**
 * Live Discord names and colors for the config's ranked roles. Reads the cache when it is fresh and complete,
 * otherwise loads the guild's roles once. Falls back to the cache, or an empty map, when Discord fails.
 */
export async function loadRankedRoleDisplay(
  kv: KVNamespace,
  token: string | null | undefined,
  guildId: string,
  config: RankedRoleConfig,
  options: { now?: number } = {},
): Promise<Map<string, RankedRoleDisplay>> {
  const now = options.now ?? Date.now()
  const neededIds = rankedRoleDisplayRoleIds(config)
  if (neededIds.length === 0) return new Map()

  const cached = await readRankedRoleDisplayState(kv, guildId)
  const fresh =
    cached &&
    now >= cached.lastSuccessAt &&
    now - cached.lastSuccessAt < RANKED_ROLE_DISPLAY_MAX_AGE_MS &&
    neededIds.every(id => cached.roles.has(id) || cached.missingRoleIds.has(id))
  if (fresh || !token) return cached?.roles ?? new Map()

  const failedAt = failedAtByGuildId.get(guildId)
  if (failedAt !== undefined && now >= failedAt && now - failedAt < RANKED_ROLE_DISPLAY_FAILURE_BACKOFF_MS)
    return cached?.roles ?? new Map()

  return refreshRankedRoleDisplay(kv, token, guildId, neededIds, cached, now)
}

/** Clears the in-memory failure backoff. For tests. */
export function resetRankedRoleDisplayBackoff(): void {
  failedAtByGuildId.clear()
}

async function refreshRankedRoleDisplay(
  kv: KVNamespace,
  token: string,
  guildId: string,
  neededIds: string[],
  cached: RankedRoleDisplayState | null,
  now: number,
): Promise<Map<string, RankedRoleDisplay>> {
  let roles: Awaited<ReturnType<typeof fetchGuildRoles>>
  try {
    roles = await fetchGuildRoles(token, guildId)
  } catch (error) {
    failedAtByGuildId.set(guildId, now)
    console.warn(`[ranked-roles] Could not load Discord role names and colors for guild ${guildId}`, error)
    return cached?.roles ?? new Map()
  }
  failedAtByGuildId.delete(guildId)

  const roleById = new Map(roles.map(role => [role.id, role]))
  const display = new Map<string, RankedRoleDisplay>()
  const missingRoleIds: string[] = []
  for (const roleId of neededIds) {
    const role = roleById.get(roleId)
    if (role) display.set(roleId, { name: role.name, color: role.color })
    else missingRoleIds.push(roleId)
  }

  try {
    await kv.put(
      `${RANKED_ROLE_DISPLAY_KEY_PREFIX}${guildId}`,
      JSON.stringify({
        version: RANKED_ROLE_DISPLAY_VERSION,
        lastSuccessAt: now,
        roles: Object.fromEntries(display),
        ...(missingRoleIds.length ? { missingRoleIds } : {}),
      }),
    )
  } catch (error) {
    console.warn(`[ranked-roles] Could not save Discord role names and colors for guild ${guildId}`, error)
  }
  return display
}

async function readRankedRoleDisplayState(kv: KVNamespace, guildId: string): Promise<RankedRoleDisplayState | null> {
  let stored: StoredRankedRoleDisplayState | null
  try {
    stored = (await kv.get(
      `${RANKED_ROLE_DISPLAY_KEY_PREFIX}${guildId}`,
      'json',
    )) as StoredRankedRoleDisplayState | null
  } catch {
    return null
  }
  if (stored?.version !== RANKED_ROLE_DISPLAY_VERSION) return null
  if (typeof stored.lastSuccessAt !== 'number' || !Number.isFinite(stored.lastSuccessAt)) return null

  const roles = new Map<string, RankedRoleDisplay>()
  if (stored.roles && typeof stored.roles === 'object') {
    for (const [roleId, raw] of Object.entries(stored.roles)) {
      const name = typeof raw?.name === 'string' ? raw.name.trim() : ''
      if (!/^\d{17,20}$/.test(roleId) || !name) continue
      roles.set(roleId, { name, color: normalizeStoredColor(raw?.color) })
    }
  }
  const missingRoleIds = new Set(
    Array.isArray(stored.missingRoleIds)
      ? stored.missingRoleIds.filter((id): id is string => typeof id === 'string')
      : [],
  )
  return { lastSuccessAt: stored.lastSuccessAt, roles, missingRoleIds }
}

function normalizeStoredColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return /^#[0-9A-F]{6}$/i.test(trimmed) && !/^#0{6}$/.test(trimmed) ? trimmed.toUpperCase() : null
}
