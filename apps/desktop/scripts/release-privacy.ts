import { readFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { resolve } from 'node:path'
import { discordRuntimeSha256 } from './discord-runtime'
import { sha256 } from './release-files'

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function remapPaths(paths: string[]) {
  const flags = new Set<string>()
  for (const path of paths) {
    for (const prefix of [path, path.replaceAll('\\', '/'), `\\\\?\\${path}`])
      flags.add(`--remap-path-prefix=${prefix}=build`)
  }
  return [...flags].join('\x1f')
}

const analyzerBunSha256 = 'cb1d8e6564e655e49d30cead359750a1cbbd12f42651caa4b62244d7bd93c244'

export function verifyAnalyzerRuntime(bytes: Buffer) {
  if (sha256(bytes) !== analyzerBunSha256)
    throw new Error('Use the pinned Windows x64 Bun 1.4.4 executable for the analyzer.')
  return bytes
}

const context = 64
const overlap = 4096
const blocked = () => new Error('Release blocked: private text or an absolute build path was found.')

// Lossy UTF-8 decoding of a binary makes re-encoding the text prefix unreliable.
function byteIndex(bytes: Buffer, text: string, match: RegExpExecArray, alignment: number) {
  if (alignment >= 0) return alignment + match.index * 2
  const prefix = match[0].slice(0, 3)
  let offset = -1
  for (let i = text.indexOf(prefix); i >= 0 && i <= match.index; i = text.indexOf(prefix, i + 1)) {
    offset = bytes.indexOf(prefix, offset + 1)
    if (offset < 0) throw blocked()
  }
  return offset
}

function checkRuntimeMatch(
  runtime: Buffer,
  bytes: Buffer,
  text: string,
  match: RegExpExecArray,
  alignment: number,
  from: number,
  until: number,
  kind: 'path' | 'name',
) {
  const offset = byteIndex(bytes, text, match, alignment)
  if (offset < from || offset >= until) return
  const encoding = alignment < 0 ? 'utf8' : 'utf16le'
  const suffix = kind === 'path' ? text.slice(match.index + match[0].length).split(/[\p{Cc}"<>|]/u, 1)[0]! : ''
  const value = Buffer.from(match[0] + suffix, encoding)
  const end = offset + value.length
  if (
    offset < context ||
    value.length > 1536 ||
    end + context > bytes.length ||
    !bytes.subarray(offset, end).equals(value) ||
    !runtime.includes(bytes.subarray(offset - context, end + context))
  )
    throw blocked()
}

export function scanner(privateNames: string[], username: string, paths: string[], source?: 'discord' | Buffer) {
  if (!username || !privateNames.length || privateNames.some(s => typeof s !== 'string' || !s.trim()))
    throw new Error('The local release privacy policy is missing or invalid.')
  const names = [...new Set(privateNames)].map(escape).join('|')
  // Short names also occur inside ordinary words and compressed bytes. Require text boundaries.
  const word = new RegExp(
    `(?<=^|[\\x00\\s\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e])(?:${names})(?=$|[\\x00\\s\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e])`,
    'gi',
  )
  const literal = new RegExp(
    [username, ...paths.flatMap(p => [p, p.replaceAll('\\', '/'), p.replaceAll('\\', '\\\\')])].map(escape).join('|'),
    'i',
  )
  const absolute =
    /[a-z]:[\\/]+(?:users|documents and settings|build|work|workspace|projects|repos|source|checkout|rustc|cargo|temp)[\\/]|[a-z]:[\\/][^\p{Cc}"<>|]{1,220}[\\/](?:src-tauri|target|\.cargo|\.rustup|\.gitbutler-worktrees)[\\/]/giu
  // oxlint-disable-next-line no-control-regex -- OpenSSL stores RFC 3820 object names as NUL-terminated strings.
  const proxyNames = new RegExp('(?:^|\\x00)id-[a-z]{3}(?:-independent|-inheritAll|-anyLanguage)?(?=\\x00)', 'g')
  const inspect = (bytes: Buffer, from: number, until: number) => {
    for (const alignment of [-1, 0, 1]) {
      const text = alignment < 0 ? bytes.toString('utf8') : bytes.toString('utf16le', alignment)
      const strings = Buffer.isBuffer(source) ? text : text.replace(proxyNames, ' ')
      if (literal.test(text)) throw blocked()
      for (const match of strings.matchAll(word)) {
        if (!Buffer.isBuffer(source)) throw blocked()
        checkRuntimeMatch(source, bytes, text, match, alignment, from, until, 'name')
      }
      if (source === 'discord') continue
      for (const match of text.matchAll(absolute)) {
        if (!source) throw blocked()
        checkRuntimeMatch(source, bytes, text, match, alignment, from, until, 'path')
      }
    }
  }
  return async (chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) => {
    let tail: Buffer = Buffer.alloc(0)
    let from = 0
    for await (const chunk of chunks) {
      const bytes = Buffer.concat([tail, chunk])
      // Defer paths near the end until their trailing context is available.
      const until = Math.max(0, bytes.length - overlap / 2)
      inspect(bytes, from, until)
      tail = bytes.subarray(-overlap)
      from = until - (bytes.length - tail.length)
    }
    if (Buffer.isBuffer(source)) inspect(tail, from, tail.length)
  }
}

export async function releasePrivacy(root: string, secrets: string, target: string) {
  const paths = [root, homedir(), tmpdir(), process.env.CARGO_HOME, process.env.RUSTUP_HOME].filter(
    (p): p is string => !!p,
  )
  let names: string[]
  try {
    const policy = JSON.parse(await readFile(resolve(secrets, '../privacy/policy.json'), 'utf8'))
    if (!Array.isArray(policy.privateNames) || !policy.privateNames.length) throw new Error()
    names = [...policy.privateNames, target]
  } catch {
    throw new Error('The local release privacy policy is missing or invalid.')
  }
  return {
    rustflags: remapPaths(paths),
    async checkAnalyzer(file: string) {
      const runtime = verifyAnalyzerRuntime(await readFile(process.execPath))
      await scanner(names, userInfo().username, paths, runtime)(Bun.file(file).stream())
    },
    async check(file: string) {
      // Only the unchanged, pinned SDK may contain the vendor's own build paths.
      if (file.endsWith('discord_partner_sdk.dll')) {
        const bytes = await readFile(file)
        if (sha256(bytes) !== discordRuntimeSha256) throw new Error('Discord runtime changed after staging.')
        await scanner(names, userInfo().username, paths, 'discord')([bytes])
        return
      }
      await scanner(names, userInfo().username, paths)(Bun.file(file).stream())
    },
  }
}
