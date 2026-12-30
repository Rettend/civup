import type { ComponentRelease, ComponentResult, Installation } from './companion'
import type { InstalledMod, LeaderDataVersion, ModCheckItem } from '@civup/game'
import { invoke } from '@tauri-apps/api/core'
import { createSignal } from 'solid-js'
import { modCheckItems } from '@civup/game'
import { refreshCompanion } from './companion'
import { isDesktop } from './desktop-platform'

export interface LocalCheck {
  /** Null when Civ VI's mod list could not be read. */
  mods: InstalledMod[] | null
  logging: boolean | null
  installation: Installation | null
  release: ComponentRelease | null
  checkedAt: number
}

const [localCheck, setLocalCheck] = createSignal<LocalCheck | null>(null)
const [checking, setChecking] = createSignal(false)
export { localCheck, setLocalCheck, checking as modCheckRunning }

let running: Promise<LocalCheck | null> | null = null
let askingLatest = false

async function component(kind: 'inspect' | 'check' | 'cached_check'): Promise<ComponentResult | null> {
  try {
    return await invoke<ComponentResult>('companion_component', { action: { kind } })
  } catch (error) {
    if (kind !== 'inspect') return component('inspect')
    console.warn('Game folder check failed', error)
    return null
  }
}

let updating = false
export async function updateBgeAutomatically() {
  if (!isDesktop() || updating) return null
  updating = true
  try {
    const result = await invoke<ComponentResult | null>('companion_component', { action: { kind: 'automatic' } })
    if (!result?.completed) return null
    if (running) await running
    await runModCheck({ latest: true })
    return result.installation?.installedVersion ?? null
  } catch {
    // Background errors stay out of the player's manual install and recording feedback.
    return null
  } finally {
    updating = false
  }
}

/** Reads the mod list, BGE and capture options. With `latest`, also asks for the newest BGE release. */
export function runModCheck(options: { latest?: boolean; force?: boolean } = {}): Promise<LocalCheck | null> {
  if (!isDesktop()) return Promise.resolve(null)
  if (running) return options.latest && !askingLatest ? running.then(() => runModCheck(options)) : running
  askingLatest = !!options.latest
  setChecking(true)
  running = (async () => {
    try {
      const [native, inspected] = await Promise.all([
        invoke<{ mods: InstalledMod[] | null; captureOptions: { logging: boolean | null } }>(
          'companion_mod_check',
        ).catch(error => {
          console.warn('Mod check failed', error)
          return null
        }),
        component(options.force ? 'check' : options.latest ? 'cached_check' : 'inspect'),
      ])
      const previous = localCheck()
      const next: LocalCheck = {
        mods: native?.mods ?? null,
        logging: native?.captureOptions.logging ?? null,
        installation: inspected?.installation ?? (inspected ? null : (previous?.installation ?? null)),
        release: inspected?.release ?? previous?.release ?? null,
        checkedAt: Date.now(),
      }
      setLocalCheck(next)
      if (options.latest) void refreshCompanion(undefined, true)
      return next
    } finally {
      running = null
      setChecking(false)
    }
  })()
  return running
}

export function bgeState(check: LocalCheck): { installed: boolean; update: boolean } | null {
  const installation = check.installation
  if (!installation) return null
  if (installation.customBuild) return { installed: true, update: false }
  if (installation.installedByHand) return { installed: true, update: installation.update === 'available' }
  const installed = installation.state === 'installed' && !!installation.installedVersion
  const update = installed && (installation.update === 'available' || installation.update === 'repair_required')
  return { installed, update }
}

export function localModCheckItems(check: LocalCheck, version: LeaderDataVersion = 'live'): ModCheckItem[] {
  return modCheckItems({ mods: check.mods, bge: bgeState(check), logging: check.logging }, version)
}
