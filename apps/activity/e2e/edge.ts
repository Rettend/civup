import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, rmSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import { EDGE_PROFILE_PREFIX, killProcessTree } from './edge-cleanup'

// Edge processes this worker started and has not closed yet, with their profiles.
const runningEdges = new Map<number, string>()
let exitHooksInstalled = false

/**
 * Playwright ends a worker after a failure or timeout, sometimes before fixture teardown has closed the browser. Edge
 * would keep running without its worker, so the worker stops it on the way out. Exit handlers must be synchronous.
 */
function stopRunningEdgesNow() {
  for (const [pid, profile] of runningEdges) {
    killProcessTree(pid)
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {}
  }
  runningEdges.clear()
}

function installExitHooks() {
  if (exitHooksInstalled) return
  exitHooksInstalled = true
  process.on('exit', stopRunningEdgesNow)
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.once(signal, () => {
      stopRunningEdgesNow()
      process.exit(code)
    })
  }
}

/** Match gallery-shots: own the Edge process and use CDP so its Windows shutdown cannot stall the test runner. */
export async function startEdge() {
  const executable =
    process.env.EDGE_PATH ??
    [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    ].find(existsSync)
  if (!executable) throw new Error('Microsoft Edge not found. Set EDGE_PATH.')
  installExitHooks()
  const profile = await mkdtemp(join(tmpdir(), EDGE_PROFILE_PREFIX))
  const edge = spawn(
    executable,
    [
      '--headless=new',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-back-forward-cache',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--renderer-process-limit=3',
      '--hide-scrollbars',
      '--force-color-profile=srgb',
      '--force-device-scale-factor=1',
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  )
  edge.unref()
  if (edge.pid) runningEdges.set(edge.pid, profile)
  const close = async () => {
    if (edge.pid && edge.exitCode == null && edge.signalCode == null) {
      const exited = once(edge, 'exit')
      if (process.platform === 'win32') {
        await new Promise<void>(done => {
          execFile('taskkill', ['/pid', String(edge.pid), '/t', '/f'], { windowsHide: true, timeout: 3_000 }, () =>
            done(),
          )
        })
      }
      edge.kill('SIGKILL')
      await Promise.race([exited, setTimeout(1_000)])
    }
    if (edge.pid) runningEdges.delete(edge.pid)
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }).catch(() => {
      console.warn(`Could not remove the temporary Edge profile at ${profile}`)
    })
  }
  try {
    await once(edge, 'spawn')
    const portFile = join(profile, 'DevToolsActivePort')
    const deadline = Date.now() + 10_000
    while (edge.exitCode == null && Date.now() < deadline) {
      const port = (await readFile(portFile, 'utf8').catch(() => '')).split(/\r?\n/)[0]
      if (port) {
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5_000 })
        return {
          browser,
          async close() {
            try {
              await Promise.race([browser.close(), setTimeout(1_000)])
            } finally {
              await close()
            }
          },
        }
      }
      await setTimeout(50)
    }
    throw new Error('Microsoft Edge did not open its local debugging port.')
  } catch (error) {
    await close()
    throw error
  }
}
