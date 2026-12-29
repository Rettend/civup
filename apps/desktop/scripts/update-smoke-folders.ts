import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { resolve } from 'node:path'

type Allowed = (name: string, directory: boolean) => boolean

function refuse(path: string): never {
  throw new Error(`Left in place: ${path}`)
}

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (stat.isSymbolicLink() || !stat.isDirectory() || !stat.ino) refuse(path)
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

// lstat alone does not identify every Windows reparse tag.
function checkReparsePoints(root: string) {
  if (process.platform !== 'win32') return
  const child = Bun.spawnSync(
    [
      'pwsh',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `
 $ErrorActionPreference='Stop'
 function Check([IO.FileSystemInfo]$item) {
   if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { [Console]::Write($item.FullName); exit 2 }
   if ($item -is [IO.DirectoryInfo]) { foreach($child in $item.EnumerateFileSystemInfos()){Check $child} }
 }
 Check ([IO.DirectoryInfo]::new($env:PROBE_ROOT))
 `,
    ],
    { windowsHide: true, env: { ...process.env, PROBE_ROOT: root }, stdin: 'ignore' },
  )
  if (!child.success) refuse(child.stdout.toString().trim() || root)
}

export class ProbeFolders {
  private readonly created = new Map<string, { id: string; allowed: Allowed }>()

  create(path: string, allowed: Allowed) {
    mkdirSync(path)
    this.created.set(path, { id: identity(path), allowed })
  }

  inspect(root: string, allow?: Allowed) {
    const owned = this.created.get(root)
    if (!owned || identity(root) !== owned.id) refuse(root)
    const accepted = allow ?? owned.allowed
    checkReparsePoints(root)
    const entries = new Map<string, boolean>()
    function visit(dir: string, prefix: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const name = prefix + entry.name
        const path = resolve(dir, entry.name)
        if (entry.isSymbolicLink() || !(entry.isFile() || entry.isDirectory()) || !accepted(name, entry.isDirectory()))
          refuse(path)
        if (entry.isDirectory()) visit(path, `${name}/`)
        entries.set(name, entry.isDirectory())
      }
    }
    visit(root, '')
    return entries
  }

  seal(root: string) {
    const entries = this.inspect(root)
    this.created.get(root)!.allowed = (name, dir) => entries.get(name) === dir
  }

  cleanup() {
    const left: string[] = []
    for (const [root] of this.created) {
      try {
        const entries = this.inspect(root)
        for (const [name, dir] of entries) {
          const path = resolve(root, name)
          if (dir) rmdirSync(path)
          else unlinkSync(path)
        }
        rmdirSync(root)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(root)) continue
        left.push(e instanceof Error && e.message.startsWith('Left in place:') ? e.message : `Left in place: ${root}`)
      }
    }
    if (left.length) throw new Error(left.join('\n'))
  }
}

export function onlyFiles(...names: string[]): Allowed {
  return (name, dir) => !dir && names.includes(name)
}

export function updaterFiles(product: string, afterUninstall = false): Allowed {
  const base = `${product}-0.1.1`
  const prefix = `${base}-updater-`
  return (name, dir) => {
    if (afterUninstall && name === (dir ? '~nsu1.tmp' : '~nsu1.tmp/Un.exe')) return true
    const [folder, file, ...extra] = name.split('/')
    return (
      !!folder &&
      folder.startsWith(prefix) &&
      /^[\w-]+$/.test(folder.slice(prefix.length)) &&
      !extra.length &&
      (dir ? file === undefined : file === `${base}-installer.exe`)
    )
  }
}

export function buildFiles(name: string, dir: boolean) {
  if (dir && /^(target|build)$/.test(name)) return true
  if (name.startsWith('target/.tauri/NSIS/')) return true
  if (dir && /^target\/\.tauri(\/NSIS)?$/.test(name)) return true
  if (!dir && /^(target|build)\/(\.rustc_info\.json|CACHEDIR\.TAG)$/.test(name)) return true
  if (dir && /^(target|build)\/debug$/.test(name)) return true
  if (!dir && (name === 'build/debug/.cargo-build-lock' || name === 'target/debug/.cargo-artifact-lock')) return true
  if (!dir && /^(target|build)\/debug\/probe\.txt$/.test(name)) return true
  if (/^(target|build)\/debug\/(build|deps|\.fingerprint|examples|incremental|bundle|nsis)(\/|$)/.test(name))
    return true
  if (!dir && /^(target|build)\/debug\/(\.cargo-lock|probe[a-f0-9]{16}\.(d|exe|pdb))$/.test(name)) return true
  return dir
    ? ['dist', 'src-tauri', 'src-tauri/src', 'src-tauri/gen', 'src-tauri/gen/schemas'].includes(name)
    : /^(test\.key(\.pub)?|dist\/index\.html|src-tauri\/(Cargo\.(toml|lock)|build\.rs|icon\.ico|installer\.nsi|probe\.txt|src\/main\.rs|tauri\.conf\.json|gen\/schemas\/[\w-]+\.json))$/.test(
        name,
      )
}
