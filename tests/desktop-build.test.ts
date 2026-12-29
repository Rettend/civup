import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { desktopFrontendServiceOrigin } from '../apps/desktop/scripts/service-config'
import { prepareTauri } from '../apps/desktop/scripts/tauri'
import base from '../apps/desktop/src-tauri/tauri.conf.json'
import brand from '../config/brand.json'
import { fixtureLocalTargets, fixtureLocalTargetsFile } from './cloudflare-fixtures'

const root = fileURLToPath(new URL('..', import.meta.url))
const desktop = resolve(root, 'apps/desktop')
let temporary: string
beforeAll(async () => {
  temporary = await mkdtemp(resolve(tmpdir(), 'desktop-build-'))
})
afterAll(async () => {
  await rm(temporary, { recursive: true, force: true })
})

function environment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (key.startsWith('CIVUP_') || key.startsWith('TAURI_') || key === 'BUN_OPTIONS') delete env[key]
  return { ...env, CIVUP_LOCAL_TARGETS_FILE: fixtureLocalTargetsFile, ...extra }
}

interface Capture {
  command: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

async function rootBuild(args: string[] = [], extra: NodeJS.ProcessEnv = {}) {
  const output = resolve(temporary, `${crypto.randomUUID()}.json`)
  const child = Bun.spawn([process.execPath, '--no-env-file', 'run', 'desktop:build', ...args], {
    cwd: root,
    env: environment({
      BUN_OPTIONS: '--preload=./tests/desktop-build-preload.ts',
      CIVUP_TEST_BUILD_CAPTURE: output,
      ...extra,
    }),
    windowsHide: true,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  let capture: Capture | null = null
  try {
    capture = JSON.parse(await readFile(output, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return { code, stdout, stderr, capture }
}

async function frontendConfig(
  env: NodeJS.ProcessEnv,
  script = `
    import { resolveConfig } from 'vite-plus'
    const config = await resolveConfig({ configFile: './vite.client.config.ts' }, 'build')
    console.log('DESKTOP_ORIGIN=' + config.define['import.meta.env.VITE_CLIENT_SERVICE_ORIGIN'])
  `,
) {
  const child = Bun.spawn(['node', '--input-type=module', '-e', script], {
    cwd: resolve(root, 'apps/activity'),
    env: environment(env),
    windowsHide: true,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

function overlay(capture: Capture) {
  const index = capture.command.indexOf('--config')
  expect(index).toBeGreaterThan(3)
  return JSON.parse(capture.command[index + 1]!)
}

describe('one desktop app build command', () => {
  for (const target of [undefined, 'alternate']) {
    test(`root command selects ${target ?? 'the default target'} once for Tauri, frontend, native settings and CSP`, async () => {
      const env = target === undefined ? {} : { CIVUP_TARGET: target }
      const result = await rootBuild([], env)
      expect(result.code).toBe(0)
      expect(result.capture).not.toBeNull()
      const capture = result.capture!
      const config = overlay(capture)
      const selected = fixtureLocalTargets[target ?? 'standard']!
      expect(capture.cwd).toBe(desktop)
      expect(capture.command.slice(1, 6)).toEqual(['x', '--no-install', 'tauri', 'build', '--no-bundle'])
      expect(config.plugins.civup).toEqual({
        target: target ?? 'standard',
        serviceOrigin: selected.activityOrigin,
        updates: { endpoint: '', publicKey: '' },
      })
      expect(desktopFrontendServiceOrigin({ ...capture.env, TAURI_CONFIG: JSON.stringify(config) })).toBe(
        selected.activityOrigin,
      )
      expect(config.app.security.csp).toContain(
        ` ${selected.activityOrigin} ${selected.activityOrigin.replace('https:', 'wss:')}`,
      )
      expect(config.productName).toBe(brand.name)
      expect(config.app.windows).toEqual(base.app.windows.map(window => ({ ...window, title: brand.name })))
      expect(config.bundle).toBeUndefined()
      expect(result.stdout).toContain(`target ${target ?? 'standard'}; service ${selected.activityOrigin}`)
      expect(capture.env.TAURI_CONFIG).toBeUndefined()
    })
  }

  test('root command strips explicit offline and forwards debug, architecture and Cargo arguments unchanged', async () => {
    const cargo = {
      CARGO_TARGET_DIR: '../existing-output',
      CARGO_BUILD_TARGET: 'x86_64-pc-windows-msvc',
      CARGO_BUILD_BUILD_DIR: '../existing-intermediates',
      CARGO_HOME: '../existing-home',
      RUSTFLAGS: '-C debuginfo=0',
    }
    const result = await rootBuild(
      ['--offline', '--debug', '--target', 'x86_64-pc-windows-msvc', '--', '--offline', '--locked'],
      {
        ...cargo,
        CIVUP_LOCAL_TARGETS_FILE: resolve(temporary, 'does-not-exist.json'),
      },
    )
    expect(result.code).toBe(0)
    const capture = result.capture!
    const config = overlay(capture)
    expect(config.plugins.civup.target).toBeNull()
    expect(config.plugins.civup.serviceOrigin).toBe('')
    expect(config.app.security.csp).toBe(base.app.security.csp)
    expect(desktopFrontendServiceOrigin({ TAURI_CONFIG: JSON.stringify(config) })).toBe('')
    const args = capture.command.slice(4)
    args.splice(args.indexOf('--config'), 2)
    expect(args).toEqual([
      'build',
      '--no-bundle',
      '--debug',
      '--target',
      'x86_64-pc-windows-msvc',
      '--',
      '--offline',
      '--locked',
    ])
    expect(capture.command.indexOf('--config')).toBeLessThan(capture.command.indexOf('--'))
    for (const [key, value] of Object.entries(cargo)) expect(capture.env[key]).toBe(value)
    expect(result.stdout).toContain('offline (explicit --offline; no service connection)')
  })

  test('--dev-app builds CivUp Dev with its own identity and output, and no updater', async () => {
    const cargoTarget = resolve(temporary, 'dev-target')
    const result = await rootBuild(['--dev-app'], {
      CARGO_TARGET_DIR: cargoTarget,
      CIVUP_TEST_DESKTOP_LOCAL: JSON.stringify({ updates: { endpoint: 'https://updates.example.invalid' } }),
    })
    expect(result.code).toBe(0)
    const capture = result.capture!
    const config = overlay(capture)
    expect(capture.command.slice(4, 6)).toEqual(['build', '--no-bundle'])
    expect(capture.command).not.toContain('--dev-app')
    expect(capture.env.CARGO_TARGET_DIR).toBe(resolve(cargoTarget, 'dev-app'))
    expect(config.identifier).toBe('app.civup.desktop.dev')
    expect(config.mainBinaryName).toBe('civup-dev')
    expect(config.productName).toBe(`${brand.name} Dev`)
    expect(config.app.windows[0].title).toBe(`${brand.name} Dev`)
    expect(config.plugins.civup.updates).toEqual({ endpoint: '', publicKey: '' })
    for (const icon of config.bundle.icon)
      expect(await Bun.file(resolve(desktop, 'src-tauri', icon)).exists()).toBe(true)
    expect(desktopFrontendServiceOrigin({ TAURI_CONFIG: JSON.stringify(config) })).toBe(
      fixtureLocalTargets.standard!.activityOrigin,
    )
  })

  test('root command resolves a relative target file before changing into the desktop package', async () => {
    const result = await rootBuild(['--target=aarch64-pc-windows-msvc'], {
      CIVUP_TARGET: 'alternate',
      CIVUP_LOCAL_TARGETS_FILE: 'tests/cloudflare-targets.fixture.json',
    })
    expect(result.code).toBe(0)
    expect(overlay(result.capture!).plugins.civup.serviceOrigin).toBe(fixtureLocalTargets.alternate!.activityOrigin)
    expect(result.capture!.command).toContain('--target=aarch64-pc-windows-msvc')
    expect(result.capture!.env.CIVUP_LOCAL_TARGETS_FILE).toBe('tests/cloudflare-targets.fixture.json')
    // The forwarded path is no longer read: frontend and Rust use TAURI_CONFIG.
    expect(
      desktopFrontendServiceOrigin({
        ...result.capture!.env,
        TAURI_CONFIG: JSON.stringify(overlay(result.capture!)),
      }),
    ).toBe(fixtureLocalTargets.alternate!.activityOrigin)
  })

  test('configuration errors stop before invoking Tauri', async () => {
    for (const [args, env] of [
      [[], { CIVUP_TARGET: '' }],
      [[], { CIVUP_TARGET: '../outside' }],
      [[], { CIVUP_TARGET: 'missing' }],
      [[], { CIVUP_LOCAL_TARGETS_FILE: resolve(temporary, 'missing.json') }],
      [['--offline'], { CIVUP_TARGET: 'standard' }],
      [['--config', '{}'], {}],
      [[], { TAURI_CONFIG: '{}' }],
      [[], { CIVUP_TEST_DESKTOP_LOCAL: JSON.stringify({ serviceOrigin: 'https://other.example.invalid' }) }],
      [[], { CIVUP_TEST_DESKTOP_LOCAL: JSON.stringify({ updates: { endpoint: 'http://updates.example.invalid' } }) }],
      [[], { CIVUP_TEST_DESKTOP_LOCAL: JSON.stringify({ devtools: 'true' }) }],
      [[], { CIVUP_TEST_DESKTOP_LOCAL: JSON.stringify({ devtools: null }) }],
    ] as [string[], NodeJS.ProcessEnv][]) {
      const result = await rootBuild(args, env)
      expect(result.code).toBe(1)
      expect(result.capture).toBeNull()
      expect(result.stdout).not.toContain('Desktop build:')
    }
    const invalid = resolve(temporary, 'invalid.json')
    await writeFile(
      invalid,
      JSON.stringify({
        standard: { ...fixtureLocalTargets.standard, activityOrigin: 'http://insecure.example.invalid' },
      }),
    )
    const result = await rootBuild([], { CIVUP_LOCAL_TARGETS_FILE: invalid })
    expect(result.code).toBe(1)
    expect(result.capture).toBeNull()
    expect(result.stderr).toContain('HTTPS activityOrigin')
  })

  test('help and read-only commands do not need target settings or receive a generated config', async () => {
    const result = await rootBuild(['--offline', '--help'], {
      CIVUP_TARGET: '',
      CIVUP_LOCAL_TARGETS_FILE: 'missing.json',
    })
    expect(result.code).toBe(0)
    expect(result.capture!.command.slice(4)).toEqual(['build', '--no-bundle', '--help'])
    expect(result.stdout).not.toContain('Desktop build:')
    const env = { CIVUP_TARGET: '' }
    const prepared = await prepareTauri(['info'], env)
    expect(prepared.args).toEqual(['info'])
    expect(prepared.env).toBe(env)
    expect(prepared.summary).toBeNull()
  })

  test('preserves the ordinary Tauri exit code', async () => {
    expect((await rootBuild([], { CIVUP_TEST_TAURI_EXIT: '7' })).code).toBe(7)
  })

  test('local devtools enables Tauri release support without changing the release profile or resource settings', async () => {
    for (const devtools of [true, false]) {
      const result = await rootBuild([], { CIVUP_TEST_DESKTOP_LOCAL: JSON.stringify({ devtools }) })
      expect(result.code).toBe(0)
      const config = overlay(result.capture!)
      expect(config.build?.features).toEqual(devtools ? ['devtools'] : undefined)
      expect(config.app.windows[0].devtools).toBe(devtools ? true : undefined)
      expect(config.bundle).toBeUndefined()
      expect(result.capture!.command).not.toContain('--debug')
      expect(desktopFrontendServiceOrigin({ TAURI_CONFIG: JSON.stringify(config) })).toBe(
        fixtureLocalTargets.standard!.activityOrigin,
      )
    }
  })

  test('SDK configuration uses Tauri features and original resource paths, and updater settings use the same overlay', async () => {
    const sdk = resolve(temporary, 'synthetic-sdk')
    await mkdir(resolve(sdk, 'bin/release'), { recursive: true })
    const dll = Buffer.alloc(256)
    dll.write('MZ')
    dll.writeUInt32LE(64, 0x3c)
    dll.write('PE\0\0', 64)
    dll.writeUInt16LE(0x8664, 68)
    dll.writeUInt16LE(0x2000, 86)
    dll.writeUInt16LE(0x20b, 88)
    await writeFile(resolve(sdk, 'bin/release/discord_partner_sdk.dll'), dll)
    await writeFile(resolve(sdk, 'License-Notices.txt'), 'Synthetic notices. '.repeat(10))
    const packet = Buffer.concat([Buffer.from('Ed'), Buffer.alloc(40)])
    const publicKey = Buffer.from(`untrusted comment: synthetic public key\n${packet.toString('base64')}\n`).toString(
      'base64',
    )
    const updates = { endpoint: 'https://updates.example.invalid/latest.json', publicKey }
    const cargoTarget = resolve(temporary, 'cargo-target')
    const result = await rootBuild(['--target', 'x86_64-pc-windows-msvc', '--features', 'additional-feature'], {
      CIVUP_TEST_SDK_ROOT: sdk,
      CIVUP_TEST_DESKTOP_LOCAL: JSON.stringify({ discordSocial: { sdkRoot: sdk }, updates, devtools: true }),
      CARGO_TARGET_DIR: cargoTarget,
    })
    expect(result.code).toBe(0)
    // A local build has the voice files next to the app even when Cargo builds in a shared folder.
    const app = resolve(cargoTarget, 'x86_64-pc-windows-msvc/release')
    expect(await readFile(resolve(app, 'discord_partner_sdk.dll'))).toEqual(dll)
    expect(await readFile(resolve(app, 'discord-sdk-notices.txt'), 'utf8')).toBe('Synthetic notices. '.repeat(10))
    const config = overlay(result.capture!)
    expect(config.plugins.civup.updates).toEqual(updates)
    expect(config.build.features).toEqual(['devtools', 'discord-social'])
    expect(config.app.windows[0].devtools).toBe(true)
    expect(config.bundle.resources).toEqual({
      [resolve(sdk, 'bin/release/discord_partner_sdk.dll')]: 'discord_partner_sdk.dll',
      [resolve(sdk, 'License-Notices.txt')]: 'discord-sdk-notices.txt',
    })
    expect(result.capture!.command.slice(4, 10)).toEqual([
      'build',
      '--no-bundle',
      '--target',
      'x86_64-pc-windows-msvc',
      '--features',
      'additional-feature',
    ])
    const hook = { TAURI_CONFIG: JSON.stringify(config), TAURI_ENV_TARGET_TRIPLE: 'x86_64-pc-windows-msvc' }
    expect(desktopFrontendServiceOrigin(hook)).toBe(fixtureLocalTargets.standard!.activityOrigin)
    for (const triple of ['aarch64-pc-windows-msvc', 'i686-pc-windows-msvc', 'x86_64-pc-windows-gnu', undefined]) {
      expect(() => desktopFrontendServiceOrigin({ ...hook, TAURI_ENV_TARGET_TRIPLE: triple })).toThrow(
        'Windows x64 MSVC',
      )
    }
    expect(() => desktopFrontendServiceOrigin({ ...hook, CARGO_BUILD_TARGET: 'aarch64-pc-windows-msvc' })).not.toThrow()
    expect(() =>
      desktopFrontendServiceOrigin({
        ...hook,
        CARGO_BUILD_TARGET: 'x86_64-pc-windows-msvc',
        TAURI_ENV_TARGET_TRIPLE: 'aarch64-pc-windows-msvc',
      }),
    ).toThrow('Windows x64 MSVC')
    // Tauri's resolved triple wins over either CLI or Cargo environment input.
    for (const mutate of [
      (value: typeof config) => {
        delete value.bundle
      },
      (value: typeof config) => {
        delete value.build
      },
      (value: typeof config) => {
        delete value.bundle.resources[resolve(sdk, 'License-Notices.txt')]
      },
    ]) {
      const changed = structuredClone(config)
      mutate(changed)
      expect(() => desktopFrontendServiceOrigin({ ...hook, TAURI_CONFIG: JSON.stringify(changed) })).toThrow(
        'bun run desktop:build',
      )
    }
  })

  test('frontend rejects target and CSP mismatches from the prepared overlay', async () => {
    const result = await rootBuild()
    const config = overlay(result.capture!)
    expect(() =>
      desktopFrontendServiceOrigin({ TAURI_CONFIG: JSON.stringify(config), CIVUP_TARGET: 'alternate' }),
    ).toThrow('bun run desktop:build')
    config.app.security.csp = base.app.security.csp
    expect(() => desktopFrontendServiceOrigin({ TAURI_CONFIG: JSON.stringify(config) })).toThrow(
      'bun run desktop:build',
    )
  })

  test('the actual Vite frontend consumes only Tauri configuration after the cwd changes', async () => {
    for (const args of [[], ['--offline']]) {
      const result = await rootBuild(args, args.length ? {} : { CIVUP_TARGET: 'alternate' })
      const config = overlay(result.capture!)
      const frontend = await frontendConfig({
        TAURI_CONFIG: JSON.stringify(config),
        CIVUP_LOCAL_TARGETS_FILE: 'missing.json',
        CIVUP_CLIENT_SERVICE_ORIGIN: 'https://wrong.example.invalid',
      })
      if (frontend.code !== 0) throw new Error(frontend.stderr)
      expect(frontend.stdout).toContain(`DESKTOP_ORIGIN=${JSON.stringify(config.plugins.civup.serviceOrigin)}`)
      expect(frontend.stdout).not.toContain('wrong.example.invalid')
    }
  }, 30_000)

  test('packaged frontend assets resolve to existing files after a deep-route reload', async () => {
    const fixture = resolve(temporary, 'reload-fixture')
    await mkdir(fixture)
    await writeFile(
      resolve(fixture, 'index.html'),
      '<div id="root"></div><script type="module" src="/entry.js"></script>',
    )
    await writeFile(
      resolve(fixture, 'entry.js'),
      'import "./style.css"; document.querySelector("#root").textContent = "Ready"',
    )
    await writeFile(resolve(fixture, 'style.css'), 'body { color: blue }')
    const prepared = await rootBuild(['--offline'])
    expect(prepared.code).toBe(0)
    const frontend = await frontendConfig(
      { TAURI_CONFIG: JSON.stringify(overlay(prepared.capture!)) },
      `
        import { build } from 'vite-plus'
        const result = await build({
          configFile: './vite.client.config.ts',
          root: ${JSON.stringify(fixture)},
          publicDir: false,
          logLevel: 'silent',
          build: { write: false, rollupOptions: { input: ${JSON.stringify(resolve(fixture, 'index.html'))} } },
        })
        const { output } = result
        const html = output.find(file => file.fileName === 'index.html').source
        console.log('DESKTOP_ASSETS=' + JSON.stringify({ html, files: output.map(file => file.fileName) }))
      `,
    )
    if (frontend.code !== 0) throw new Error(frontend.stderr)
    const line = frontend.stdout.split('\n').find(value => value.startsWith('DESKTOP_ASSETS='))!
    const { html, files } = JSON.parse(line.slice('DESKTOP_ASSETS='.length)) as { html: string; files: string[] }
    const references = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]!)
    expect(references.some(reference => reference.endsWith('.js'))).toBe(true)
    expect(references.some(reference => reference.endsWith('.css'))).toBe(true)

    for (const origin of ['http://tauri.localhost', 'tauri://localhost']) {
      for (const reference of references) {
        const asset = new URL(reference, `${origin}/`)
        expect(files).toContain(asset.pathname.slice(1))
        for (const route of [
          '/',
          '/match/synthetic-session',
          '/match/synthetic-session/draft',
          '/match/synthetic-session/',
          '/draft/synthetic-session',
          '/settings/account',
        ]) {
          // A missing asset falls back to index.html in Tauri, yielding HTML instead of JS/CSS.
          expect(new URL(reference, `${origin}${route}`).href).toBe(asset.href)
        }
      }
    }
  }, 30_000)

  test('raw Tauri frontend hooks fail during configuration, before compiling frontend assets', async () => {
    const child = Bun.spawn([process.execPath, '--no-env-file', 'run', 'frontend:build'], {
      cwd: desktop,
      env: environment({ CIVUP_TARGET: 'standard' }),
      windowsHide: true,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code).not.toBe(0)
    expect(stderr).toContain('Use bun run desktop:build')
    expect(stdout).not.toContain('transforming')
  }, 30_000)
})
