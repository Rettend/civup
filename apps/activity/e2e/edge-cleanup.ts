import { spawnSync } from 'node:child_process'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Every Edge the end-to-end tests start uses a temporary profile whose folder name starts with this. */
export const EDGE_PROFILE_PREFIX = 'civup-e2e-edge-'

interface ProcessInfo {
  ProcessId: number
  ParentProcessId: number
  Created: number
  CommandLine?: string | null
}

/** Ends a process and everything it started, waiting until Windows has done so. */
export function killProcessTree(pid: number) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 })
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {}
}

function listProcesses(): ProcessInfo[] {
  // Every process, so each test Edge can be checked for a living parent. The command line is only kept for Edge.
  const script = [
    'Get-CimInstance Win32_Process |',
    "Select-Object ProcessId, ParentProcessId, @{n='Created';e={$_.CreationDate.ToFileTimeUtc()}},",
    "@{n='CommandLine';e={if ($_.Name -eq 'msedge.exe') { $_.CommandLine } else { $null }}} |",
    'ConvertTo-Json -Compress',
  ].join(' ')
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0 || !result.stdout.trim()) return []
  const parsed = JSON.parse(result.stdout) as ProcessInfo | ProcessInfo[]
  return Array.isArray(parsed) ? parsed : [parsed]
}

/**
 * Stops test Edge processes whose owner is gone, such as a test worker that was killed before its teardown ran, and
 * deletes their profiles. Edge started by a test run that is still going, for example in another checkout, keeps
 * running because its parent process is still alive.
 */
export function stopOrphanedTestEdges(): { stopped: number; profilesRemoved: number } {
  let stopped = 0
  const liveProfiles = new Set<string>()
  if (process.platform === 'win32') {
    const processes = listProcesses()
    const byId = new Map(processes.map(info => [info.ProcessId, info]))
    const isTestEdge = (info: ProcessInfo) => info.CommandLine?.includes(EDGE_PROFILE_PREFIX) === true
    // A parent that started after the child has the dead parent's reused process ID.
    const hasLivingParent = (info: ProcessInfo) => {
      const parent = byId.get(info.ParentProcessId)
      return parent != null && parent.Created <= info.Created
    }
    const orphans = processes.filter(info => isTestEdge(info) && !hasLivingParent(info))
    for (const orphan of orphans) {
      killProcessTree(orphan.ProcessId)
      stopped += 1
    }
    const orphanIds = new Set(orphans.map(info => info.ProcessId))
    for (const info of processes) {
      if (!isTestEdge(info) || orphanIds.has(info.ProcessId)) continue
      const profile = info.CommandLine?.match(/--user-data-dir="?([^"\s]+)/)?.[1]
      if (profile) liveProfiles.add(profile.split(/[\\/]/).pop()!)
    }
  }

  let profilesRemoved = 0
  const now = Date.now()
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(EDGE_PROFILE_PREFIX) || liveProfiles.has(name)) continue
    const path = join(tmpdir(), name)
    try {
      // A profile this new may belong to an Edge another run is starting right now.
      if (now - statSync(path).mtimeMs < 60_000) continue
      rmSync(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
      profilesRemoved += 1
    } catch {}
  }
  return { stopped, profilesRemoved }
}
