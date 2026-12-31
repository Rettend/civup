import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { channel, checkHistory, names, newer, repo, sha256 } from './release-files'

interface Asset {
  id: number
  name: string
  state: string
}
interface Release {
  tag_name: string
  assets: Asset[]
  draft: boolean
}
interface Snapshot {
  releases: Release[]
  tags: Map<string, string>
}
export interface Store {
  commits: () => { sha: string; tree: string }[]
  read: () => Snapshot
  download: (asset: Asset, manifest: boolean) => Promise<{ hash: string; bytes?: Buffer }>
  write: (args: string[]) => void
  backup: (bytes: Buffer) => Promise<void>
}
const api = `repos/${repo}`
const latest = 'latest.json'

export function sourceTree(status: string, tree: string) {
  if (status || !/^[0-9a-f]{40}$/.test(tree)) throw new Error('Build the release from a clean Git checkout.')
  return tree
}

export function github(dir: string, capture: (args: string[]) => string): Store {
  const pages = <T>(path: string): T[] =>
    JSON.parse(capture(['gh', 'api', '--paginate', '--slurp', `${api}/${path}?per_page=100`])).flat()
  return {
    commits() {
      const rows = capture([
        'gh',
        'api',
        '--paginate',
        `${api}/commits?sha=main&per_page=100`,
        '--jq',
        '.[] | [.sha,.commit.tree.sha] | @tsv',
      ])
      return rows.split(/\r?\n/).map(line => {
        const [sha = '', tree = ''] = line.split('\t')
        return { sha, tree }
      })
    },
    read() {
      for (let attempt = 1; ; attempt++) {
        const tags = new Map(pages<{ name: string; commit: { sha: string } }>('tags').map(t => [t.name, t.commit.sha]))
        const releases = pages<Release>('releases')
        // GitHub lists a new release up to a minute after its tag.
        const missing = [...tags.keys()].some(
          tag => (tag === channel || tag.startsWith('desktop-v')) && !releases.some(r => r.tag_name === tag),
        )
        if (!missing || attempt === 7) return { releases, tags }
        Bun.sleepSync(10_000)
      }
    },
    async download(asset, manifest) {
      const child = Bun.spawn(
        ['gh', 'api', `${api}/releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream'],
        { windowsHide: true, stdin: 'ignore', stderr: 'inherit', stdout: 'pipe' },
      )
      const hash = createHash('sha256')
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of child.stdout) {
        size += chunk.byteLength
        hash.update(chunk)
        if (manifest && size <= 256 * 1024) chunks.push(Buffer.from(chunk))
      }
      if ((await child.exited) !== 0 || !size || (manifest && size > 256 * 1024))
        throw new Error(`Could not verify ${asset.name}.`)
      return { hash: hash.digest('hex'), bytes: manifest ? Buffer.concat(chunks) : undefined }
    },
    write(args) {
      capture(['gh', ...args])
    },
    async backup(bytes) {
      const path = resolve(dir, `previous-${sha256(bytes)}.json`)
      if (!(await Bun.file(path).exists())) await writeFile(path, bytes, { flag: 'wx' })
      if (!(await readFile(path)).equals(bytes)) throw new Error('Could not preserve the previous manifest.')
    },
  }
}

export async function publishDesktop(
  store: Store,
  version: string,
  tree: string,
  dir: string,
  hashes: Record<string, string>,
  notes: string,
  publish: boolean,
  log: (text: string) => void = console.warn,
) {
  const n = names(version)
  const files = [n.exe, n.signature, n.checksum]
  sourceTree('', tree)
  const commits = store.commits().filter(c => c.tree === tree)
  if (!commits.length) throw new Error('No commit on public main has the source tree recorded by this build.')
  const inspect = () => {
    const { tags, releases } = store.read()
    const find = (tag: string) => releases.find(r => r.tag_name === tag)
    for (const tag of tags.keys()) {
      if ((tag === channel || tag.startsWith('desktop-v')) && !find(tag))
        throw new Error(`Tag ${tag} exists without a release. Resolve the orphan tag before publishing.`)
    }
    checkHistory(
      version,
      releases.map(r => r.tag_name),
    )
    const release = find(n.tag)
    const current = find(channel)
    if (release?.draft || current?.draft)
      throw new Error('Resolve the existing draft desktop release before publishing.')
    if (release && !commits.some(c => c.sha === tags.get(n.tag)))
      throw new Error('The existing desktop tag points to different source code.')
    if (release?.assets.some(a => !files.includes(a.name)) || current?.assets.some(a => a.name !== latest))
      throw new Error('Unexpected assets in a desktop release.')
    return { release, current }
  }
  const action = (args: string[]) => {
    log(`gh ${args.map(arg => JSON.stringify(arg)).join(' ')}`)
    if (publish) store.write(args)
  }
  const create = (tag: string, title: string, text: string) =>
    action([
      'release',
      'create',
      tag,
      '--repo',
      repo,
      '--target',
      commits[0]!.sha,
      '--latest=false',
      '--title',
      title,
      '--notes',
      text,
    ])
  const upload = (tag: string, file: string) => action(['release', 'upload', tag, '--repo', repo, resolve(dir, file)])
  const remove = (a: Asset) => action(['api', '--method', 'DELETE', `${api}/releases/assets/${a.id}`])
  const checked = new Set<number>()
  const verify = async (asset: Asset) => {
    if (checked.has(asset.id)) return
    if (asset.state !== 'uploaded' || (await store.download(asset, false)).hash !== hashes[asset.name])
      throw new Error(`Remote ${asset.name} differs from this build.`)
    checked.add(asset.id)
  }
  const readChannel = async (current: Release | undefined) => {
    const asset = current?.assets[0]
    if (!asset || asset.state === 'starter') return { asset, done: false }
    const { bytes, hash } = await store.download(asset, true)
    if (!bytes || asset.state !== 'uploaded') throw new Error('Could not verify the current manifest.')
    const prior = JSON.parse(bytes.toString()).version
    if (newer(prior, version)) throw new Error('The desktop channel is already newer.')
    if (prior === version && hash !== hashes[latest]) throw new Error('This version already has a different manifest.')
    return { asset, bytes, done: prior === version }
  }
  const initial = inspect()
  await readChannel(initial.current)
  // Never overwrite a completed versioned asset, even when retrying a partial upload.
  for (const a of initial.release?.assets ?? []) if (a.state !== 'starter') await verify(a)
  if (!initial.release) create(n.tag, `CivUp ${version}`, notes)
  for (const file of files) {
    const a = initial.release?.assets.find(asset => asset.name === file)
    if (a?.state === 'uploaded') continue
    if (a) remove(a)
    upload(n.tag, file)
  }
  if (publish) {
    const { release } = inspect()
    for (const file of files) {
      const asset = release?.assets.find(a => a.name === file)
      if (!asset) throw new Error(`Missing remote ${file}.`)
      await verify(asset)
    }
  } else {
    log('Verify the three published files by downloading and comparing SHA-256 before changing the channel.')
  }
  const { current } = inspect()
  const previous = await readChannel(current)
  if (previous.done) {
    log('The desktop channel already matches this build.')
    return
  }
  action(['release', 'edit', n.tag, '--repo', repo, '--latest'])
  if (!current) create(channel, 'CivUp updates', 'The app checks this for new versions.')
  if (previous.bytes && publish) await store.backup(previous.bytes)
  // Delete only the observed asset ID. A concurrent replacement must never be clobbered.
  if (previous.asset) remove(previous.asset)
  if (publish && inspect().current?.assets.length)
    throw new Error('The desktop channel changed. Run the preview again.')
  upload(channel, latest)
  if (publish && !(await readChannel(inspect().current)).done)
    throw new Error('The new desktop manifest could not be verified.')
  if (!publish) log('Preview only. Use --publish to upload.')
}
