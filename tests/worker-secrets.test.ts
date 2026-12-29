import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { resolveCloudflareTarget } from '../config/cloudflare-targets'
import { secretUploadCommand, validateSecretUploads } from '../scripts/upload-worker-secrets'
import { parseEnvFile, selectWorkerSecrets, targetSecretFile } from '../scripts/worker-secrets'
import { fixtureTargetOptions, fixtureLocalTargetsFile } from './cloudflare-fixtures'

describe('Worker secret uploads', () => {
  test('combined command plans are credential-free and do not read a source file', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        'scripts/upload-worker-secrets.ts',
        'both',
        '--target',
        'alternate',
        '--env-file',
        'missing-synthetic.env',
        '--print-commands',
      ],
      {
        cwd: resolve('.'),
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          CIVUP_LOCAL_TARGETS_FILE: fixtureLocalTargetsFile,
          DISCORD_TOKEN: 'must-not-print',
          CLOUDFLARE_API_TOKEN: 'must-not-print',
        },
      },
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('must-not-print')
    expect(JSON.parse(result.stdout).commands.map((command: { worker: string }) => command.worker)).toEqual([
      'bot',
      'activity',
    ])
  })

  test('one shared file is selected by target, never by Worker or build mode', () => {
    expect(targetSecretFile('alternate', 'synthetic-root')).toBe(resolve('synthetic-root/.local/secrets/alternate.env'))
    expect(() => targetSecretFile('../outside')).toThrow('Use a target name')
  })

  test('combined upload validates the full account setup before returning any upload work', () => {
    expect(() =>
      validateSecretUploads(['activity', 'bot'], {
        DISCORD_CLIENT_SECRET: 'synthetic-client',
        CIVUP_SECRET: 'synthetic-shared',
        DISCORD_TOKEN: 'synthetic-bot',
      }),
    ).toThrow('ACCOUNT_AUTH_SECRET')
    const uploads = validateSecretUploads(['bot', 'activity'], {
      DISCORD_CLIENT_SECRET: 'synthetic-client',
      CIVUP_SECRET: 'synthetic-shared',
      DISCORD_TOKEN: 'synthetic-bot',
      ACCOUNT_AUTH_SECRET: 'synthetic-account',
      GAME_ANALYSIS_SECRET: 'synthetic-analysis',
      UNRELATED: 'must-not-upload',
    })
    expect(uploads).toHaveLength(2)
    for (const upload of uploads) expect(upload.selected).not.toHaveProperty('UNRELATED')
    expect(uploads[0]!.selected.ACCOUNT_AUTH_SECRET).not.toBe(uploads[0]!.selected.CIVUP_SECRET)
  })

  test('uploads only the chosen Worker secrets from a mixed environment file', () => {
    const source = parseEnvFile(`
      # Public registration values must not overwrite Worker variables.
      DISCORD_APPLICATION_ID=public-application
      ALLOWED_DISCORD_GUILD_ID=public-guild
      DISCORD_TOKEN="bot=token"
      DISCORD_CLIENT_SECRET='activity-secret'
      CIVUP_SECRET=shared-secret
      ACCOUNT_AUTH_SECRET=account-signing-secret
      GAME_ANALYSIS_SECRET=analysis-processor-secret
    `)

    expect(selectWorkerSecrets('bot', source)).toEqual({
      DISCORD_TOKEN: 'bot=token',
      CIVUP_SECRET: 'shared-secret',
      DISCORD_CLIENT_SECRET: 'activity-secret',
      ACCOUNT_AUTH_SECRET: 'account-signing-secret',
      GAME_ANALYSIS_SECRET: 'analysis-processor-secret',
    })
    expect(selectWorkerSecrets('activity', source)).toEqual({
      DISCORD_CLIENT_SECRET: 'activity-secret',
      CIVUP_SECRET: 'shared-secret',
    })
  })

  test('rejects reusing the shared proxy secret for analysis', () => {
    expect(() =>
      selectWorkerSecrets(
        'bot',
        {
          DISCORD_TOKEN: 'synthetic-bot',
          CIVUP_SECRET: 'synthetic-shared',
          GAME_ANALYSIS_SECRET: ' synthetic-shared ',
        },
        false,
      ),
    ).toThrow('Use different values for GAME_ANALYSIS_SECRET and CIVUP_SECRET.')
  })

  test('requires the entire secret set before uploading', () => {
    expect(() => selectWorkerSecrets('bot', { DISCORD_TOKEN: 'bot-secret', CIVUP_SECRET: '  ' })).toThrow(
      'CIVUP_SECRET',
    )
    expect(() => selectWorkerSecrets('activity', { CIVUP_SECRET: 'shared' })).toThrow('DISCORD_CLIENT_SECRET')
    expect(
      selectWorkerSecrets(
        'bot',
        { DISCORD_TOKEN: 'bot-secret', CIVUP_SECRET: 'shared', ACCOUNT_AUTH_SECRET: ' ' },
        false,
      ),
    ).toEqual({ DISCORD_TOKEN: 'bot-secret', CIVUP_SECRET: 'shared' })
    expect(() => selectWorkerSecrets('bot', { DISCORD_TOKEN: 'bot-secret', CIVUP_SECRET: 'shared' })).toThrow(
      'ACCOUNT_AUTH_SECRET',
    )
  })

  test('selects the supplied Worker name without putting secrets in arguments', () => {
    const target = resolveCloudflareTarget('standard', fixtureTargetOptions)
    const command = secretUploadCommand('activity', target)
    expect(command.slice(2)).toEqual(['secret', 'bulk', '--name', target.workers.activity])
    expect(command).not.toContain('--config')
    expect(command).not.toContain('--body')
    expect(command).not.toContain('--file')
  })
})
