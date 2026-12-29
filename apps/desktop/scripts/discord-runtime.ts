import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'

// Pins the reviewed Windows x64 release, not an SDK download location. No
// provider binary, header, import library, or private application ID is tracked.
export const discordRuntimeSha256 = 'f9953495b0d6263cc0b926e70f00adc2e3dda478e216ac6c8b36ba23840ab8ee'

export function validateDiscordPe(bytes: Uint8Array) {
  const b = Buffer.from(bytes)
  if (b.length < 64 || b.toString('ascii', 0, 2) !== 'MZ')
    throw new Error('The optional Discord runtime is not a Windows DLL.')
  const pe = b.readUInt32LE(0x3c)
  if (pe < 64 || pe + 26 > b.length || b.toString('ascii', pe, pe + 4) !== 'PE\0\0')
    throw new Error('The optional Discord runtime has an invalid PE header.')
  if (b.readUInt16LE(pe + 4) !== 0x8664 || b.readUInt16LE(pe + 24) !== 0x20b || !(b.readUInt16LE(pe + 22) & 0x2000))
    throw new Error('Use the Windows x64 release Discord runtime.')
}

export function validateDiscordRuntime(bytes: Uint8Array) {
  validateDiscordPe(bytes)
  if (createHash('sha256').update(bytes).digest('hex') !== discordRuntimeSha256)
    throw new Error('The optional Discord runtime does not match the pinned release.')
}

export function discordSocialConfig(value: unknown): { sdkRoot: string } | null {
  if (value === undefined || value === false) return null
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('discordSocial must contain sdkRoot, or be false.')
  const config = value as Record<string, unknown>
  if (
    Object.keys(config).some(key => key !== 'sdkRoot') ||
    typeof config.sdkRoot !== 'string' ||
    !config.sdkRoot.trim()
  )
    throw new Error('Set discordSocial.sdkRoot to a local SDK folder.')
  return { sdkRoot: config.sdkRoot }
}

export async function discordRuntimeResources(sdkRoot: string, validate = validateDiscordRuntime) {
  const root = await realpath(sdkRoot)
  // Never select debug/ARM64 or unreviewed optional Krisp model/dependency files.
  const dll = resolve(root, 'bin/release/discord_partner_sdk.dll')
  const notices = resolve(root, 'License-Notices.txt')
  validate(await readFile(dll))
  const text = await readFile(notices, 'utf8')
  if (text.length < 100 || text.length > 2 * 1024 * 1024)
    throw new Error('The Discord dependency notices are missing or invalid.')
  return { [dll]: 'discord_partner_sdk.dll', [notices]: 'discord-sdk-notices.txt' }
}
