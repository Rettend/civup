import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import brand from '../../../config/brand.json'
import { analyzerAssets } from '../../../config/game-data'
import base from '../src-tauri/tauri.conf.json'
import { discordRuntimeResources, discordSocialConfig } from './discord-runtime'
import { assertNativeDesktopConfig, desktopServiceConfig, desktopServiceCsp } from './service-config'
import { updateConfig } from './update-config'

// Only prepare application configuration. Tauri owns Cargo, output locations and packaging.
export async function prepareTauri(input: string[], env: NodeJS.ProcessEnv = process.env) {
  const root = resolve(import.meta.dirname, '..')
  const separator = input.indexOf('--')
  const ownArgs = separator < 0 ? input : input.slice(0, separator)
  const offline = ownArgs.includes('--offline')
  // CivUp Dev sits beside CivUp with its own identifier, data, exe and icon, and never updates itself.
  const dev = ownArgs.includes('--dev-app')
  const args = [
    ...ownArgs.filter(arg => arg !== '--offline' && arg !== '--dev-app'),
    ...(separator < 0 ? [] : input.slice(separator)),
  ]
  const name = dev ? `${brand.name} Dev` : brand.name
  const help = ownArgs.some(arg => ['--help', '-h', '--version', '-V'].includes(arg))
  if (help || !['build', 'dev'].includes(args[0] ?? '')) {
    if (offline && !help) throw new Error('--offline is only supported for desktop build or dev.')
    if (dev && !help) throw new Error('--dev-app is only supported for desktop build or dev.')
    return { args, cwd: root, env, appFiles: null, summary: null }
  }
  if (env.TAURI_CONFIG || ownArgs.some(arg => /^(?:--config(?:=|$)|-c)/.test(arg)))
    throw new Error('Remove extra Tauri configuration. Use bun run desktop:build to select the app settings.')
  const service = desktopServiceConfig(env.CIVUP_TARGET, offline, {
    localTargetsFile: env.CIVUP_LOCAL_TARGETS_FILE ? resolve(env.CIVUP_LOCAL_TARGETS_FILE) : undefined,
  })
  let local: Record<string, unknown> = {}
  try {
    const value: unknown = JSON.parse(await readFile(resolve(root, 'desktop.local.json'), 'utf8'))
    assertNativeDesktopConfig(value)
    local = value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const updates = updateConfig(dev ? undefined : local.updates)
  const discord = discordSocialConfig(local.discordSocial)
  const resources = discord ? await discordRuntimeResources(resolve(root, discord.sdkRoot)) : null
  const devtools = local.devtools === true
  const features = [...(devtools ? ['devtools'] : []), ...(resources ? ['discord-social'] : [])]
  const bundle = {
    ...(resources ? { resources } : {}),
    ...(dev ? { icon: ['icons/dev/icon.ico', 'icons/dev/icon.png'] } : {}),
  }
  const config = {
    productName: name,
    ...(dev ? { identifier: `${base.identifier}.dev`, mainBinaryName: 'civup-dev' } : {}),
    app: {
      windows: base.app.windows.map(window => ({
        ...window,
        title: name,
        ...(devtools ? { devtools: true } : {}),
      })),
      security: { csp: desktopServiceCsp(base.app.security.csp, service.serviceOrigin) },
    },
    plugins: { civup: { ...service, updates } },
    ...(features.length ? { build: { features } } : {}),
    ...(Object.keys(bundle).length ? { bundle } : {}),
  }
  const boundary = args.indexOf('--')
  // Its own output folder, or Cargo would overwrite CivUp's exe before renaming it.
  if (dev) {
    const target = env.CARGO_TARGET_DIR || env.CARGO_BUILD_TARGET_DIR || 'target'
    env = { ...env, CARGO_TARGET_DIR: resolve(root, 'src-tauri', target, 'dev-app') }
  }
  const appFiles = resources ? { dir: appOutputDir(args, root, env), files: resources } : null
  args.splice(boundary < 0 ? args.length : boundary, 0, '--config', JSON.stringify(config))
  return {
    args,
    cwd: root,
    env,
    appFiles,
    summary:
      service.target === null
        ? 'Desktop build: offline (explicit --offline; no service connection).'
        : `Desktop build: target ${service.target}; service ${service.serviceOrigin}`,
  }
}

// The folder Cargo writes the app to, following Tauri's profile and --target arguments.
function appOutputDir(args: string[], root: string, env: NodeJS.ProcessEnv) {
  const boundary = args.indexOf('--')
  const own = boundary < 0 ? args : args.slice(0, boundary)
  let triple = env.CARGO_BUILD_TARGET
  own.forEach((arg, index) => {
    if (arg === '--target' || arg === '-t') triple = own[index + 1]
    else if (arg.startsWith('--target=')) triple = arg.slice('--target='.length)
  })
  const debug = args[0] === 'dev' ? !own.includes('--release') : own.includes('--debug') || own.includes('-d')
  const profile = debug ? 'debug' : 'release'
  const target = resolve(root, 'src-tauri', env.CARGO_TARGET_DIR || env.CARGO_BUILD_TARGET_DIR || 'target')
  return resolve(target, ...(triple ? [triple] : []), profile)
}

// Tauri copies resources next to Cargo's build scripts, which can be a shared build folder, so copy them to the app.
export async function placeAppFiles(appFiles: { dir: string; files: Record<string, string> }) {
  await mkdir(appFiles.dir, { recursive: true })
  for (const [from, name] of Object.entries(appFiles.files)) await copyFile(from, resolve(appFiles.dir, name))
}

if (import.meta.main) {
  try {
    const prepared = await prepareTauri(process.argv.slice(2))
    if (prepared.summary) process.stdout.write(`${prepared.summary}\n`)
    if (prepared.summary) {
      const dir = appOutputDir(prepared.args, prepared.cwd, prepared.env)
      await mkdir(dir, { recursive: true })
      const build = Bun.spawn(
        [
          process.execPath,
          'build',
          resolve(prepared.cwd, '../../packages/civup-analyzer/scripts/desktop.ts'),
          '--compile',
          ...analyzerAssets(),
          '--outfile',
          resolve(dir, 'civup-analysis.exe'),
        ],
        { windowsHide: true, stderr: 'inherit' },
      )
      if ((await build.exited) !== 0) throw new Error('Could not build the game analyzer.')
    }
    if (prepared.appFiles) await placeAppFiles(prepared.appFiles)
    const child = Bun.spawn([process.execPath, 'x', '--no-install', 'tauri', ...prepared.args], {
      cwd: prepared.cwd,
      env: prepared.env,
      windowsHide: true,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    process.exit(await child.exited)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Desktop build configuration failed.')
    process.exit(1)
  }
}
