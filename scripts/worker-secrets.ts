import type { CloudflareWorker } from '../config/cloudflare-targets'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import {
  cloudflareOptionalSecretKeys,
  cloudflareSecretKeys,
  resolveCloudflareTargetName,
} from '../config/cloudflare-targets'

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url))

export function targetSecretFile(target: string, root = repositoryRoot): string {
  return resolve(root, '.local/secrets', `${resolveCloudflareTargetName(target)}.env`)
}

export function parseEnvFile(contents: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null)
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    const quote = value[0]
    result[key] =
      value.length >= 2 && (quote === '"' || quote === "'") && value.at(-1) === quote ? value.slice(1, -1) : value
  }
  return result
}

export function readTargetSecrets(target: string, root = repositoryRoot, sourceFile?: string): Record<string, string> {
  const path = sourceFile ?? targetSecretFile(target, root)
  if (!existsSync(path)) throw new Error('Create .local/secrets/<target>.env with the selected target’s secrets.')
  return parseEnvFile(readFileSync(path, 'utf8'))
}

export function selectWorkerSecrets(
  worker: CloudflareWorker,
  source: Record<string, string>,
  requireAccounts = true,
): Record<string, string> {
  const selected: Record<string, string> = {}
  for (const key of [...cloudflareSecretKeys[worker], ...cloudflareOptionalSecretKeys[worker]]) {
    const value = source[key]?.trim()
    const required = cloudflareSecretKeys[worker].some(name => name === key) || requireAccounts
    if (!value && required) throw new Error(`Missing required ${worker} secret: ${key}`)
    if (value) selected[key] = value
  }
  // Ordinary bot commands work without accounts, but partial account setup is misleading.
  if (worker === 'bot' && !requireAccounts && selected.ACCOUNT_AUTH_SECRET && !selected.DISCORD_CLIENT_SECRET)
    throw new Error('Set DISCORD_CLIENT_SECRET with ACCOUNT_AUTH_SECRET to enable account sign-in.')
  if (selected.GAME_ANALYSIS_SECRET && selected.GAME_ANALYSIS_SECRET === selected.CIVUP_SECRET)
    throw new Error('Use different values for GAME_ANALYSIS_SECRET and CIVUP_SECRET.')
  return selected
}

export function assertNoAppEnvFiles(appRoot: string): void {
  if (!existsSync(appRoot)) return
  if (readdirSync(appRoot).some(name => /^(?:\.dev\.vars|\.env)(?:\..*)?$/i.test(name) && !/\.example$/i.test(name))) {
    throw new Error(
      'Retire app .dev.vars and .env files after backing them up. Use .local/secrets/<target>.env instead.',
    )
  }
}
