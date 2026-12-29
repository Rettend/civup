import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import {
  discordRuntimeResources,
  discordSocialConfig,
  validateDiscordPe,
  validateDiscordRuntime,
} from '../apps/desktop/scripts/discord-runtime'

function pe(machine = 0x8664, magic = 0x20b) {
  const b = Buffer.alloc(256)
  b.write('MZ')
  b.writeUInt32LE(64, 0x3c)
  b.write('PE\0\0', 64)
  b.writeUInt16LE(machine, 68)
  b.writeUInt16LE(0x2000, 86)
  b.writeUInt16LE(magic, 88)
  return b
}
describe('optional native Discord packaging', () => {
  test('rejects absent, malformed, ARM64, x86 and unpinned binaries without loading them', () => {
    expect(() => validateDiscordPe(pe())).not.toThrow()
    for (const b of [Buffer.alloc(0), Buffer.from('not a library'), pe(0xaa64), pe(0x14c, 0x10b)])
      expect(() => validateDiscordPe(b)).toThrow()
    const invalid = pe()
    invalid.writeUInt32LE(0xffffffff, 0x3c)
    expect(() => validateDiscordPe(invalid)).toThrow()
    expect(() => validateDiscordRuntime(pe())).toThrow('pinned release')
  })
  test('is opt-in and takes only local root configuration, not application identifiers or download URLs', () => {
    expect(discordSocialConfig(undefined)).toBeNull()
    expect(discordSocialConfig(false)).toBeNull()
    expect(discordSocialConfig({ sdkRoot: 'local-sdk' })).toEqual({ sdkRoot: 'local-sdk' })
    for (const value of [true, '', {}, { sdkRoot: '' }, { sdkRoot: 'local-sdk', applicationId: '123' }])
      expect(() => discordSocialConfig(value)).toThrow()
  })
  test('does not return resources for a missing or unpinned SDK', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'desktop-sdk-'))
    try {
      await expect(discordRuntimeResources(root)).rejects.toThrow()
      await mkdir(resolve(root, 'bin/release'), { recursive: true })
      await writeFile(resolve(root, 'bin/release/discord_partner_sdk.dll'), pe())
      await writeFile(resolve(root, 'License-Notices.txt'), 'Synthetic notices. '.repeat(10))
      await expect(discordRuntimeResources(root)).rejects.toThrow('pinned release')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
