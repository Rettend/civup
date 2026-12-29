import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fixtureLocalTargetsFile, fixtureAlternateTarget } from './cloudflare-fixtures'

test('registration cannot fall back to independent shell identity or credentials', () => {
  const result = spawnSync(process.execPath, ['--no-env-file', 'apps/bot/src/register.ts'], {
    cwd: resolve('.'),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      DISCORD_APPLICATION_ID: fixtureAlternateTarget.discord.applicationId,
      ALLOWED_DISCORD_GUILD_ID: fixtureAlternateTarget.discord.guildId,
      DISCORD_TOKEN: 'synthetic-token',
      CIVUP_LOCAL_TARGETS_FILE: fixtureLocalTargetsFile,
    },
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Set CIVUP_TARGET explicitly')
  expect(result.stdout).not.toContain('Registering')
})

test.each([200, 403])('registration exits according to Discord response %i', status => {
  const directory = mkdtempSync(resolve(tmpdir(), 'registration-'))
  const source = resolve(directory, 'secrets.env')
  writeFileSync(
    source,
    'DISCORD_TOKEN=fixture-token\nDISCORD_APPLICATION_ID=wrong-id\nALLOWED_DISCORD_GUILD_ID=wrong-id\n',
  )
  const script = `
    globalThis.fetch = async (request, init) => {
      const url = String(request instanceof Request ? request.url : request)
      if (!url.endsWith('/applications/${fixtureAlternateTarget.discord.applicationId}/guilds/${fixtureAlternateTarget.discord.guildId}/commands')) throw new Error('Unexpected fixture request')
      const headers = new Headers(request instanceof Request ? request.headers : init?.headers)
      if (headers.get('authorization') !== 'Bot fixture-token') throw new Error('Registration used the wrong credential source')
      return new Response('${status === 200 ? '[]' : '{"message":"fixture denied"}'}', { status: ${status} })
    }
    await import('./apps/bot/src/register.ts')
  `
  try {
    const result = spawnSync(process.execPath, ['--no-env-file', '-e', script], {
      cwd: resolve('.'),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        CIVUP_TARGET: 'alternate',
        CIVUP_LOCAL_TARGETS_FILE: fixtureLocalTargetsFile,
        CIVUP_SECRET_SOURCE: source,
        DISCORD_TOKEN: 'wrong-token',
      },
    })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(status === 200 ? 0 : 1)
    expect(result.stdout.includes('Done!')).toBe(status === 200)
    if (status === 403) expect(result.stderr).toContain('fixture denied')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
