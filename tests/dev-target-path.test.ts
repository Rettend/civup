import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { cloudflareTargets, resolveCloudflareTarget } from '../config/cloudflare-targets'
import { fixtureAlternateTarget } from './cloudflare-fixtures'

interface CommandPlan {
  cmd: string[]
  cwd: string
  env: Record<string, string>
}

test('dev build, preview and live children keep the parent target path despite conflicting app-relative files', () => {
  const root = resolve('.')
  const directory = mkdtempSync(join(tmpdir(), 'civup-target-path-'))
  const filename = `${basename(directory)}.json`
  const source = join(directory, filename)
  const conflicts: string[] = []
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    CIVUP_LOCAL_TARGETS_FILE: filename,
    WRANGLER_SEND_METRICS: 'false',
  }
  try {
    writeFileSync(source, JSON.stringify({ alternate: fixtureAlternateTarget }))
    for (const worker of ['bot', 'activity']) {
      const conflict = resolve(root, `apps/${worker}`, filename)
      writeFileSync(conflict, JSON.stringify({ alternate: cloudflareTargets.standard }), { flag: 'wx' })
      conflicts.push(conflict)
    }
    for (const live of [false, true]) {
      const result = spawnSync(
        process.execPath,
        [
          '--no-env-file',
          resolve(root, 'scripts/dev.ts'),
          '--target',
          'alternate',
          '--rebuild-activity',
          '--no-tunnel',
          '--print-commands',
          ...(live ? ['--activity-live'] : []),
        ],
        {
          cwd: directory,
          env,
          encoding: 'utf8',
        },
      )
      expect(result.status, result.stderr).toBe(0)
      const plan = JSON.parse(result.stdout) as { build: CommandPlan; services: CommandPlan[] }
      for (const command of [plan.build, ...plan.services]) {
        expect(command.env.CIVUP_LOCAL_TARGETS_FILE).toBe(source)
        // This is also the exact normalized path used by parent artifact verification.
        expect(
          resolveCloudflareTarget('alternate', { localTargetsFile: command.env.CIVUP_LOCAL_TARGETS_FILE }).accountId,
        ).toBe(fixtureAlternateTarget.accountId)
        const args = command.cmd.slice(1)
        const separator = args.indexOf('--')
        args.splice(separator < 0 ? args.length : separator, 0, '--print-commands')
        const child = spawnSync(process.execPath, ['--no-env-file', ...args], {
          cwd: command.cwd,
          env: { ...env, ...command.env },
          encoding: 'utf8',
        })
        expect(child.status, child.stderr).toBe(0)
        expect(JSON.parse(child.stdout).target.accountId).toBe(fixtureAlternateTarget.accountId)
      }
    }
    // The deployment launcher also changes cwd to the repository before its children.
    const release = spawnSync(
      process.execPath,
      ['--no-env-file', resolve(root, 'scripts/deploy.ts'), '--print-commands'],
      { cwd: directory, env, encoding: 'utf8' },
    )
    expect(release.status, release.stderr).toBe(0)
    expect(JSON.parse(release.stdout).env.CIVUP_LOCAL_TARGETS_FILE).toBe(source)
  } finally {
    for (const conflict of conflicts) rmSync(conflict)
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
