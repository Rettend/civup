import type { RankedRoleMaintenanceAction, RankedRoleMaintenanceResult } from './ranked-role-maintenance.ts'
import type { CivBlitzModInput } from '@civup/civ6-mod'

const MAINTENANCE_OBJECT_NAME = 'global'

export interface LeaderboardMaintenanceResult {
  refreshed: boolean
}

export async function requestLeaderboardMaintenance(
  namespace: DurableObjectNamespace | null | undefined,
): Promise<LeaderboardMaintenanceResult> {
  if (!namespace) throw new Error('MaintenanceDO binding is required')

  const stub = namespace.get(namespace.idFromName(MAINTENANCE_OBJECT_NAME))
  const response = await stub.fetch(new Request('https://maintenance.local/leaderboards/refresh', { method: 'POST' }))
  if (!response.ok) {
    throw new Error(`Leaderboard maintenance failed: ${response.status} ${await response.text()}`)
  }

  const result = await response.json<LeaderboardMaintenanceResult>()
  if (typeof result.refreshed !== 'boolean') throw new Error('Leaderboard maintenance returned an invalid response')
  return result
}

export interface PlayerSummaryDrainResult {
  processed: number
  more: boolean
}

export async function requestPlayerSummaryDrain(
  namespace: DurableObjectNamespace | null | undefined,
): Promise<PlayerSummaryDrainResult> {
  if (!namespace) throw new Error('MaintenanceDO binding is required')

  const stub = namespace.get(namespace.idFromName(MAINTENANCE_OBJECT_NAME))
  const response = await stub.fetch(new Request('https://maintenance.local/player-summaries/drain', { method: 'POST' }))
  if (!response.ok) {
    throw new Error(`Player summary drain failed: ${response.status} ${await response.text()}`)
  }

  const result = await response.json<PlayerSummaryDrainResult>()
  if (typeof result.processed !== 'number' || typeof result.more !== 'boolean') {
    throw new Error('Player summary drain returned an invalid response')
  }
  return result
}

/** Arms the exact-time alarm for a scheduled season start, or clears it when `at` is null. */
export async function requestSeasonStartAlarm(
  namespace: DurableObjectNamespace | null | undefined,
  at: number | null,
): Promise<void> {
  if (!namespace) throw new Error('MaintenanceDO binding is required')

  const stub = namespace.get(namespace.idFromName(MAINTENANCE_OBJECT_NAME))
  const response = await stub.fetch(
    new Request('https://maintenance.local/seasons/start-alarm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ at }),
    }),
  )
  if (!response.ok) throw new Error(`Season start alarm failed: ${response.status} ${await response.text()}`)
}

export async function requestCivBlitzModArchive(
  namespace: DurableObjectNamespace | null | undefined,
  input: CivBlitzModInput,
): Promise<Response> {
  if (!namespace) throw new Error('MaintenanceDO binding is required')

  const stub = namespace.get(namespace.idFromName(`civblitz:${input.matchId}`))
  return stub.fetch(
    new Request('https://maintenance.local/civblitz/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  )
}

/** Delivers rank roles and badges changed by a result now instead of at the next hourly run. Failures only delay them. */
export async function requestPendingRankDelivery(namespace: DurableObjectNamespace | null | undefined): Promise<void> {
  if (!namespace) return
  await requestRankedRoleMaintenance(namespace, 'apply-pending').catch(error => {
    console.error('[ranked-roles] Could not deliver rank changes right away; the hourly run will:', error)
  })
}

export async function requestRankedRoleMaintenance(
  namespace: DurableObjectNamespace | null | undefined,
  action: RankedRoleMaintenanceAction,
): Promise<RankedRoleMaintenanceResult> {
  if (!namespace) throw new Error('MaintenanceDO binding is required')

  const stub = namespace.get(namespace.idFromName(MAINTENANCE_OBJECT_NAME))
  const response = await stub.fetch(new Request(`https://maintenance.local/ranked-roles/${action}`, { method: 'POST' }))
  if (!response.ok) {
    throw new Error(`Ranked role maintenance ${action} failed: ${response.status} ${await response.text()}`)
  }

  const result = await response.json<RankedRoleMaintenanceResult>()
  if (
    result.action !== action ||
    typeof result.guilds !== 'number' ||
    typeof result.pendingDiscordChanges !== 'number' ||
    typeof result.pendingDivisionCalculations !== 'number' ||
    typeof result.pendingDivisionProjections !== 'number' ||
    (result.oldestPendingAt !== null &&
      (typeof result.oldestPendingAt !== 'number' || !Number.isFinite(result.oldestPendingAt))) ||
    !Array.isArray(result.blockedGuilds) ||
    !result.blockedGuilds.every(blocked => typeof blocked?.guildId === 'string' && typeof blocked.reason === 'string')
  ) {
    throw new Error(`Ranked role maintenance ${action} returned an invalid response`)
  }
  return result
}
