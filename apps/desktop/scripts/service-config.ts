import type { CloudflareTargetOptions } from '../../../config/cloudflare-targets'
import { resolveCloudflareTarget, resolveCloudflareTargetName } from '../../../config/cloudflare-targets'
import base from '../src-tauri/tauri.conf.json'
import { updateConfig } from './update-config'

export function desktopServiceConfig(
  target: string | undefined,
  offline: boolean,
  options: CloudflareTargetOptions = {},
) {
  if (offline) {
    if (target !== undefined) throw new Error('Remove CIVUP_TARGET when building with --offline.')
    return { target: null, serviceOrigin: '' }
  }
  const name = resolveCloudflareTargetName(target ?? 'standard')
  return { target: name, serviceOrigin: resolveCloudflareTarget(name, options).activityOrigin }
}

// Tauri forwards its --config overlay to hooks and Cargo as TAURI_CONFIG.
// Read that one configuration rather than resolving local settings again.
export function desktopFrontendServiceOrigin(env: NodeJS.ProcessEnv): string {
  let config
  try {
    config = JSON.parse(env.TAURI_CONFIG ?? '')
    const service = config.plugins.civup
    if (service.target === null) {
      if (service.serviceOrigin !== '' || env.CIVUP_TARGET !== undefined) throw new Error()
    } else {
      if (service.target === undefined) {
        if (
          !env.CIVUP_TARGET ||
          desktopServiceConfig(env.CIVUP_TARGET, false, { localTargetsFile: env.CIVUP_LOCAL_TARGETS_FILE })
            .serviceOrigin !== service.serviceOrigin
        )
          throw new Error()
      } else {
        resolveCloudflareTargetName(service.target)
        if (env.CIVUP_TARGET !== undefined && env.CIVUP_TARGET !== service.target) throw new Error()
      }
      const origin = new URL(service.serviceOrigin)
      if (origin.protocol !== 'https:' || origin.origin !== service.serviceOrigin) throw new Error()
    }
    if (config.app.security.csp !== desktopServiceCsp(base.app.security.csp, service.serviceOrigin)) throw new Error()
    if (!service.updates) throw new Error()
    updateConfig(service.updates.endpoint === '' && service.updates.publicKey === '' ? undefined : service.updates)
    const resources = Object.values(config.bundle?.resources ?? {})
    const sdk = config.build?.features?.includes('discord-social') === true
    const dll = resources.includes('discord_partner_sdk.dll')
    const notices = resources.includes('discord-sdk-notices.txt')
    if (sdk !== dll || sdk !== notices) throw new Error()
  } catch {
    throw new Error(
      'Desktop build configuration is missing or inconsistent. Use bun run desktop:build (or bun run desktop:build --offline).',
    )
  }
  if (config.build?.features?.includes('discord-social') && env.TAURI_ENV_TARGET_TRIPLE !== 'x86_64-pc-windows-msvc') {
    throw new Error(
      'The optional Discord SDK requires a Windows x64 MSVC build. Remove discordSocial from desktop.local.json to build without it.',
    )
  }
  return config.plugins.civup.serviceOrigin as string
}

export function assertNativeDesktopConfig(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid desktop configuration.')
  if (Object.hasOwn(value, 'devtools') && typeof (value as Record<string, unknown>).devtools !== 'boolean')
    throw new Error('devtools must be true or false in desktop.local.json.')
  if (Object.hasOwn(value, 'serviceOrigin'))
    throw new Error('Remove serviceOrigin from desktop.local.json. Set CIVUP_TARGET to connect to a configured target.')
}

export function desktopServiceCsp(csp: string, origin: string): string {
  return csp.replace(
    "connect-src 'self' ipc: http://ipc.localhost",
    `connect-src 'self' ipc: http://ipc.localhost${origin ? ` ${origin} ${origin.replace(/^http/, 'ws')}` : ''}`,
  )
}
