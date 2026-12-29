import { createHash, createPublicKey, verify } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { updateConfig } from './update-config'

export const repo = 'Rettend/civup'
export const channel = 'desktop-latest'
const base = `https://github.com/${repo}/releases/download`
export const updates = updateConfig({
  endpoint: `${base}/${channel}/latest.json`,
  publicKey:
    'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDg0MEU1QUUyMzhFMjU3RjIKUldUeVYrSTQ0bG9PaEhyblFqK1ovVlBwSzY3SkNwNGZTWlFjZnR3Vk1tSlpYQXlpVmhsZy9RN3gK',
})

export function versionParts(version: string) {
  const values = version.split('.')
  if (values.length !== 3 || values.some(v => !/^(0|[1-9]\d{0,4})$/.test(v) || Number(v) > 65535))
    throw new Error('Use a Windows release version such as 0.1.0.')
  return values.map(Number)
}

export function newer(version: string, previous: string) {
  const a = versionParts(version)
  const b = versionParts(previous)
  return (a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!) > 0
}

export function checkHistory(version: string, tags: string[]) {
  versionParts(version)
  for (const tag of tags) {
    if (tag.startsWith('desktop-v') && newer(tag.slice('desktop-v'.length), version))
      throw new Error(`Cannot publish an older version than ${tag}.`)
  }
}

export function names(version: string) {
  versionParts(version)
  const exe = `CivUp_${version}_x64-setup.exe`
  return { exe, signature: `${exe}.sig`, checksum: `${exe}.sha256`, tag: `desktop-v${version}` }
}

export function manifest(version: string, signature: string) {
  const { exe, tag } = names(version)
  return { version, platforms: { 'windows-x86_64': { signature, url: `${base}/${tag}/${exe}` } } }
}

export function sha256(data: Uint8Array | string) {
  return createHash('sha256').update(data).digest('hex')
}

// Tauri signs both the prehashed installer and its trusted, version-bearing minisign comment.
export function verifyInstaller(exe: Buffer, signature: string, version: string, publicKey = updates.publicKey) {
  const key = Buffer.from(Buffer.from(publicKey, 'base64').toString().trim().split(/\r?\n/)[1] ?? '', 'base64')
  const lines = Buffer.from(signature, 'base64').toString().trimEnd().split(/\r?\n/)
  const packet = Buffer.from(lines[1] ?? '', 'base64')
  const comment = lines[2]?.match(/^trusted comment: (.+)$/)?.[1]
  if (
    lines.length !== 4 ||
    packet.length !== 74 ||
    packet.toString('ascii', 0, 2) !== 'ED' ||
    !packet.subarray(2, 10).equals(key.subarray(2, 10)) ||
    !comment ||
    comment
      .split('\t')
      .filter(field => field.startsWith('version:'))
      .join() !== `version:${version}`
  )
    throw new Error('Installer signature or signed version does not match.')
  const signer = createPublicKey({
    format: 'der',
    type: 'spki',
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]),
  })
  const sig = packet.subarray(10)
  if (
    !verify(null, createHash('blake2b512').update(exe).digest(), signer, sig) ||
    !verify(null, Buffer.concat([sig, Buffer.from(comment)]), signer, Buffer.from(lines[3]!, 'base64'))
  )
    throw new Error('Invalid installer signature.')
}

export function requireTarget(expected: string, actual: string | undefined) {
  if (!expected || expected !== actual) throw new Error('Select the approved desktop release target.')
}

export function validateFiles(
  version: string,
  files: {
    exe: Buffer
    signature: string
    checksum: string
    latest: unknown
  },
  receipt: { version: string; sha256: string; target: string },
  target: string,
) {
  requireTarget(target, receipt.target)
  const digest = sha256(files.exe)
  if (
    receipt.version !== version ||
    receipt.sha256 !== digest ||
    files.checksum !== `${digest}  ${names(version).exe}\n` ||
    !isDeepStrictEqual(files.latest, manifest(version, files.signature))
  )
    throw new Error('Release files do not match the approved build.')
  verifyInstaller(files.exe, files.signature, version)
}
