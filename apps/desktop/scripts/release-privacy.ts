import { readFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, resolve } from 'node:path'

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function remapPaths(paths: string[]) {
  const flags = new Set<string>()
  // Rust uses the last matching prefix. Strip the tool directories as well as the home folder.
  for (const path of [...paths, resolve(homedir(), '.cargo'), resolve(homedir(), '.rustup')]) {
    for (const prefix of [path, path.replaceAll('\\', '/'), `\\\\?\\${path}`])
      flags.add(`--remap-path-prefix=${prefix}=build`)
  }
  return [...flags].join('\x1f')
}

export function scanner(privateNames: string[], username: string, paths: string[]) {
  if (!username || !privateNames.length || privateNames.some(s => typeof s !== 'string' || !s.trim()))
    throw new Error('The local release privacy policy is missing or invalid.')
  // Names of up to three letters turn up by chance in compiled code.
  const names = privateNames.filter(s => s.length > 3).map(s => `(?<![a-z0-9])${escape(s)}(?![a-z0-9])`)
  const local = [username, ...paths.flatMap(p => [p, p.replaceAll('\\', '/'), p.replaceAll('\\', '\\\\')])].map(escape)
  const found = new RegExp([...names, ...local].join('|'), 'i')
  return (bytes: Buffer, allowed = '') => {
    for (const text of [bytes.toString('latin1'), bytes.toString('utf16le'), bytes.toString('utf16le', 1)]) {
      if (found.test(allowed ? text.replaceAll(allowed, ' ') : text))
        throw new Error('Release blocked: a private name or local path was found.')
    }
  }
}

export async function releasePrivacy(root: string, secrets: string) {
  const paths = [root, homedir(), tmpdir(), process.env.CARGO_HOME, process.env.RUSTUP_HOME].filter(
    (p): p is string => !!p,
  )
  const { privateNames } = JSON.parse(await readFile(resolve(secrets, '../privacy/policy.json'), 'utf8'))
  const scan = scanner(privateNames ?? [], userInfo().username, paths)
  return {
    rustflags: remapPaths(paths),
    checkText: (text: string) => scan(Buffer.from(text)),
    // The app has to contain its server's address. Nothing else may name the deployment.
    async check(file: string, serviceOrigin?: string) {
      scan(Buffer.from(basename(file)))
      scan(await readFile(file), serviceOrigin && new URL(serviceOrigin).hostname)
    },
  }
}
