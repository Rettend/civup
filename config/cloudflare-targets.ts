import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'

export type CloudflareTargetName = string
export type CloudflareWorker = 'bot' | 'activity'
export type CloudflareStorageLocation = 'local' | 'remote'

interface WorkerCompatibility {
  readonly compatibilityDate: string
  readonly compatibilityFlags: readonly string[]
}

export interface CloudflareTarget {
  readonly accountId: string
  readonly workers: { readonly bot: 'civup-bot'; readonly activity: 'civup-activity' }
  readonly discord: {
    readonly applicationId: string
    readonly publicKey: string
    readonly guildId: string
    readonly guildIds?: string
  }
  readonly activityOrigin: string
  readonly botOrigin?: string
  readonly d1: {
    readonly binding: 'DB'
    readonly name: string
    readonly id: string
    readonly migrationsDirectory: string
    readonly migrationsTable: string
    readonly migrationsPattern: string
  }
  readonly kv: { readonly binding: 'KV'; readonly id: string }
  readonly r2?: { readonly binding: 'AUTOSAVE_UPLOADS'; readonly name: string }
  readonly bot: WorkerCompatibility & {
    readonly keepVars: boolean
    readonly variables: Readonly<Record<string, string>> & { readonly ENABLE_DEBUG_LOBBY_FILL?: string }
    readonly fontGlobs: readonly string[]
  }
  readonly activity: WorkerCompatibility
}

export interface CloudflareProvisioningTarget {
  readonly accountId: string
  readonly d1: { readonly name: string }
  readonly r2?: { readonly name: string }
}

export interface CloudflareStorageSelection {
  readonly target: CloudflareTargetName
  readonly location: CloudflareStorageLocation
  readonly accountId: string
  readonly d1: CloudflareTarget['d1']
  readonly kv: CloudflareTarget['kv']
  readonly r2?: CloudflareTarget['r2']
  readonly persistenceDirectory: string | undefined
}

export type CloudflareLocalTargets = Readonly<Partial<Record<CloudflareTargetName, CloudflareTarget>>>

export interface CloudflareTargetOptions {
  readonly localTargets?: CloudflareLocalTargets
  readonly localTargetsFile?: string | URL
}

export interface CloudflareProvisioningTargetOptions extends Pick<CloudflareTargetOptions, 'localTargetsFile'> {
  readonly localTargets?: Readonly<Partial<Record<CloudflareTargetName, CloudflareProvisioningTarget>>>
}

const defaultLocalTargetsFile = new URL('./cloudflare-targets.local.json', import.meta.url)

function missingTargetMessage(name: CloudflareTargetName): string {
  return `${name} target settings are missing. Add a ${name} entry to config/cloudflare-targets.local.json.`
}

// Paths in shared target data are relative to the repository, not a caller's cwd.
export const cloudflareLocalPersistenceDirectory = 'apps/bot/.wrangler/state'
// Names only. Values live in .local/secrets/<target>.env.
export const cloudflareSecretKeys = {
  bot: ['DISCORD_TOKEN', 'CIVUP_SECRET'],
  activity: ['DISCORD_CLIENT_SECRET', 'CIVUP_SECRET'],
} as const

export const cloudflareOptionalSecretKeys = {
  bot: ['ACCOUNT_AUTH_SECRET', 'DISCORD_CLIENT_SECRET', 'GAME_ANALYSIS_SECRET'],
  activity: [],
} as const

const migrations = {
  migrationsDirectory: 'packages/db/migrations',
  migrationsTable: 'd1_migrations',
  migrationsPattern: '*.sql',
} as const

// These tags are deployed history. The cf 0.23 schema cannot represent them.
// Keep them until deployment tooling can preserve the existing namespaces.
export const botDurableObjectMigrations = [
  { tag: 'v3', newSqliteClasses: ['SessionDO'] },
  { tag: 'v4', newSqliteClasses: ['Activity'] },
  { tag: 'v5', newSqliteClasses: ['MaintenanceDO'] },
  { tag: 'v6', newSqliteClasses: ['MatchVoiceCoordinator'] },
] as const

export const botCronSchedules = ['0 * * * *', '*/15 * * * *', '*/5 * * * *'] as const

// Synthetic example only, never a deployment fallback. Importing performs no I/O
// or env loading. Deployment identities live in the ignored local JSON file.
export const cloudflareTargets = {
  standard: {
    accountId: '33333333333333333333333333333333',
    workers: { bot: 'civup-bot', activity: 'civup-activity' },
    discord: {
      applicationId: '3333333333333333333',
      publicKey: '0000000000000000000000000000000000000000000000000000000000000000',
      guildId: '4444444444444444444',
    },
    activityOrigin: 'https://activity.example.invalid',
    botOrigin: 'https://bot.example.invalid',
    d1: { binding: 'DB', name: 'civup', id: '33333333-3333-4333-8333-333333333333', ...migrations },
    kv: { binding: 'KV', id: '55555555555555555555555555555555' },
    r2: { binding: 'AUTOSAVE_UPLOADS', name: 'example-autosave-uploads' },
    bot: {
      compatibilityDate: '2025-02-19',
      compatibilityFlags: ['nodejs_compat'],
      keepVars: true,
      variables: { ENABLE_DEBUG_LOBBY_FILL: '1' },
      fontGlobs: ['**/*.woff2'],
    },
    activity: { compatibilityDate: '2025-01-01', compatibilityFlags: [] },
  },
} as const satisfies Readonly<Partial<Record<CloudflareTargetName, CloudflareTarget>>>

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Local target settings need an object for ${field}.`)
  }
  return value as Record<string, unknown>
}

function string(value: unknown, field: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || !value.trim() || (pattern && !pattern.test(value))) {
    throw new Error(`Local target settings have an invalid ${field}.`)
  }
  return value
}

function httpsOrigin(value: unknown, field: string): string {
  const text = string(value, field)
  const origin = URL.parse(text)
  if (origin?.protocol !== 'https:' || origin.origin !== text)
    throw new Error(`Local target settings need an HTTPS ${field}.`)
  return text
}

function strings(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim())) {
    throw new Error(`Local target settings need a list of strings for ${field}.`)
  }
  return value
}

function identity<const T extends string>(value: unknown, expected: T, field: string): T {
  if (value !== expected) throw new Error(`Local target settings have an invalid ${field}.`)
  return expected
}

function compatibility(value: unknown, field: string): WorkerCompatibility {
  const config = object(value, field)
  return {
    compatibilityDate: string(config.compatibilityDate, `${field}.compatibilityDate`, /^\d{4}-\d{2}-\d{2}$/),
    compatibilityFlags: strings(config.compatibilityFlags, `${field}.compatibilityFlags`),
  }
}

function parseCloudflareTarget(settings: unknown, targetName: CloudflareTargetName): CloudflareTarget {
  const target = object(settings, targetName)
  const workers = object(target.workers, 'workers')
  const discord = object(target.discord, 'discord')
  const d1 = object(target.d1, 'd1')
  const kv = object(target.kv, 'kv')
  const bot = object(target.bot, 'bot')
  const variables = Object.fromEntries(
    Object.entries(object(bot.variables, 'bot.variables')).map(([key, value]) => {
      if (
        [...Object.values(cloudflareSecretKeys), ...Object.values(cloudflareOptionalSecretKeys)].some(keys =>
          keys.some(name => name === key),
        )
      ) {
        throw new Error('Keep secret values out of the local target settings. Use .local/secrets/<target>.env.')
      }
      if (
        [
          'ACTIVITY_PUBLIC_ORIGIN',
          'ACCOUNT_PUBLIC_ORIGIN',
          'ACCOUNT_DESKTOP_CALLBACK',
          'ACCOUNT_TRUSTED_ORIGINS',
          'ALLOWED_DISCORD_GUILD_ID',
          'ALLOWED_DISCORD_GUILD_IDS',
          'DISCORD_APPLICATION_ID',
          'DISCORD_CLIENT_ID',
          'DISCORD_PUBLIC_KEY',
        ].includes(key)
      ) {
        throw new Error('Put Discord and Activity settings in their named target fields, not bot.variables.')
      }
      return [key, string(value, `bot.variables.${key}`)]
    }),
  )
  if (typeof bot.keepVars !== 'boolean') throw new Error('Local target settings need a boolean for bot.keepVars.')
  const activityOrigin = httpsOrigin(target.activityOrigin, 'activityOrigin')
  const r2 = target.r2 === undefined ? undefined : object(target.r2, 'r2')
  return {
    accountId: string(target.accountId, 'accountId', /^[a-f0-9]{32}$/),
    workers: {
      bot: identity(workers.bot, 'civup-bot', 'workers.bot'),
      activity: identity(workers.activity, 'civup-activity', 'workers.activity'),
    },
    discord: {
      applicationId: string(discord.applicationId, 'discord.applicationId', /^\d{17,20}$/),
      publicKey: string(discord.publicKey, 'discord.publicKey', /^[a-f0-9]{64}$/),
      guildId: string(discord.guildId, 'discord.guildId', /^\d{17,20}$/),
      ...(discord.guildIds === undefined
        ? {}
        : { guildIds: string(discord.guildIds, 'discord.guildIds', /^\d{17,20}(,\d{17,20})*$/) }),
    },
    activityOrigin,
    ...(target.botOrigin === undefined ? {} : { botOrigin: httpsOrigin(target.botOrigin, 'botOrigin') }),
    d1: {
      binding: identity(d1.binding, 'DB', 'd1.binding'),
      name: string(d1.name, 'd1.name'),
      id: string(d1.id, 'd1.id', /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/),
      migrationsDirectory: string(d1.migrationsDirectory, 'd1.migrationsDirectory'),
      migrationsTable: string(d1.migrationsTable, 'd1.migrationsTable'),
      migrationsPattern: string(d1.migrationsPattern, 'd1.migrationsPattern'),
    },
    kv: { binding: identity(kv.binding, 'KV', 'kv.binding'), id: string(kv.id, 'kv.id', /^[a-f0-9]{32}$/) },
    ...(r2 === undefined
      ? {}
      : {
          r2: {
            binding: identity(r2.binding, 'AUTOSAVE_UPLOADS', 'r2.binding'),
            name: string(r2.name, 'r2.name'),
          },
        }),
    bot: {
      ...compatibility(bot, 'bot'),
      keepVars: bot.keepVars,
      variables,
      fontGlobs: strings(bot.fontGlobs, 'bot.fontGlobs'),
    },
    activity: compatibility(target.activity, 'activity'),
  }
}

export function parseCloudflareLocalTargets(value: unknown): CloudflareLocalTargets {
  const root = object(value, 'targets')
  return Object.fromEntries(
    Object.entries(root).map(([name, settings]) => [
      resolveCloudflareTargetName(name),
      parseCloudflareTarget(settings, name),
    ]),
  )
}

function readCloudflareLocalTargets(file: string | URL = defaultLocalTargetsFile): unknown {
  const path = file instanceof URL ? fileURLToPath(file) : file
  if (!/\.json$/i.test(path)) throw new Error('Local target settings must be a JSON file.')
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      throw new Error(
        `Local target settings were not found at ${path}. Copy config/cloudflare-targets.local.example.json to config/cloudflare-targets.local.json and fill in your local settings.`,
      )
    }
    throw new Error(`Could not read local target settings at ${path}.`, { cause: error })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    throw new Error(`Local target settings are not valid JSON: ${path}.`)
  }
  return parsed
}

export function loadCloudflareLocalTargets(file: string | URL = defaultLocalTargetsFile): CloudflareLocalTargets {
  return parseCloudflareLocalTargets(readCloudflareLocalTargets(file))
}

export function resolveCloudflareTargetName(value: string | undefined): CloudflareTargetName {
  if (value === undefined || value === '') throw new Error('Set CIVUP_TARGET explicitly to a local target name.')
  if (
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) ||
    value === 'prototype' ||
    Object.hasOwn(Object.prototype, value)
  ) {
    throw new Error(
      'Use a target name with lowercase letters, numbers, and single hyphens, starting with a letter. Reserved object names are not allowed.',
    )
  }
  return value
}

export function resolveCloudflareTarget(
  value: string | undefined,
  options: CloudflareTargetOptions = {},
): CloudflareTarget {
  const name = resolveCloudflareTargetName(value)
  const local = options.localTargets ?? object(readCloudflareLocalTargets(options.localTargetsFile), 'targets')
  const target = Object.hasOwn(local, name) ? local[name] : undefined
  if (target === undefined) throw new Error(missingTargetMessage(name))
  // A copied example can still contain unfinished settings for other targets.
  return parseCloudflareTarget(target, name)
}

function provisioningTarget(value: unknown, name: CloudflareTargetName): CloudflareProvisioningTarget {
  const target = object(value, name)
  const d1 = object(target.d1, 'd1')
  const r2 = target.r2 === undefined ? undefined : object(target.r2, 'r2')
  return {
    accountId: string(target.accountId, 'accountId', /^[a-f0-9]{32}$/),
    d1: { name: string(d1.name, 'd1.name') },
    ...(r2 === undefined ? {} : { r2: { name: string(r2.name, 'r2.name') } }),
  }
}

// Resource creation needs names and an account, not existing storage IDs or
// Worker settings. Deployment and migrations still use the full target.
export function resolveCloudflareProvisioningTarget(
  value: string | undefined,
  options: CloudflareProvisioningTargetOptions = {},
): CloudflareProvisioningTarget {
  const name = resolveCloudflareTargetName(value)
  const local = object(options.localTargets ?? readCloudflareLocalTargets(options.localTargetsFile), 'targets')
  if (!Object.hasOwn(local, name) || local[name] === undefined) throw new Error(missingTargetMessage(name))
  return provisioningTarget(local[name], name)
}

function commonPublicVariables(target: CloudflareTarget) {
  return {
    ACTIVITY_PUBLIC_ORIGIN: target.activityOrigin,
    ALLOWED_DISCORD_GUILD_ID: target.discord.guildId,
  }
}

function botPublicVariables(target: CloudflareTarget) {
  return {
    ...commonPublicVariables(target),
    ACCOUNT_PUBLIC_ORIGIN: target.activityOrigin,
    ACCOUNT_DESKTOP_CALLBACK: 'civup://oauth/callback',
    ACCOUNT_TRUSTED_ORIGINS: 'http://tauri.localhost,tauri://localhost',
    DISCORD_APPLICATION_ID: target.discord.applicationId,
    DISCORD_PUBLIC_KEY: target.discord.publicKey,
    ...(target.discord.guildIds === undefined ? {} : { ALLOWED_DISCORD_GUILD_IDS: target.discord.guildIds }),
    ...target.bot.variables,
  }
}

function activityPublicVariables(target: CloudflareTarget) {
  return { ...commonPublicVariables(target), DISCORD_CLIENT_ID: target.discord.applicationId }
}

export function cloudflarePublicVariables(
  target: CloudflareTarget,
  worker: 'bot',
): ReturnType<typeof botPublicVariables>
export function cloudflarePublicVariables(
  target: CloudflareTarget,
  worker: 'activity',
): ReturnType<typeof activityPublicVariables>
export function cloudflarePublicVariables(target: CloudflareTarget, worker: CloudflareWorker): Record<string, string>
export function cloudflarePublicVariables(target: CloudflareTarget, worker: CloudflareWorker) {
  return worker === 'bot' ? botPublicVariables(target) : activityPublicVariables(target)
}

// Transport is a separate, required choice. Selecting a target never implies remote.
export function resolveCloudflareStorage(
  value: string | undefined,
  location: CloudflareStorageLocation,
  options: CloudflareTargetOptions = {},
): CloudflareStorageSelection {
  if (location !== 'local' && location !== 'remote') throw new Error('Choose local or remote storage explicitly.')
  const name = resolveCloudflareTargetName(value)
  const target = resolveCloudflareTarget(name, options)
  return {
    target: name,
    location,
    accountId: target.accountId,
    d1: target.d1,
    kv: target.kv,
    r2: target.r2,
    persistenceDirectory: location === 'local' ? cloudflareLocalPersistenceDirectory : undefined,
  }
}
