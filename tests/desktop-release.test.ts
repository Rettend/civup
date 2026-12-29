import { expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { cargoJobs, parseArgs } from '../apps/desktop/scripts/release'
import {
  checkHistory,
  manifest,
  names,
  newer,
  sha256,
  validateFiles,
  verifyInstaller,
} from '../apps/desktop/scripts/release-files'

test('Cargo uses one job per free GiB, bounded between two and eight', () => {
  expect([1, 2, 5.9, 8, 12].map(gib => cargoJobs(gib * 1024 ** 3))).toEqual(['2', '2', '5', '8', '8'])
})

const version = '0.1.10'
const n = names(version)
test('a stable desktop tag points to the exact versioned Windows installer', () => {
  const latest = manifest(version, 'signed')
  expect(latest).toEqual({
    version,
    platforms: {
      'windows-x86_64': {
        signature: 'signed',
        url: 'https://github.com/Rettend/civup/releases/download/desktop-v0.1.10/CivUp_0.1.10_x64-setup.exe',
      },
    },
  })
})

test('only an explicit publish flag on upload allows a write', () => {
  expect(parseArgs(['upload', version]).publish).toBe(false)
  expect(parseArgs(['upload', version, '--publish']).publish).toBe(true)
  for (const command of [
    ['build', version, '--publish'],
    ['upload', version, '--publish=true'],
    ['upload', version, '--publish', '--force'],
  ])
    expect(() => parseArgs(command)).toThrow()
})

test('desktop versions allow resuming the same release and independent of server tags', () => {
  expect(newer(version, '0.1.9')).toBe(true)
  expect(newer('1.0.0', '0.99.99')).toBe(true)
  checkHistory(version, ['v9.9.9', 'desktop-latest', 'desktop-v0.1.9', n.tag])
  for (const tag of ['desktop-v0.2.0', 'desktop-vinvalid']) expect(() => checkHistory(version, [tag])).toThrow()
  for (const bad of ['v0.1.0', '../latest', '0.01.1', '1.2', '1.2.3-beta', '0.1.65536'])
    expect(() => names(bad)).toThrow()
})

test('rejects a different build target, mixed files, changed metadata or unsigned packages', () => {
  const exe = Buffer.from('synthetic package')
  const receipt = { version, target: 'approved', sha256: sha256(exe) }
  const files = {
    exe,
    signature: 'invalid',
    checksum: `${receipt.sha256}  ${n.exe}\n`,
    latest: manifest(version, 'invalid'),
  }
  expect(() => validateFiles(version, files, receipt, 'other')).toThrow('target')
  for (const change of [
    { exe: Buffer.from('other') },
    { latest: manifest('0.2.0', 'invalid') },
    { checksum: 'tampered' },
    { signature: 'other' },
  ])
    expect(() => validateFiles(version, { ...files, ...change }, receipt, 'approved')).toThrow('match')
  expect(() => validateFiles(version, files, receipt, 'approved')).toThrow('signature')
})

test('both minisign signatures and the announced version are required', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  const id = Buffer.alloc(8, 1)
  const encoded = (s: string) => Buffer.from(s).toString('base64')
  const key = encoded(`untrusted comment: test\n${Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64')}`)
  const exe = Buffer.from('synthetic')
  const signature = sign(null, createHash('blake2b512').update(exe).digest(), privateKey)
  const packet = Buffer.concat([Buffer.from('ED'), id, signature]).toString('base64')
  const comment = Buffer.from(`timestamp:1\tversion:${version}`)
  const proof = sign(null, Buffer.concat([signature, comment]), privateKey).toString('base64')
  const text = `untrusted comment: test\n${packet}\ntrusted comment: ${comment}\n${proof}`
  verifyInstaller(exe, encoded(text), version, key)
  expect(() => verifyInstaller(Buffer.from('other'), encoded(text), version, key)).toThrow()
  expect(() => verifyInstaller(exe, encoded(text), '1.0.0', key)).toThrow()
  expect(() => verifyInstaller(exe, encoded(text.replace(version, '1.0.0')), '1.0.0', key)).toThrow()
})
