import { expect, test } from 'bun:test'
import { scanner, remapPaths, verifyAnalyzerRuntime } from '../apps/desktop/scripts/release-privacy'
import { desktopFrontendServiceOrigin, desktopServiceCsp } from '../apps/desktop/scripts/service-config'
import base from '../apps/desktop/src-tauri/tauri.conf.json'
import { fixtureAlternateTarget, fixtureLocalTargetsFile } from './cloudflare-fixtures'

test('rejects private strings in UTF-8 and unaligned Windows strings even across buffers without showing the match', async () => {
  const path = String.raw`D:\workshop\repo`
  const scan = scanner(['abc', 'local-only'], 'example-user', [path])
  for (const secret of [
    '"ABC"',
    'Local-Only',
    'Example-User',
    path,
    'D:/workshop/repo',
    'C:\\Users\\someone\\src\\main.rs',
    'D:\\other\\target\\debug',
  ]) {
    for (const encoding of ['utf8', 'utf16le'] as const) {
      const data = Buffer.concat([Buffer.from([1, 0, 0]), Buffer.from(secret, encoding), Buffer.alloc(4)])
      await expect(scan([data.subarray(0, 6), data.subarray(6)])).rejects.toThrow(
        /^Release blocked: private text or an absolute build path was found\.$/,
      )
    }
  }
  await scan([Buffer.from('abcde 123abc valid')])
  await scan([Buffer.from('id-abc-independent\0id-abc-anyLanguage\0')])
  expect(() => scanner([], 'example-user', [])).toThrow()
  expect(remapPaths([path]).split('\x1f')).toContain('--remap-path-prefix=D:/workshop/repo=build')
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

test('the vendor path exception still refuses local identifiers and paths', async () => {
  const scan = scanner(['abc'], 'example-user', ['D:/local-build'], 'discord')
  await scan([Buffer.from('C:/Users/vendor/.cargo/registry/src/lib.rs')])
  for (const secret of ['"abc"', 'example-user', 'D:/local-build/source'])
    await expect(scan([Buffer.from(secret)])).rejects.toThrow('blocked')
})

test('only exact analyzer path bytes with both sides of their runtime context can pass', async () => {
  for (const encoding of ['utf8', 'utf16le'] as const) {
    const path = Buffer.from('C:\\Users\\vendor\\build\\runtime.cpp\0', encoding)
    const runtime = Buffer.concat([Buffer.alloc(101, 0xfe), path, Buffer.alloc(100, 0x80)])
    const scan = scanner(['local-only'], 'example-user', ['D:\\checkout'], runtime)
    const file = Buffer.concat([Buffer.alloc(4200, 0xff), runtime, Buffer.alloc(3000)])
    for (const split of [4303, 4350, 6390, 6500]) await scan([file.subarray(0, split), file.subarray(split)])
    await expect(scanner(['local-only'], 'example-user', [])([file])).rejects.toThrow('blocked')
    for (const pos of [4300, 4301 + path.length, 4301 + path.length - 5]) {
      const changed = Buffer.from(file)
      changed[pos] = 0x4a
      await expect(scan([changed])).rejects.toThrow('blocked')
    }
    await expect(scan([file, Buffer.from('C:/Users/other/path\0', encoding), Buffer.alloc(100)])).rejects.toThrow(
      'blocked',
    )
    await expect(scan([path])).rejects.toThrow('blocked')
  }
})

test('only the analyzer accepts a private name with exactly 64 matching stock bytes on both sides', async () => {
  for (const encoding of ['utf8', 'utf16le'] as const) {
    const name = Buffer.from('local-only', encoding)
    const stock = Buffer.concat([Buffer.alloc(64), name, Buffer.alloc(64)])
    const scan = scanner(['local-only'], 'example-user', [], stock)
    const prefix = Buffer.alloc(4211, 0xff)
    const file = Buffer.concat([prefix, stock, Buffer.alloc(3000)])
    const start = prefix.length + 64
    const end = start + name.length
    for (const split of [start + 2, end + 10, start + 2048]) await scan([file.subarray(0, split), file.subarray(split)])
    for (const pos of [start - 64, end + 63]) {
      const changed = Buffer.from(file)
      changed[pos] = 1
      await expect(scan([changed])).rejects.toThrow('blocked')
    }
    const shifted = Buffer.concat([Buffer.alloc(65), name, Buffer.alloc(63), Buffer.from([1])])
    await expect(scan([shifted])).rejects.toThrow('blocked')
    const recased = Buffer.concat([Buffer.alloc(64), Buffer.from('Local-Only', encoding), Buffer.alloc(64)])
    await expect(scan([recased])).rejects.toThrow('blocked')
    await expect(scan([stock.subarray(1)])).rejects.toThrow('blocked')
    await expect(scan([stock.subarray(0, -1)])).rejects.toThrow('blocked')
    const script = Buffer.from('const value = "local-only";', encoding)
    await expect(scan([Buffer.concat([file, script, Buffer.alloc(100)])])).rejects.toThrow('blocked')
    await expect(scanner(['local-only'], 'example-user', [])([stock])).rejects.toThrow('blocked')
    await expect(scanner(['local-only'], 'example-user', [], 'discord')([stock])).rejects.toThrow('blocked')
  }
})

test('runtime bytes never excuse usernames or local paths in the analyzer', async () => {
  for (const secret of ['Example-User', 'D:\\checkout\\src', 'D:/checkout/src']) {
    for (const encoding of ['utf8', 'utf16le'] as const) {
      const runtime = Buffer.concat([
        Buffer.alloc(129),
        Buffer.from(`C:/Users/vendor/src/main.cpp\0${secret}\0`, encoding),
        Buffer.alloc(100),
      ])
      await expect(
        scanner(['local-only', 'abc'], 'example-user', ['D:\\checkout'], runtime)([runtime]),
      ).rejects.toThrow('blocked')
    }
  }
  expect(() => verifyAnalyzerRuntime(Buffer.from('different runtime'))).toThrow('pinned')
})
