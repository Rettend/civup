import type { Store } from '../apps/desktop/scripts/release-github'
import { expect, test } from 'bun:test'
import { basename } from 'node:path'
import { channel, manifest, names, sha256 } from '../apps/desktop/scripts/release-files'
import { publishDesktop, sourceTree } from '../apps/desktop/scripts/release-github'

const version = '0.1.1'
const tree = 'a'.repeat(40)
const commit = 'b'.repeat(40)
const n = names(version)
const latest = 'latest.json'
const files = [n.exe, n.signature, n.checksum]
const local = (file: string) => Buffer.from(file === latest ? JSON.stringify(manifest(version, 'proof')) : file)
const hashes = Object.fromEntries([...files, latest].map(file => [file, sha256(local(file))]))

function fixture() {
  const data: ReturnType<Store['read']> = { releases: [], tags: new Map() }
  const bytes = new Map<number, Buffer>()
  const writes: string[][] = []
  const log: string[] = []
  const backups: Buffer[] = []
  const reads: string[] = []
  let id = 0
  const create = (tag: string) => {
    const release = { tag_name: tag, assets: [] as (typeof data.releases)[number]['assets'], draft: false }
    data.releases.push(release)
    data.tags.set(tag, commit)
    return release
  }
  const asset = (tag: string, file: string, value = local(file), state = 'uploaded') => {
    const a = { name: file, id: ++id, state }
    data.releases.find(r => r.tag_name === tag)!.assets.push(a)
    bytes.set(a.id, value)
    return a
  }
  const store: Store = {
    commits: () => [{ tree, sha: commit }],
    read: () => structuredClone(data),
    async download(a) {
      reads.push(a.name)
      const value = bytes.get(a.id)!
      return { bytes: value, hash: sha256(value) }
    },
    async backup(value) {
      backups.push(value)
    },
    write(args) {
      writes.push(args)
      const tag = args[2]!
      if (args[1] === 'create') {
        expect(args[args.indexOf('--target') + 1]).toBe(commit)
        expect(args).toContain('--latest=false')
        if (tag === n.tag) expect(args.slice(-4)).toEqual(['--title', 'CivUp 0.1.1', '--notes', 'New things'])
        create(tag)
      } else if (args[1] === 'upload') {
        const file = basename(args.at(-1)!)
        expect(args).not.toContain('--clobber')
        asset(tag, file)
      } else if (args[1] === 'edit') {
        expect(args).toContain('--latest')
        expect(tag).toBe(n.tag)
        expect(
          data.releases
            .find(r => r.tag_name === tag)!
            .assets.map(a => a.name)
            .sort(),
        ).toEqual([...files].sort())
      } else {
        expect(args[2]).toBe('DELETE')
        const removed = Number(args.at(-1)!.split('/').at(-1))
        for (const r of data.releases) r.assets = r.assets.filter(a => a.id !== removed)
      }
    },
  }
  const run = (publish = true) =>
    publishDesktop(store, version, tree, 'out', hashes, 'New things', publish, line => log.push(line))
  return { create, asset, run, store, data, bytes, writes, log, backups, reads }
}

test('clean source and matching main tree required; preview is read only', async () => {
  expect(() => sourceTree(' M changed', tree)).toThrow('clean')
  expect(() => sourceTree('?? untracked', tree)).toThrow('clean')
  expect(() => sourceTree('', 'missing')).toThrow()
  const f = fixture()
  await f.run(false)
  expect(f.writes).toHaveLength(0)
  expect(f.backups).toHaveLength(0)
  expect(f.log.filter(l => l.includes('"upload"'))).toHaveLength(4)
  for (const file of [...files, latest]) expect(f.log.join('\n')).toContain(file)
  f.store.commits = () => [{ tree: 'c'.repeat(40), sha: commit }]
  await expect(f.run()).rejects.toThrow('main')
  expect(f.writes).toHaveLength(0)
})

test('fresh publication verifies the three versioned assets and resumes without rewriting them', async () => {
  const f = fixture()
  await f.run()
  expect(f.reads.slice(0, 3)).toEqual(files)
  expect(f.data.releases.map(r => r.assets.map(a => a.name))).toEqual([files, [latest]])
  f.writes.length = 0
  await f.run()
  expect(f.writes).toHaveLength(0)
})

test('partial uploads resume; manifest backup precedes deletion; missing manifest is repairable', async () => {
  const f = fixture()
  f.create(n.tag)
  f.asset(n.tag, n.exe)
  f.asset(n.tag, n.signature, Buffer.alloc(0), 'starter')
  f.create(channel)
  const previous = Buffer.from('{"version":"0.1.0"}')
  f.asset(channel, latest, previous)
  const write = f.store.write
  f.store.write = args => {
    if (args[1] === 'upload' && args[2] === channel) throw new Error('interrupted')
    if (args[2] === 'DELETE' && f.reads.includes(n.checksum)) expect(f.backups).toEqual([previous])
    write(args)
  }
  await expect(f.run()).rejects.toThrow('interrupted')
  expect(f.backups).toEqual([previous])
  expect(f.data.releases[1]!.assets).toHaveLength(0)
  f.store.write = write
  f.writes.length = 0
  await f.run()
  expect(f.writes.map(a => a.slice(1, 3))).toEqual([
    ['edit', n.tag],
    ['upload', channel],
  ])
})

test('mismatches, orphan tags, newer versions and wrong tag targets all refuse', async () => {
  for (const bad of ['asset', 'tag', 'newer', 'wrongTree', 'futureManifest', 'differentManifest']) {
    const f = fixture()
    f.create(channel)
    if (bad === 'asset') {
      f.create(n.tag)
      f.asset(n.tag, n.exe, Buffer.from('different'))
    }
    if (bad === 'tag') f.data.tags.set(n.tag, commit)
    if (bad === 'newer') f.create('desktop-v1.0.0')
    if (bad === 'wrongTree') {
      f.create(n.tag)
      f.data.tags.set(n.tag, 'c'.repeat(40))
    }
    if (bad === 'futureManifest') f.asset(channel, latest, Buffer.from('{"version":"1.0.0"}'))
    if (bad === 'differentManifest') f.asset(channel, latest, Buffer.from('{"version":"0.1.1"}'))
    await expect(f.run()).rejects.toThrow()
    expect(f.writes).toHaveLength(0)
  }
})

test('a bad download or concurrent newer publication leaves the current manifest intact', async () => {
  for (const kind of ['corrupt', 'newer']) {
    const f = fixture()
    f.create(channel)
    f.asset(channel, latest, Buffer.from('{"version":"0.1.0"}'))
    const download = f.store.download
    f.store.download = async (a, keep) => {
      if (a.name === n.checksum) {
        if (kind === 'corrupt') return { hash: 'wrong' }
        f.create('desktop-v1.0.0')
      }
      return download(a, keep)
    }
    await expect(f.run()).rejects.toThrow()
    expect(f.backups).toHaveLength(0)
    expect(f.writes.some(a => a.includes('DELETE'))).toBe(false)
  }
})
