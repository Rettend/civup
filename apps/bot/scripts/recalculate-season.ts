/* eslint-disable no-console */
/**
 * Recalculates the overall rank and modes together (combined or placement), or just the four mode ratings.
 * Commands: preview, status, pause, resume, apply, verify, release. Anything that changes data needs --execute.
 * --local DIRECTORY works on a local copy of the target's database kept in that persistence directory instead.
 */
import type { CloudflareTargetName } from '../../../config/cloudflare-targets.ts'
import type { CloudflareD1Statement } from '../../../scripts/cloudflare-client.ts'
import type { SeasonPolicyChange } from '../src/services/season/replay.ts'
import type { OperationStorage } from './season-operation-shared.ts'
import type { BatchResult, RecalculationDatabase } from './season-recalculation-apply.ts'
import type { RecalculationPlan } from './season-recalculation-plan.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { resolveCloudflareTarget } from '../../../config/cloudflare-targets.ts'
import { checkSeasonReplay } from '../src/services/season/replay.ts'
import { createCancellationSource } from './season-cancellation-source.ts'
import {
  changeRatingMaintenance,
  operationClient,
  readRemoteMaintenance,
  REMOTE_STORAGE,
  selectedTarget,
  writeOperationAudit,
} from './season-operation-shared.ts'
import {
  applyPlan,
  openingChanged,
  planStatus,
  RecalculationRunner,
  releaseStatements,
  splitStatements,
  verifyPlanState,
  verifyRecalculation,
} from './season-recalculation-apply.ts'
import {
  createRecalculationPlan,
  currentOpeningDigest,
  readPlanFile,
  renderSummary,
  writePlanFile,
} from './season-recalculation-plan.ts'

const USAGE =
  'Use preview --target <name> --season ID --out DIRECTORY [--change combined|independent-modes|shared-modes|placement]; status|verify|apply|release --plan FILE; pause|resume --target <name> --out DIRECTORY. Add --local DIRECTORY to work on a local copy. Changes require --execute.'

export function recalculationOptions(args: string[]) {
  const values = new Map<string, string>()
  let execute = false
  for (let index = 0; index < args.length; index++) {
    const key = args[index]!
    if (key === '--execute' && !execute) {
      execute = true
      continue
    }
    if (
      !['--target', '--season', '--out', '--plan', '--local', '--change'].includes(key) ||
      values.has(key) ||
      !args[index + 1] ||
      args[index + 1]!.startsWith('--')
    )
      throw new Error(USAGE)
    values.set(key, args[++index]!)
  }
  const change = values.get('--change') ?? 'combined'
  if (change !== 'combined' && change !== 'independent-modes' && change !== 'shared-modes' && change !== 'placement')
    throw new Error(USAGE)
  const local = values.get('--local')
  const storage: OperationStorage = local ? { location: 'local', persistenceDirectory: resolve(local) } : REMOTE_STORAGE
  return { values, execute, storage, change: change as SeasonPolicyChange['ratingPolicy'] }
}

const COMMANDS = new Set(['preview', 'status', 'verify', 'apply', 'release', 'pause', 'resume'])
const CHANGES = ['apply', 'release', 'pause', 'resume']

function operationDatabase(target: CloudflareTargetName, storage: OperationStorage): RecalculationDatabase {
  const runtime = operationClient(target, storage)
  return {
    batch: async (statements: CloudflareD1Statement[]) =>
      (await runtime.client.d1Batch(statements)) as unknown as BatchResult[],
  }
}

async function loadPlan(path: string, storage: OperationStorage) {
  const plan = await readPlanFile(path)
  if ((plan.storage === 'local') !== (storage.location === 'local'))
    throw new Error(
      plan.storage === 'local'
        ? 'This plan was made from a local copy. Add --local with that copy’s directory.'
        : 'This plan was made from the remote database. Remove --local.',
    )
  const target = resolveCloudflareTarget(selectedTarget(plan.target))
  if (
    target.accountId !== plan.accountId ||
    target.d1.id !== plan.databaseId ||
    target.discord.guildId !== plan.guildId
  )
    throw new Error('The plan belongs to different Cloudflare resources.')
  return plan
}

/** Rows read and written by every apply attempt saved next to the plan. */
export async function auditTotals(directory: string) {
  const totals = { requests: 0, statements: 0, rowsRead: 0, rowsWritten: 0 }
  const attempts = (await readdir(directory, { withFileTypes: true })).filter(
    entry => entry.isDirectory() && entry.name.startsWith('apply-'),
  )
  for (const attempt of attempts) {
    for (const file of await readdir(join(directory, attempt.name))) {
      if (!/^\d{4}-.*\.json$/.test(file)) continue
      const saved = JSON.parse(await readFile(join(directory, attempt.name, file), 'utf8')) as {
        request?: { statements?: number }
        outcome?: string
        totals?: { rowsRead?: number; rowsWritten?: number }
      }
      if (saved.outcome !== 'ok') continue
      totals.requests++
      totals.statements += saved.request?.statements ?? 0
      totals.rowsRead += saved.totals?.rowsRead ?? 0
      totals.rowsWritten += saved.totals?.rowsWritten ?? 0
    }
  }
  return { ...totals, attempts: attempts.length }
}

/** Reads the season's start and the previous season's games from the database the plan is for. */
/** Moving modes back to rp-v3 rebuilds their openings from the saved seeds alone, so it reads no previous season. */
const openingReader = (plan: RecalculationPlan, storage: OperationStorage, directory: string) =>
  plan.ratingPolicy === 'independent-modes'
    ? undefined
    : async () =>
        currentOpeningDigest(
          createCancellationSource(
            plan.target as CloudflareTargetName,
            join(directory, `opening-${randomUUID()}`),
            storage,
          ).db,
          plan.seasonId,
          plan.opening!,
        )

const attemptDirectory = (plan: string, label: string) =>
  join(dirname(resolve(plan)), `${label}-${Date.now()}-${randomUUID().slice(0, 8)}`)
const auditAt = (directory: string) => ({
  write: (name: string, value: unknown) => writeOperationAudit(join(directory, name), value),
})

export async function main(args = Bun.argv.slice(2)) {
  const [command, ...rest] = args
  const { values, execute, storage, change } = recalculationOptions(rest)
  const value = (key: string) => values.get(key)
  if (!COMMANDS.has(command ?? '')) throw new Error(USAGE)
  if (CHANGES.includes(command!) && !execute) throw new Error('Changes require --execute.')

  if (command === 'pause' || command === 'resume') {
    const target = selectedTarget(value('--target'))
    const out = value('--out')
    if (!out) throw new Error('Provide a fresh --out directory.')
    console.log(JSON.stringify(await changeRatingMaintenance(target, command, out, undefined, storage)))
    return
  }

  if (command === 'preview') {
    const targetName = selectedTarget(value('--target'))
    const seasonId = value('--season')
    const out = value('--out')
    if (!seasonId || !out) throw new Error('Provide --season and a fresh --out directory.')
    await mkdir(out, { recursive: false })
    const target = resolveCloudflareTarget(targetName)
    const source = createCancellationSource(targetName, join(out, 'source'), storage)
    const before = await readRemoteMaintenance(targetName, storage)
    const now = Date.now()
    await writeOperationAudit(join(out, 'preview-started.json'), {
      target: targetName,
      seasonId,
      now,
      maintenance: before,
    })
    const { plan, roleDetails, ratings, original } = await createRecalculationPlan({
      source: {
        db: source.db,
        query: async (sql, params = []) => {
          const result = await source.read(sql, params)
          return result.results.rows.map(row =>
            Object.fromEntries(result.results.columns.map((name, i) => [name, row[i]])),
          )
        },
      },
      seasonId,
      now,
      target: {
        name: targetName,
        accountId: target.accountId,
        databaseId: target.d1.id,
        guildId: target.discord.guildId,
        ...(storage.location === 'local' ? { storage: 'local' as const } : {}),
      },
      maintenance: { state: before.state, generation: before.generation },
      usage: source.usage,
      ratingPolicy: change,
    })
    // The statements of the replay are not saved: they are many times larger than the plan. Their count and hash are.
    await writeOperationAudit(join(out, 'replay-statements.json'), original)
    // Compile every statement shape on D1 without running it, as the cancellation tool does.
    const shapes = new Map<string, CloudflareD1Statement>()
    for (const step of plan.steps)
      for (const statement of [...step.startGuards, ...step.guards, ...step.writes, ...step.checks])
        if (!shapes.has(statement.sql)) shapes.set(statement.sql, statement)
    for (const statement of plan.preflight.flat()) if (!shapes.has(statement.sql)) shapes.set(statement.sql, statement)
    // Read-only, so it can be split over as many requests as the size limits need.
    const compiled = []
    for (const batch of splitStatements(
      [...shapes.values()].map(statement => ({ ...statement, sql: `EXPLAIN ${statement.sql}` })),
    ))
      compiled.push(...(await source.client.d1Batch(batch)))
    await writeOperationAudit(
      join(out, 'd1-compiled.json'),
      compiled.map(result => result.meta),
    )
    if (compiled.some(result => result.meta?.rows_written !== 0))
      throw new Error('Unexpected database writes during SQL compilation.')
    await writePlanFile(join(out, 'plan.json'), plan)
    await writeFile(join(out, 'summary.md'), renderSummary(plan), { flag: 'wx' })
    await writeOperationAudit(join(out, 'role-preview.json'), {
      note: 'Private: names the players whose Discord role changes. Do not publish.',
      guilds: plan.roleChanges,
      players: roleDetails,
    })
    await writeOperationAudit(join(out, 'ratings.json'), {
      note: "Private: every player's rating after the change, by player id. Do not publish.",
      peaks: plan.peaks,
      ...ratings,
    })
    console.log(
      JSON.stringify(
        {
          plan: join(out, 'plan.json'),
          summary: join(out, 'summary.md'),
          digest: plan.digest,
          steps: plan.steps.length,
          counts: plan.counts,
          maintenance: before,
          usage: source.usage(),
        },
        null,
        2,
      ),
    )
    return
  }

  const planPath = value('--plan')
  if (!planPath) throw new Error('Provide --plan FILE.')
  const plan = await loadPlan(planPath, storage)
  const directory = dirname(resolve(planPath))
  const db = operationDatabase(plan.target as CloudflareTargetName, storage)

  if (command === 'status') {
    const attempt = attemptDirectory(planPath, 'status')
    const status = await planStatus(new RecalculationRunner(db, auditAt(attempt)), plan)
    console.log(
      JSON.stringify(
        { ...status, steps: status.steps.map(step => step.id + (step.done ? ': saved' : ': not saved')) },
        null,
        2,
      ),
    )
    return
  }

  if (command === 'apply') {
    if (plan.maintenanceState !== 'paused')
      throw new Error('Apply needs a plan made while rating writes were paused. Pause, then run preview again.')
    const attempt = attemptDirectory(planPath, 'apply')
    const runner = new RecalculationRunner(db, auditAt(attempt))
    await runner.audit.write('started.json', {
      digest: plan.digest,
      at: new Date().toISOString(),
      operationId: plan.operationId,
    })
    try {
      const outcome = await applyPlan(runner, plan, {
        progress: message => console.log(message),
        openingDigest: openingReader(plan, storage, attempt),
      })
      console.log(JSON.stringify({ ...outcome, usage: runner.usage, audit: attempt }, null, 2))
    } catch (error) {
      console.error(`Apply stopped: ${error instanceof Error ? error.message : String(error)}`)
      console.error(`Keep writes paused. Run status and review the failed check before continuing. Audit: ${attempt}`)
      process.exitCode = 1
    }
    return
  }

  const attempt = attemptDirectory(planPath, command!)
  const runner = new RecalculationRunner(db, auditAt(attempt))
  if (command === 'verify') {
    const saved = await verifyRecalculation(runner, plan, { openingDigest: openingReader(plan, storage, attempt) })
    // The season's own replay recalculates every game and refuses unless it reproduces what is saved.
    const source = createCancellationSource(plan.target as CloudflareTargetName, join(attempt, 'source'), storage)
    let replay = 'reproduced the saved events and ratings'
    try {
      await checkSeasonReplay(source.db, plan.seasonId, plan.now)
    } catch (error) {
      replay = `FAILED: ${error instanceof Error ? error.message : String(error)}`
    }
    const totals = await auditTotals(directory)
    const report = {
      digest: plan.digest,
      maintenance: saved.maintenance,
      maintenanceProblems: saved.maintenanceProblems,
      inputProblems: saved.inputProblems,
      stepsChecked: saved.checked,
      stepsDifferent: saved.failures,
      replay,
      applyTotals: totals,
      verifyUsage: runner.usage,
      replayUsage: source.usage(),
    }
    await writeOperationAudit(join(attempt, 'report.json'), report)
    console.log(JSON.stringify(report, null, 2))
    if (
      saved.failures.length ||
      saved.maintenanceProblems.length ||
      saved.inputProblems.length ||
      replay.startsWith('FAILED')
    )
      process.exitCode = 1
    return
  }

  const state = await readRemoteMaintenance(plan.target as CloudflareTargetName, storage)

  // release: let go of the lease of a finished recalculation, after checking all of it again.
  const saved = await verifyPlanState(runner, plan)
  if (saved.failures.length)
    throw new Error(
      `Some steps are not saved yet: ${saved.failures.map(item => item.id).join(', ')}. Run apply instead.`,
    )
  if (!state.writers) {
    console.log('The recalculation holds no lease. Nothing to release.')
    return
  }
  if (await openingChanged(plan, openingReader(plan, storage, attempt)))
    throw new Error('The previous season or the season start changed. Keep rating writes paused.')
  await runner.send('release', releaseStatements(plan))
  console.log('Released the recalculation lease. Rating writes stay paused until you resume them.')
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
