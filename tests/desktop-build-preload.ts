// Subprocess-only runner seam: execute the real root package command, but never
// start Tauri or Cargo. BUN_OPTIONS propagates this preload to its Bun child.
import { mock } from 'bun:test'
import { writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  discordRuntimeResources,
  discordSocialConfig,
  validateDiscordPe,
} from '../apps/desktop/scripts/discord-runtime'

const root = fileURLToPath(new URL('..', import.meta.url))
const desktop = resolve(root, 'apps/desktop')
const { mkdir, readFile } = fs
mock.module('node:fs/promises', () => ({
  ...fs,
  mkdir: (async (path: string, ...args: unknown[]) => {
    if (resolve(String(path)).startsWith(desktop)) return undefined
    return Reflect.apply(mkdir, fs, [path, ...args])
  }) as typeof mkdir,
  readFile: (async (path: string, ...args: unknown[]) => {
    if (resolve(String(path)) === resolve(desktop, 'desktop.local.json'))
      return process.env.CIVUP_TEST_DESKTOP_LOCAL ?? '{}'
    return Reflect.apply(readFile, fs, [path, ...args])
  }) as typeof readFile,
}))

// Keep the real hash validation in its own tests. Exercise resource validation
// and mapping with a synthetic PE rather than requiring a proprietary SDK.
if (process.env.CIVUP_TEST_SDK_ROOT) {
  const sdk = process.env.CIVUP_TEST_SDK_ROOT
  const resources = discordRuntimeResources
  const socialConfig = discordSocialConfig
  mock.module('../apps/desktop/scripts/discord-runtime', () => ({
    discordSocialConfig: socialConfig,
    discordRuntimeResources: async (sdkRoot: string) => {
      if (sdkRoot !== sdk) throw new Error('Unexpected SDK root')
      return resources(sdkRoot, validateDiscordPe)
    },
  }))
}

const analyzer = resolve(root, 'packages/civup-analyzer/scripts/desktop.ts')
Bun.spawn = ((command: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
  if (command[1] === 'build' && command[2] === analyzer) return { exited: Promise.resolve(0) }
  if (command[1] !== 'x' || command[2] !== '--no-install' || command[3] !== 'tauri')
    throw new Error('Unexpected subprocess in desktop preparation')
  const env = Object.fromEntries(
    [
      'CIVUP_TARGET',
      'CIVUP_LOCAL_TARGETS_FILE',
      'TAURI_CONFIG',
      'CARGO_TARGET_DIR',
      'CARGO_BUILD_TARGET',
      'CARGO_BUILD_BUILD_DIR',
      'CARGO_HOME',
      'RUSTFLAGS',
    ].map(key => [key, options.env[key]]),
  )
  writeFileSync(process.env.CIVUP_TEST_BUILD_CAPTURE!, JSON.stringify({ command, cwd: options.cwd, env }))
  return { exited: Promise.resolve(Number(process.env.CIVUP_TEST_TAURI_EXIT ?? 0)) }
}) as typeof Bun.spawn
