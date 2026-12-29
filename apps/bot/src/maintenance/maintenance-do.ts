import type { Env } from '../env.ts'
import type { DivisionRolePreparation } from '../services/ranked/division-role-preparation.ts'
import { DurableObject } from 'cloudflare:workers'
import { createDb } from '@civup/db'
import { getKvStore } from '../services/kv/batch.ts'
import { refreshDirtyLeaderboards } from '../services/leaderboard/message.ts'
import { drainPlayerSummaryQueueWithin } from '../services/player-summary/projection.ts'
import { drainDivisionRanks } from '../services/ranked/division-drain.ts'
import {
  activateDivisionRanks,
  calculateDueDivisionRanks,
  captureDivisionRanks,
  divisionRankStatus,
  getDivisionRankPolicy,
  scanDivisionMembers,
  scopeDivisionMemberships,
  stageDivisionRanks,
} from '../services/ranked/division-rank-runtime.ts'
import { refreshRankedPopulation } from '../services/ranked/division-refresh.ts'
import {
  divisionRolePreparationKey,
  prepareDivisionRoles,
  resolveDivisionRoleCreation,
} from '../services/ranked/division-role-preparation.ts'
import { getRankedRoleConfig } from '../services/ranked/roles.ts'
import { SEASON_START_ALARM_ID, runScheduledSeasonStart } from '../services/season/start.ts'
import { generateCivBlitzModResponse } from './civblitz-maintenance.ts'
import { armDivisionAlarm, disarmDivisionAlarm, divisionAlarmStatus, runDivisionAlarm } from './division-alarm.ts'
import { DIVISION_MAINTENANCE_PROTOCOL } from './division-protocol.ts'
import { MaintenanceQueue } from './maintenance-queue.ts'
import { runRankedRoleMaintenance } from './ranked-role-maintenance.ts'

/**
 * Limits for one drain request, which is its own Durable Object invocation. D1 allows 1,000
 * queries per invocation on Workers Paid (a batch counts once), and the default CPU limit is
 * 30 seconds; time spent waiting on D1 does not count toward it. Batches are sized so their worst
 * case stays under the query budget, so the request never reaches the D1 limit.
 */
const PLAYER_SUMMARY_DRAIN_LIMITS = { queries: 800, milliseconds: 10_000, batches: 8 }

export class MaintenanceDO extends DurableObject<Env['Bindings']> {
  private maintenanceQueue = new MaintenanceQueue()

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 })

    const pathname = new URL(request.url).pathname
    if (pathname === '/ranked-roles/division-policy') {
      const guildId = this.env.ALLOWED_DISCORD_GUILD_ID
      if (!guildId) return Response.json({ error: 'A configured guild is required.' }, { status: 409 })
      const body = await request.json<{ action?: string; digest?: string; at?: number }>().catch(() => null)
      return this.runMaintenance('division policy', async () => {
        const db = createDb(this.env.DB)
        if (body?.action === 'status') {
          return {
            ...(await divisionRankStatus(db, guildId)),
            runtimeProtocol: DIVISION_MAINTENANCE_PROTOCOL,
            preparation: (await this.ctx.storage.get(divisionRolePreparationKey(guildId))) ?? null,
            scheduler: await divisionAlarmStatus(this.ctx.storage, guildId),
          }
        }
        if (body?.action === 'stage') {
          const preparation = await this.ctx.storage.get<DivisionRolePreparation>(divisionRolePreparationKey(guildId))
          if (!preparation) throw new Error('Prepare division roles first.')
          return stageDivisionRanks(db, this.env.KV, preparation)
        }
        const policy = await getDivisionRankPolicy(db, guildId)
        if (!policy) throw new Error('Stage the policy first.')
        if (body?.action === 'scope') return scopeDivisionMemberships(db, this.env.KV, policy)
        if (body?.action === 'scan')
          return {
            ...(await scanDivisionMembers(db, this.env.DISCORD_TOKEN, policy)),
            ...(await divisionRankStatus(db, guildId)),
          }
        if (body?.action === 'capture') return captureDivisionRanks(db, guildId)
        if (body?.action === 'refresh-ranked') {
          const result = await refreshRankedPopulation(db, this.env.KV, policy)
          if (policy.phase === 'active') await armDivisionAlarm(this.ctx.storage, guildId, Date.now() + 1000)
          return result
        }
        if (body?.action === 'calculate') {
          if (policy.phase === 'active') throw new Error('Use apply after activating the policy.')
          const result = await calculateDueDivisionRanks(db, policy, Date.now())
          return { ...result, ...(await divisionRankStatus(db, guildId)) }
        }
        if (body?.action === 'activate')
          return activateDivisionRanks(
            db,
            this.env.KV,
            this.env.DISCORD_TOKEN,
            guildId,
            this.env.DISCORD_APPLICATION_ID,
            body.digest ?? '',
          )
        if (body?.action === 'apply') {
          const result = await drainDivisionRanks(db, this.env.KV, this.env.DISCORD_TOKEN, policy)
          await this.scheduleDivisionContinuation(guildId, result.nextAlarmAt)
          return {
            ...result,
            ...(await divisionRankStatus(db, guildId)),
          }
        }
        throw new Error('Unsupported division policy action.')
      })
    }
    if (
      pathname === '/ranked-roles/prepare-divisions' ||
      pathname === '/ranked-roles/division-status' ||
      pathname === '/ranked-roles/resolve-division-creation'
    ) {
      const guildId = this.env.ALLOWED_DISCORD_GUILD_ID
      if (!guildId) return Response.json({ error: 'A configured guild is required.' }, { status: 409 })
      return this.runMaintenance('division role preparation', async () => {
        if (pathname.endsWith('/division-status'))
          return { preparation: (await this.ctx.storage.get(divisionRolePreparationKey(guildId))) ?? null }
        if (pathname.endsWith('/resolve-division-creation')) {
          const body = await request.json<{ roleId?: string }>().catch(() => null)
          if (!body?.roleId || !/^\d{17,20}$/.test(body.roleId)) throw new Error('Supply the reviewed role ID.')
          return resolveDivisionRoleCreation({
            store: this.ctx.storage,
            token: this.env.DISCORD_TOKEN,
            guildId,
            roleId: body.roleId,
          })
        }
        return prepareDivisionRoles({
          store: this.ctx.storage,
          kv: this.env.KV,
          token: this.env.DISCORD_TOKEN,
          guildId,
          botUserId: this.env.DISCORD_APPLICATION_ID,
          config: await getRankedRoleConfig(this.env.KV, guildId),
        })
      })
    }
    if (pathname === '/seasons/start-alarm') {
      const body = await request.json<{ at?: number | null }>().catch(() => null)
      return this.runMaintenance('season start alarm', async () => {
        if (typeof body?.at === 'number' && Number.isFinite(body.at))
          await armDivisionAlarm(this.ctx.storage, SEASON_START_ALARM_ID, body.at)
        else await disarmDivisionAlarm(this.ctx.storage, SEASON_START_ALARM_ID)
        return { armed: typeof body?.at === 'number' }
      })
    }
    if (pathname === '/civblitz/generate') {
      let input: unknown
      try {
        input = await request.json()
      } catch {
        return Response.json({ error: 'Invalid JSON payload' }, { status: 400 })
      }
      return this.runResponse('CivBlitz mod generation', async () => generateCivBlitzModResponse(input))
    }

    if (pathname === '/leaderboards/refresh') {
      return this.runMaintenance('leaderboard refresh', async () => ({
        refreshed: await refreshDirtyLeaderboards(createDb(this.env.DB), getKvStore(this.env), this.env.DISCORD_TOKEN),
      }))
    }

    if (pathname === '/player-summaries/drain') {
      return this.runMaintenance('player summary drain', async () =>
        drainPlayerSummaryQueueWithin(createDb(this.env.DB), PLAYER_SUMMARY_DRAIN_LIMITS),
      )
    }

    const action =
      pathname === '/ranked-roles/hourly'
        ? 'hourly'
        : pathname === '/ranked-roles/sync'
          ? 'sync'
          : pathname === '/ranked-roles/apply-pending'
            ? 'apply-pending'
            : null
    if (!action) return Response.json({ error: 'Maintenance action not found' }, { status: 404 })

    return this.runMaintenance(action, async () => {
      const { divisionSchedules, ...result } = await runRankedRoleMaintenance(this.env, action)
      for (const { guildId, nextAlarmAt } of divisionSchedules)
        await this.scheduleDivisionContinuation(guildId, nextAlarmAt)
      return result
    })
  }

  private async runMaintenance<T>(label: string, task: () => Promise<T>): Promise<Response> {
    return this.runResponse(label, async () => Response.json(await task()))
  }

  override async alarm(alarmInfo?: { retryCount: number }): Promise<void> {
    await this.maintenanceQueue.run(() =>
      runDivisionAlarm(
        this.ctx.storage,
        async (guildId, allowance) => {
          const db = createDb(this.env.DB)
          if (guildId === SEASON_START_ALARM_ID) {
            // The saved start time is the source of truth; the same record is also checked every hour.
            const { started, retryAt } = await runScheduledSeasonStart(db, this.env.KV)
            if (started) {
              await refreshDirtyLeaderboards(db, getKvStore(this.env), this.env.DISCORD_TOKEN).catch(error => {
                console.error('[maintenance-do] Could not refresh leaderboards after the season started:', error)
              })
            }
            return retryAt
          }
          const policy = await getDivisionRankPolicy(db, guildId)
          if (policy?.phase !== 'active') return null
          return drainDivisionRanks(db, this.env.KV, this.env.DISCORD_TOKEN, policy, allowance)
        },
        { retryCount: alarmInfo?.retryCount },
      ),
    )
  }

  private async scheduleDivisionContinuation(guildId: string, next: number | null) {
    if (next == null) await disarmDivisionAlarm(this.ctx.storage, guildId)
    else await armDivisionAlarm(this.ctx.storage, guildId, next)
  }

  private async runResponse(label: string, task: () => Promise<Response>): Promise<Response> {
    const maintenance = this.maintenanceQueue.run(task)

    try {
      return await maintenance
    } catch (error) {
      console.error(`[maintenance-do] Failed to run ${label}:`, error)
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 })
    }
  }
}
