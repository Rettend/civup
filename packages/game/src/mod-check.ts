import type { LeaderDataVersion } from './types.ts'
import {
  betaLeaderDataVersionLabel,
  liveLeaderDataVersionLabel,
  normalizeAvailableLeaderDataVersion,
} from './leader-data-meta.ts'

/** A mod as Civ VI lists it in its mod database. */
export interface InstalledMod {
  id: string
  version: number
  name: string
  enabled: boolean
  /** False only when the mod declares that it does not affect saved games, such as UI mods. */
  gameplay: boolean
}

export type RequiredModKey = 'bbg' | 'mph' | 'bbm' | 'huts'
export type ModCheckStatus = 'ok' | 'warning' | 'problem'
export const MOD_CHECK_ITEMS = [
  'bbg-missing',
  'bbg-off',
  'bbg-version',
  'mph-missing',
  'mph-off',
  'bbm-missing',
  'bbm-off',
  'huts-missing',
  'huts-off',
  'extra-mods',
  'mods-unreadable',
  'bge-missing',
  'bge-update',
  'logging-off',
] as const
export type ModCheckItem = (typeof MOD_CHECK_ITEMS)[number]

const PROBLEMS = new Set<ModCheckItem>([
  'bbg-missing',
  'bbg-off',
  'bbg-version',
  'mph-missing',
  'mph-off',
  'extra-mods',
])

export interface ModCheckReport {
  status: ModCheckStatus
  items: ModCheckItem[]
}

const BBG_LIVE_ID = 'cb84075d-5007-4207-b662-c35a5f7be260'
/** Every BBG beta has its own id, and only the last two characters differ. */
const BBG_ID = /^cb84075d-5007-4207-b662-c35a5f7be2[0-9a-f]{2}$/
const MPH_ID = '619ac86e-d99d-4bf3-b8f0-8c5b8c402567'
const BBM_ID = 'c88cba8b-8311-4d35-90c3-51a4a5d66542'
const HUTS_ID = '1745e7c5-caca-4aaa-bd3f-82e691b80e3a'
/** Gameplay mods a lobby may have on without being asked for. */
const ALLOWED_GAMEPLAY_IDS = new Set(['2a0aa96a-a31c-4ce2-87ec-09152f6f3e00'])

export interface RequiredMod {
  key: RequiredModKey
  /** Whether this is a copy of the mod, in any version. */
  is: (id: string) => boolean
  /** Whether a copy is a version the lobby can use. */
  fits: (mod: InstalledMod) => boolean
  /** Mod database version the lobby expects, or null when any version is fine. */
  version: number | null
}

/** BBG writes its version as major * 10000 + minor * 100 + patch, so 7.5.1 is 70501. */
export function bbgVersionNumber(label: string): number | null {
  const parts = label.split('.').map(Number)
  if (parts.length < 2 || parts.length > 3 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 99))
    return null
  const [major = 0, minor = 0, patch = 0] = parts
  return major * 10_000 + minor * 100 + patch
}

export function formatModVersion(key: RequiredModKey, version: number): string {
  if (key !== 'bbg' || version < 10_000) return String(version)
  return `${Math.floor(version / 10_000)}.${Math.floor(version / 100) % 100}.${version % 100}`
}

/** A later patch of the same BBG version is fine, so a new 7.6 beta needs no app update. */
function fitsBbg(mod: InstalledMod, version: LeaderDataVersion): boolean {
  const label = version === 'beta' ? betaLeaderDataVersionLabel : liveLeaderDataVersionLabel
  const expected = label ? bbgVersionNumber(label) : null
  if ((mod.id.toLowerCase() === BBG_LIVE_ID) !== (version === 'live')) return false
  if (expected == null) return true
  return Math.floor(mod.version / 100) === Math.floor(expected / 100) && mod.version >= expected
}

/** The mods a lobby needs. Outside a lobby, leave out the version to accept the live BBG and its beta. */
export function requiredMods(leaderDataVersion?: LeaderDataVersion): RequiredMod[] {
  const versions = leaderDataVersion
    ? [normalizeAvailableLeaderDataVersion(leaderDataVersion)]
    : [...new Set([normalizeAvailableLeaderDataVersion('live'), normalizeAvailableLeaderDataVersion('beta')])]
  const label = versions[0] === 'beta' ? betaLeaderDataVersionLabel : liveLeaderDataVersionLabel
  const anyVersion = (key: RequiredModKey, wanted: string): RequiredMod => ({
    key,
    is: id => id.toLowerCase() === wanted,
    fits: () => true,
    version: null,
  })
  return [
    {
      key: 'bbg',
      is: id => BBG_ID.test(id.toLowerCase()),
      fits: mod => versions.some(version => fitsBbg(mod, version)),
      version: label ? bbgVersionNumber(label) : null,
    },
    anyVersion('mph', MPH_ID),
    anyVersion('bbm', BBM_ID),
    anyVersion('huts', HUTS_ID),
  ]
}

export function isRequiredMod(mod: InstalledMod): boolean {
  return requiredMods().some(required => required.is(mod.id))
}

export type RequiredModState = 'ok' | 'missing' | 'off' | 'version'
export interface RequiredModResult {
  key: RequiredModKey
  state: RequiredModState
  expected: number | null
  /** The version found, preferring one that is turned on. */
  found: number | null
}
export interface ModComparison {
  required: RequiredModResult[]
  extra: InstalledMod[]
}

export function compareMods(mods: readonly InstalledMod[], required: readonly RequiredMod[]): ModComparison {
  const results = required.map((mod): RequiredModResult => {
    const copies = mods.filter(installed => mod.is(installed.id))
    const on = copies.filter(copy => copy.enabled)
    const base = { key: mod.key, expected: mod.version }
    const usable = on.find(mod.fits)
    if (usable) return { ...base, state: 'ok', found: usable.version }
    if (on.length) return { ...base, state: 'version', found: on[0]!.version }
    const ready = copies.find(mod.fits)
    if (ready) return { ...base, state: 'off', found: ready.version }
    if (copies.length) return { ...base, state: 'version', found: copies[0]!.version }
    return { ...base, state: 'missing', found: null }
  })
  const extra = mods.filter(
    mod =>
      mod.enabled &&
      mod.gameplay &&
      !required.some(entry => entry.is(mod.id)) &&
      !ALLOWED_GAMEPLAY_IDS.has(mod.id.toLowerCase()),
  )
  return { required: results, extra }
}

export interface LocalModCheck {
  /** Null when the mod list could not be read. */
  mods: readonly InstalledMod[] | null
  /** Null when the game folder is unknown. */
  bge: { installed: boolean; update: boolean } | null
  logging: boolean | null
}

export function modCheckItems(check: LocalModCheck, leaderDataVersion: LeaderDataVersion = 'live'): ModCheckItem[] {
  const items: ModCheckItem[] = []
  if (check.mods) {
    const comparison = compareMods(check.mods, requiredMods(leaderDataVersion))
    for (const result of comparison.required) {
      if (result.state === 'missing') items.push(`${result.key}-missing`)
      else if (result.state === 'off') items.push(`${result.key}-off`)
      else if (result.state === 'version') items.push(result.key === 'bbg' ? 'bbg-version' : `${result.key}-off`)
    }
    if (comparison.extra.length) items.push('extra-mods')
  } else items.push('mods-unreadable')
  if (check.bge && !check.bge.installed) items.push('bge-missing')
  else if (check.bge?.update) items.push('bge-update')
  if (check.logging === false) items.push('logging-off')
  return items
}

export function summarizeModCheck(items: readonly ModCheckItem[]): ModCheckReport {
  const unique = MOD_CHECK_ITEMS.filter(item => items.includes(item))
  const status: ModCheckStatus = unique.some(item => PROBLEMS.has(item)) ? 'problem' : unique.length ? 'warning' : 'ok'
  return { status, items: unique }
}

export function isModCheckProblem(item: ModCheckItem): boolean {
  return PROBLEMS.has(item)
}

/** Accepts a report from a player's app. The status is recomputed from the items. */
export function parseModCheckReport(value: unknown): ModCheckReport | null {
  if (!value || typeof value !== 'object') return null
  const items = (value as { items?: unknown }).items
  if (!Array.isArray(items) || items.length > MOD_CHECK_ITEMS.length) return null
  if (!items.every(item => (MOD_CHECK_ITEMS as readonly unknown[]).includes(item))) return null
  return summarizeModCheck(items as ModCheckItem[])
}

export function sameModCheckReport(
  a: ModCheckReport | null | undefined,
  b: ModCheckReport | null | undefined,
): boolean {
  if (!a || !b) return !a && !b
  return a.status === b.status && a.items.length === b.items.length && a.items.every((item, i) => item === b.items[i])
}
