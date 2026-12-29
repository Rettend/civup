import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ownsInstallation } from '../apps/desktop/scripts/update-smoke'
import { ProbeFolders, buildFiles, onlyFiles, updaterFiles } from '../apps/desktop/scripts/update-smoke-folders'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'probe-folders-'))
  return { dir, root: join(dir, 'owned'), other: join(dir, 'other'), folders: new ProbeFolders() }
}

test('the split Cargo output has a separate lock file in each debug folder', () => {
  for (const name of ['build/debug/.cargo-build-lock', 'target/debug/.cargo-artifact-lock']) {
    expect(buildFiles(name, false)).toBe(true)
    expect(buildFiles(name, true)).toBe(false)
    expect(buildFiles(`${name}.bak`, false)).toBe(false)
  }
  expect(buildFiles('target/debug/.cargo-build-lock', false)).toBe(false)
  expect(buildFiles('build/debug/.cargo-artifact-lock', false)).toBe(false)
})

test('probe cleanup only removes folders whose creation succeeded', () => {
  const { dir, root, other, folders } = fixture()
  folders.create(root, onlyFiles('sentinel'))
  writeFileSync(join(root, 'sentinel'), 'ours')
  mkdirSync(other)
  expect(() => folders.create(other, onlyFiles())).toThrow()
  folders.cleanup()
  expect(existsSync(root)).toBe(false)
  expect(existsSync(other)).toBe(true)
  rmdirSync(other)
  rmdirSync(dir)
})

test('unexpected files are reported without deleting even known siblings', () => {
  const { dir, root, folders } = fixture()
  folders.create(root, onlyFiles('sentinel'))
  const known = join(root, 'sentinel')
  writeFileSync(known, 'ours')
  const unknown = join(root, 'unexpected')
  writeFileSync(unknown, 'keep')
  expect(() => folders.cleanup()).toThrow(unknown)
  expect(existsSync(known)).toBe(true)
  expect(existsSync(unknown)).toBe(true)
  unlinkSync(unknown)
  folders.cleanup()
  rmdirSync(dir)
})

test('a replaced directory cannot inherit cleanup permission', () => {
  const { dir, root, other, folders } = fixture()
  folders.create(root, onlyFiles())
  renameSync(root, other)
  mkdirSync(root)
  expect(() => folders.cleanup()).toThrow(root)
  expect(existsSync(root)).toBe(true)
  rmdirSync(root)
  rmdirSync(other)
  rmdirSync(dir)
})

test('even an allowed build directory cannot contain a junction', () => {
  const { dir, root, other, folders } = fixture()
  folders.create(root, () => true)
  mkdirSync(other)
  const link = join(root, 'target')
  symlinkSync(other, link, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => folders.cleanup()).toThrow(link)
  expect(existsSync(other)).toBe(true)
  unlinkSync(link)
  folders.seal(root)
  writeFileSync(join(root, 'later'), 'new')
  expect(() => folders.cleanup()).toThrow(join(root, 'later'))
  unlinkSync(join(root, 'later'))
  folders.cleanup()
  rmdirSync(other)
  rmdirSync(dir)
})

test('only this probe’s updater directory and installer are expected', () => {
  const allow = updaterFiles('Example')
  const dir = 'Example-0.1.1-updater-Ab12cd'
  expect(allow(dir, true)).toBe(true)
  expect(allow(`${dir}/Example-0.1.1-installer.exe`, false)).toBe(true)
  expect(allow(`${dir}/another.exe`, false)).toBe(false)
  expect(allow(`${dir}/nested/Example-0.1.1-installer.exe`, false)).toBe(false)
  expect(allow('Other-0.1.1-updater-Ab12cd', true)).toBe(false)
  expect(allow('Example-0.1.1-updater-', true)).toBe(false)
})

test('only the NSIS uninstaller copy is expected after uninstall', () => {
  const allow = updaterFiles('Example', true)
  expect(updaterFiles('Example')('~nsu1.tmp/Un.exe', false)).toBe(false)
  expect(allow('~nsu1.tmp', true)).toBe(true)
  expect(allow('~nsu1.tmp/Un.exe', false)).toBe(true)
  expect(allow('~nsu1.tmp/Un.exe', true)).toBe(false)
  expect(allow('~nsu1.tmp', false)).toBe(false)
  expect(allow('~nsu1.tmp/other.exe', false)).toBe(false)
  expect(allow('~nsu1.tmp/sub/Un.exe', false)).toBe(false)
})

test('uninstall requires both registry keys from the same run with no foreign values or children', () => {
  const install = join(tmpdir(), 'Example')
  const marker = 'this-run'
  const valid = () => {
    const vendor = { children: 1, values: {} }
    const location = { children: 0, values: { '': install, 'ProbeRun': marker } }
    const key = {
      children: 0,
      values: {
        ProbeRun: marker,
        DisplayName: 'Example',
        Publisher: 'Example',
        MainBinaryName: 'probe.exe',
        DisplayVersion: '0.1.1',
        InstallLocation: `"${install}"`,
        UninstallString: `"${join(install, 'uninstall.exe')}"`,
      },
    }
    return { vendor, location, key }
  }
  const check = ({ vendor, location, key }: ReturnType<typeof valid>) =>
    ownsInstallation([vendor, location, key], marker, install, 'Example', 'probe')
  expect(check(valid())).toBe(true)
  for (const name of ['location', 'key'] as const) {
    const changed = valid()
    changed[name].values.ProbeRun = 'earlier-run'
    expect(check(changed)).toBe(false)
  }
  for (const name of ['vendor', 'location', 'key'] as const) {
    const changed = valid()
    changed[name].children++
    expect(check(changed)).toBe(false)
    const extra = valid()
    Object.assign(extra[name].values, { other: 1 })
    expect(check(extra)).toBe(false)
  }
  const moved = valid()
  moved.key.values.UninstallString = '"different.exe"'
  expect(check(moved)).toBe(false)
})

test('probe build cleanup accepts generated trees and rejects unexpected entries', () => {
  expect(buildFiles('target/.tauri/NSIS/makensis.exe', false)).toBe(true)
  expect(buildFiles('build/debug/deps/example.d', false)).toBe(true)
  expect(buildFiles('target/debug/probe0123456789abcdef.exe', false)).toBe(true)
  for (const root of ['target/debug', 'build/debug']) {
    expect(buildFiles(`${root}/probe.txt`, false)).toBe(true)
    expect(buildFiles(`${root}/probe.txt`, true)).toBe(false)
    expect(buildFiles(`${root}/probe.txt.bak`, false)).toBe(false)
    expect(buildFiles(`${root}/other.txt`, false)).toBe(false)
  }
  for (const name of ['target/other', 'build/unrelated', 'target/debug/extra.txt', 'src-tauri/private', 'other.txt']) {
    expect(buildFiles(name, false)).toBe(false)
    expect(buildFiles(name, true)).toBe(false)
  }
})
