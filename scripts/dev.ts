/* eslint-disable no-console */
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'bun'
import { resolveCloudflareTarget, resolveCloudflareTargetName } from '../config/cloudflare-targets.ts'
import { verifyWorkerArtifact } from './cloudflare-worker/artifacts.ts'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const botRoot = resolve(repoRoot, 'apps', 'bot')
const activityRoot = resolve(repoRoot, 'apps', 'activity')
const activityPreviewEntry = resolve(
  activityRoot,
  '.cloudflare',
  'output',
  'v0',
  'workers',
  'default',
  'assets',
  'index.html',
)
const workerAdapter = resolve(repoRoot, 'scripts/cloudflare-worker.ts')

interface Service {
  name: string
  cmd: string[]
  cwd: string
  env: Record<string, string>
}

const processes: Array<{ name: string; proc: ReturnType<typeof spawn> }> = []

const rebuildActivity = process.argv.includes('--rebuild-activity')
const activityLive = process.argv.includes('--activity-live')
const noTunnel = process.argv.includes('--no-tunnel')
const printCommands = process.argv.includes('--print-commands')
const targetIndex = process.argv.indexOf('--target')
const targetName = resolveCloudflareTargetName(
  targetIndex < 0 ? process.env.CIVUP_TARGET : process.argv[targetIndex + 1],
)
const localTargetsFile = process.env.CIVUP_LOCAL_TARGETS_FILE
  ? resolve(process.env.CIVUP_LOCAL_TARGETS_FILE)
  : undefined
const targetEnvironment: Record<string, string> = localTargetsFile ? { CIVUP_LOCAL_TARGETS_FILE: localTargetsFile } : {}
const activityBuild: Service = {
  name: 'activity build',
  cmd: ['bun', workerAdapter, 'build', 'activity', '--target', targetName, '--mode', 'development'],
  cwd: activityRoot,
  env: targetEnvironment,
}

const activityCommand = activityLive
  ? ['bun', workerAdapter, 'live', 'activity', '--target', targetName, '--', '--force', '--strictPort']
  : ['bun', workerAdapter, 'preview', 'activity', '--target', targetName]

const services: Service[] = [
  {
    name: 'bot',
    cwd: botRoot,
    cmd: ['bun', workerAdapter, 'dev', 'bot', '--target', targetName],
    env: targetEnvironment,
  },
  {
    name: 'activity',
    cwd: activityRoot,
    cmd: activityCommand,
    env: targetEnvironment,
  },
  ...(noTunnel
    ? []
    : [
        {
          name: 'tunnel',
          cwd: repoRoot,
          cmd: ['cloudflared', '--config', 'cloudflared.dev.yml', 'tunnel', 'run', 'civup-dev'],
          env: targetEnvironment,
        },
      ]),
]

if (printCommands) {
  console.log(
    JSON.stringify({ rebuildActivity, build: rebuildActivity ? activityBuild : undefined, services }, null, 2),
  )
  process.exit(0)
}

let shuttingDown = false

if (rebuildActivity) {
  runCommand(activityBuild)
} else if (!activityLive && !existsSync(activityPreviewEntry)) {
  console.error('[dev] Activity preview bundle is missing. Run `bun run dev:new` or `bun run a:dev:new` first.')
  process.exit(1)
}

// Check cached output before starting the bot or tunnel. A production build or
// a partial failed build is not a usable development preview.
if (!activityLive) {
  try {
    verifyWorkerArtifact(activityRoot, {
      targetName,
      target: resolveCloudflareTarget(targetName, { localTargetsFile }),
      worker: 'activity',
      mode: 'development',
    })
  } catch (error) {
    console.error(
      `[dev] ${error instanceof Error ? error.message : 'Activity preview build could not be checked.'} Run \`bun run dev:new\` to rebuild it.`,
    )
    process.exit(1)
  }
}

function killProcessTree(pid: number) {
  if (process.platform === 'win32') {
    spawnSync({
      cmd: ['taskkill', '/PID', String(pid), '/T', '/F'],
      stdout: 'ignore',
      stderr: 'ignore',
    })
    return
  }

  try {
    process.kill(pid, 'SIGTERM')
  } catch {}
}

function shutdown(code: number) {
  if (shuttingDown) return
  shuttingDown = true

  for (const { proc } of processes) if (proc.pid) killProcessTree(proc.pid)

  process.exit(code)
}

for (const svc of services) {
  const proc = spawn({
    cmd: svc.cmd,
    cwd: svc.cwd,
    env: { ...process.env, ...svc.env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  processes.push({ name: svc.name, proc })
  pipeProcessOutput(svc.name, proc.stdout, false)
  pipeProcessOutput(svc.name, proc.stderr, true)

  void proc.exited.then(exitCode => {
    if (shuttingDown) return

    if (exitCode !== 0) {
      console.error(`[dev] ${svc.name} exited with code ${exitCode}`)
      shutdown(exitCode || 1)
      return
    }

    console.warn(`[dev] ${svc.name} exited; stopping remaining services`)
    shutdown(0)
  })
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))

if (process.platform === 'win32') {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  rl.on('SIGINT', () => {
    process.emit('SIGINT')
  })
}

await Promise.all(processes.map(({ proc }) => proc.exited))

function runCommand({ name, cmd, cwd, env }: Service) {
  console.warn(`[dev] Running ${name}...`)
  const result = spawnSync({
    cmd,
    cwd,
    env: { ...process.env, ...env },
    stdout: 'inherit',
    stderr: 'inherit',
  })

  if (result.exitCode !== 0) {
    console.error(`[dev] ${name} failed with code ${result.exitCode ?? 1}`)
    process.exit(result.exitCode ?? 1)
  }
}

function pipeProcessOutput(name: string, stream: ReadableStream<Uint8Array> | null | undefined, isError: boolean) {
  if (!stream) return

  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  void (async () => {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += sanitizeOutput(decoder.decode(value, { stream: true }))
      buffer = flushOutputBuffer(name, buffer, isError, false)
    }

    buffer += sanitizeOutput(decoder.decode())
    flushOutputBuffer(name, buffer, isError, true)
  })()
}

function flushOutputBuffer(name: string, buffer: string, isError: boolean, flushRemainder: boolean): string {
  const lines = buffer.split('\n')
  const pending = flushRemainder ? '' : (lines.pop() ?? '')

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (line.length === 0) continue
    const prefix = isError ? `[${name}:stderr]` : `[${name}]`
    console.log(`${prefix} ${line}`)
  }

  return pending
}

function sanitizeOutput(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\r/g, '\n')
  )
}
