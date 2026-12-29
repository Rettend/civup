/** Parts of the season operation tools (cancellation, recalculation) that do not depend on what they change. */
import type { CloudflareTargetName } from '../../../config/cloudflare-targets.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveCloudflareTarget, resolveCloudflareTargetName } from '../../../config/cloudflare-targets.ts'
import { createDb } from '../../../packages/db/src/index.ts'
import {
  CIVUP_ACTIVITY_GUILD_ID_HEADER,
  CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER,
  CIVUP_ACTIVITY_USER_ID_HEADER,
  CIVUP_INTERNAL_SECRET_HEADER,
} from '../../../packages/utils/src/activity-auth.ts'
import { changeRatingMaintenanceState } from '../src/services/season/maintenance.ts'
import { createMaintenanceBindings, createMaintenanceClient } from './maintenance-cloudflare.ts'

/** The target's remote database, or a local copy of it kept in a persistence directory (for rehearsals). */
export type OperationStorage = { location: 'remote' } | { location: 'local'; persistenceDirectory: string }
export const REMOTE_STORAGE: OperationStorage = { location: 'remote' }

export function operationClient(target: CloudflareTargetName, storage: OperationStorage = REMOTE_STORAGE) {
  return storage.location === 'local'
    ? createMaintenanceClient({ target, persistenceDirectory: storage.persistenceDirectory }, 'local')
    : createMaintenanceClient({ target }, 'remote')
}

/** Lets the runtime free what a finished phase no longer needs, so large plans do not pile up garbage between phases. */
export function releaseMemory() {
  ;(globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true)
}

/** Audit files are written once and never replaced. */
export async function writeOperationAudit(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' })
}

export function selectedTarget(value: string | undefined): CloudflareTargetName {
  if (value === undefined) throw new Error('Choose --target <name> explicitly.')
  return resolveCloudflareTargetName(value)
}

/** Calls the bot's admin API with the operator secret. Every request and response is saved. */
export function adminClient(targetName: CloudflareTargetName) {
  const target = resolveCloudflareTarget(targetName)
  const origin = new URL(target.activityOrigin)
  if (!origin.hostname.startsWith(`${target.workers.activity}.`) || !origin.hostname.endsWith('.workers.dev'))
    throw new Error('This tool requires the configured workers.dev Activity origin to locate the bot.')

  origin.hostname = `${target.workers.bot}.${origin.hostname.slice(target.workers.activity.length + 1)}`
  const secret = process.env.CIVUP_SECRET
  if (!secret) throw new Error('Load the selected bot’s secret file.')
  return async (path: string, body: unknown, auditPath: string) => {
    await writeOperationAudit(`${auditPath}.request.json`, {
      target: targetName,
      actor: target.discord.applicationId,
      path,
      body,
      startedAt: new Date().toISOString(),
    })
    const response = await fetch(new URL(path, origin), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        [CIVUP_INTERNAL_SECRET_HEADER]: secret,
        [CIVUP_ACTIVITY_USER_ID_HEADER]: target.discord.applicationId,
        [CIVUP_ACTIVITY_GUILD_ID_HEADER]: target.discord.guildId,
        [CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER]: '8',
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    })
    const payload = (await response.json()) as Record<string, unknown>
    await writeOperationAudit(`${auditPath}.response.json`, { status: response.status, payload })
    if (!response.ok) throw new Error(`Bot request was refused. Inspect ${auditPath}.response.json.`)
    return payload
  }
}

export async function readRemoteMaintenance(target: CloudflareTargetName, storage: OperationStorage = REMOTE_STORAGE) {
  const runtime = operationClient(target, storage)
  const result = await runtime.client.d1Query<{ state: string; generation: number; writers: number }>(
    'SELECT state,generation,(SELECT count(*) FROM rating_mutation_leases) AS writers FROM rating_maintenance WHERE id=1',
  )
  const state = result[0]?.results[0]
  if (!state || !Number.isSafeInteger(state.generation)) throw new Error('Could not read rating maintenance state.')
  return state
}

/** Pauses or resumes rating writes. Refuses while any rating operation holds a lease. */
export async function changeRatingMaintenance(
  target: CloudflareTargetName,
  command: 'pause' | 'resume',
  out: string,
  beforePause?: () => Promise<void>,
  storage: OperationStorage = REMOTE_STORAGE,
) {
  const state = await readRemoteMaintenance(target, storage)
  await writeOperationAudit(join(out, 'before.json'), state)
  if (state.writers) throw new Error('Unfinished rating operations need review before changing maintenance state.')
  if (command === 'pause') await beforePause?.()
  const desired = command === 'pause' ? 'paused' : 'open'
  if (state.state !== desired && storage.location === 'local') {
    // A local copy has no bot to ask, so make the same change the bot's admin route makes.
    await writeOperationAudit(join(out, `${command}.local.json`), {
      state: desired,
      expectedGeneration: state.generation,
    })
    const db = createDb(createMaintenanceBindings(operationClient(target, storage).client).d1)
    await changeRatingMaintenanceState(db, state.generation, desired)
  } else if (state.state !== desired) {
    await adminClient(target)(
      '/api/activity/admin/rating-maintenance',
      { state: desired, expectedGeneration: state.generation },
      join(out, command),
    )
  }
  const after = await readRemoteMaintenance(target, storage)
  await writeOperationAudit(join(out, 'after.json'), after)
  if (after.state !== desired || after.writers) throw new Error('Maintenance verification failed.')
  return after
}
