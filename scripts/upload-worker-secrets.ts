/* eslint-disable no-console */
import type { CloudflareTarget, CloudflareWorker } from '../config/cloudflare-targets'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { spawnSync } from 'bun'
import { resolveCloudflareTarget, resolveCloudflareTargetName } from '../config/cloudflare-targets'
import { readTargetSecrets, selectWorkerSecrets } from './worker-secrets'

export function secretUploadCommand(worker: CloudflareWorker, target: CloudflareTarget): string[] {
  const require = createRequire(new URL('../apps/bot/package.json', import.meta.url))
  const wrangler = resolve(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js')
  // cf beta.12 accepts only an argument or disk file for secrets, not stdin.
  return ['node', wrangler, 'secret', 'bulk', '--name', target.workers[worker]]
}

export function validateSecretUploads(workers: readonly CloudflareWorker[], source: Record<string, string>) {
  return workers.map(worker => ({ worker, selected: selectWorkerSecrets(worker, source) }))
}

function main(): number {
  const [requestedWorker, ...args] = process.argv.slice(2)
  if (requestedWorker !== 'bot' && requestedWorker !== 'activity' && requestedWorker !== 'both') {
    throw new Error(
      'Usage: bun scripts/upload-worker-secrets.ts <bot|activity|both> --target <name> [--env-file <path>] [--dry-run|--print-commands]',
    )
  }

  let targetName = process.env.CIVUP_TARGET
  let dryRun = false
  let printCommands = false
  let sourceFile: string | undefined
  for (let i = 0; i < args.length; i++) {
    const argument = args[i]
    if (argument === '--target') {
      targetName = args[++i]
      if (!targetName || targetName.startsWith('--')) throw new Error('--target requires a local target name.')
    } else if (argument === '--env-file') {
      sourceFile = args[++i]
      if (!sourceFile || sourceFile.startsWith('--')) throw new Error('--env-file requires a secret file path.')
      sourceFile = resolve(sourceFile)
    } else if (argument === '--dry-run') dryRun = true
    else if (argument === '--print-commands') printCommands = true
    else throw new Error(`Unknown secret upload option: ${argument}`)
  }

  const name = resolveCloudflareTargetName(targetName)
  const target = resolveCloudflareTarget(name, { localTargetsFile: process.env.CIVUP_LOCAL_TARGETS_FILE })
  const workers: CloudflareWorker[] = requestedWorker === 'both' ? ['bot', 'activity'] : [requestedWorker]
  const commands = workers.map(worker => ({ worker, cmd: secretUploadCommand(worker, target) }))
  if (printCommands) {
    console.log(JSON.stringify({ target: name, accountId: target.accountId, commands }, null, 2))
    return 0
  }

  const source = readTargetSecrets(name, undefined, sourceFile)
  // Validate every requested Worker before the first upload.
  const uploads = validateSecretUploads(workers, source).map(({ worker, selected }) => ({
    worker,
    selected,
    cmd: secretUploadCommand(worker, target),
  }))
  if (dryRun) {
    for (const { worker, selected } of uploads)
      console.log(`[secrets] validated ${Object.keys(selected).join(', ')} for ${name}/${worker}`)
    return 0
  }

  // Avoid discovering another target's project config. Only the chosen account
  // and Worker name reach Wrangler; the secret values travel over stdin.
  const cwd = mkdtempSync(join(tmpdir(), 'civup-worker-secrets-'))
  try {
    for (const { worker, cmd, selected } of uploads) {
      console.log(`[secrets] uploading ${Object.keys(selected).join(', ')} for ${name}/${worker}`)
      const result = spawnSync({
        cmd,
        cwd,
        env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: target.accountId, CIVUP_TARGET: name },
        stdin: new TextEncoder().encode(JSON.stringify(selected)),
        stdout: 'inherit',
        stderr: 'inherit',
      })
      if (result.exitCode !== 0) return result.exitCode ?? 1
    }
    return 0
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`[secrets] ${error instanceof Error ? error.message : 'Secret upload failed'}`)
    process.exitCode = 1
  }
}
