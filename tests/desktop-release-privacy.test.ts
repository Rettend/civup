import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { releasePrivacy, scanner, remapPaths } from '../apps/desktop/scripts/release-privacy'
import { desktopFrontendServiceOrigin, desktopServiceCsp } from '../apps/desktop/scripts/service-config'
import base from '../apps/desktop/src-tauri/tauri.conf.json'
import { fixtureAlternateTarget, fixtureLocalTargetsFile } from './cloudflare-fixtures'

test('finds private names, the user name and local paths in UTF-8 and Windows strings', () => {
  const scan = scanner(['abc', 'local-only'], 'example-user', [String.raw`D:\workshop\repo`])
  for (const secret of ['Local-Only', 'Example-User', String.raw`D:\workshop\repo`, 'D:/workshop/repo']) {
    for (const encoding of ['utf8', 'utf16le'] as const) {
      for (const pad of [2, 3]) {
        const data = Buffer.concat([Buffer.alloc(pad), Buffer.from(secret, encoding), Buffer.alloc(4)])
        expect(() => scan(data)).toThrow(/^Release blocked: a private name or local path was found\.$/)
      }
    }
  }
  scan(Buffer.from('H.ABC.L localonly not-local-only2 C:/Users/vendor/build/main.cpp'))
  expect(() => scanner([], 'example-user', [])).toThrow()
})

test('only the app and its installer may contain the server address', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'desktop-scan-'))
  const host = 'service.local-only.example'
  const origin = `https://${host}`
  try {
    await mkdir(resolve(dir, 'privacy'))
    await writeFile(resolve(dir, 'privacy/policy.json'), JSON.stringify({ privateNames: ['local-only'] }))
    const privacy = await releasePrivacy(resolve(dir, 'checkout'), resolve(dir, 'secrets'))
    const file = resolve(dir, 'app.exe')
    await writeFile(file, `next${origin}https://example.com wss://${host};`)
    await privacy.check(file, origin)
    await expect(privacy.check(file)).rejects.toThrow('blocked')
    await writeFile(file, `${origin} https://other.local-only.example`)
    await expect(privacy.check(file, origin)).rejects.toThrow('blocked')
    const named = resolve(dir, `${host}.exe`)
    await writeFile(named, '')
    await expect(privacy.check(named, origin)).rejects.toThrow('blocked')
    expect(() => privacy.checkText(JSON.stringify({ url: origin }))).toThrow('blocked')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the default Rust tool and dependency folders map after their parent', () => {
  const home = homedir()
  const flags = remapPaths([home]).split('\x1f')
  const parent = flags.indexOf(`--remap-path-prefix=${home}=build`)
  expect(parent).toBeGreaterThanOrEqual(0)
  for (const dir of ['.cargo', '.rustup'])
    expect(flags.indexOf(`--remap-path-prefix=${resolve(home, dir)}=build`)).toBeGreaterThan(parent)
})

test('the release frontend validates the selected origin without shipping the deployment name', () => {
  const serviceOrigin = fixtureAlternateTarget.activityOrigin
  const config = {
    plugins: { civup: { serviceOrigin, updates: { endpoint: '', publicKey: '' } } },
    app: { security: { csp: desktopServiceCsp(base.app.security.csp, serviceOrigin) } },
  }
  const env = {
    CIVUP_LOCAL_TARGETS_FILE: fixtureLocalTargetsFile,
    CIVUP_TARGET: 'alternate',
    TAURI_CONFIG: JSON.stringify(config),
  }
  expect(desktopFrontendServiceOrigin(env)).toBe(serviceOrigin)
  expect(() => desktopFrontendServiceOrigin({ ...env, CIVUP_TARGET: 'standard' })).toThrow()
  expect(() => desktopFrontendServiceOrigin({ ...env, CIVUP_TARGET: undefined })).toThrow()
})
