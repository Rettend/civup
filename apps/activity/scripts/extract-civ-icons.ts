/* eslint-disable no-console */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { readBlpTexture } from './civ-blp.ts'

const DEFAULT_CIV6_DIR = "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Sid Meier's Civilization VI"
const DEFAULT_CIV6_SDK_DIR = "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Sid Meier's Civilization VI SDK Assets"
const DEFAULT_WORKSHOP_DIR = 'C:\\Program Files (x86)\\Steam\\steamapps\\workshop\\content\\289070'
/** BBG Expanded adds resources and Better Balanced Map adds natural wonders. */
const MOD_IDS = ['3533091092', '3179425402']
const PUBLIC_DIR = resolve(import.meta.dir, '../public/assets')
const OUTPUT_DIR = resolve(PUBLIC_DIR, 'civ')
const MANIFEST_PATH = resolve(import.meta.dir, '../src/client/components/icons/civ-icon-manifest.ts')
const CUT_SCRIPT = resolve(import.meta.dir, 'civ-icon-cut.py')
const TOOL_TIMEOUT_MS = 10 * 60_000
const SKIPPED_SOURCES = /scenario|civroyale|reddeath|scoutcat/i

const PORTRAIT_SIZE = 128
const GLYPH_SIZE = 64

interface Category {
  dir: string
  match: RegExp
  exclude?: RegExp
  size: number
  standaloneTexture?: boolean
  /** Also reads atlases that only exist packed in the game or a mod. */
  packed?: boolean
}

const NOT_VARIANT = /_(FOW|WHITE|BLACK)$/

const CATEGORIES: Category[] = [
  {
    dir: 'units',
    match: /^ICON_UNIT_(LINE_INFANTRY|MAN_AT_ARMS|TREBUCHET)_PORTRAIT$/,
    size: PORTRAIT_SIZE,
    packed: true,
  },
  {
    dir: 'units',
    match: /^ICON_UNIT_[A-Z0-9_]+_PORTRAIT$/,
    exclude: /_(FOW|WHITE|BLACK)$|CIVILIZATION/,
    size: PORTRAIT_SIZE,
  },
  {
    dir: 'units',
    match: /^ICON_UNIT_[A-Z0-9_]+$/,
    exclude: /_(FOW|WHITE|BLACK|F|PORTRAIT)$|_PORTRAIT_|_ERA_|CIVILIZATION/,
    size: GLYPH_SIZE,
  },
  { dir: 'improvements', match: /^ICON_IMPROVEMENT_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  {
    dir: 'governments',
    match: /^ICON_GOVERNMENT_/,
    exclude: NOT_VARIANT,
    size: PORTRAIT_SIZE,
    standaloneTexture: true,
  },
  { dir: 'beliefs', match: /^ICON_BELIEF_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  { dir: 'techs', match: /^ICON_TECH_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  { dir: 'civics', match: /^ICON_CIVIC_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  { dir: 'religions', match: /^ICON_RELIGION_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  { dir: 'projects', match: /^ICON_PROJECT_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  { dir: 'buildings', match: /^ICON_BUILDING_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  { dir: 'districts', match: /^ICON_DISTRICT_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  {
    dir: 'great-people',
    match: /^ICON_(GREAT_PERSON|GENERIC_GREAT_PERSON_INDIVIDUAL)/,
    exclude: NOT_VARIANT,
    size: PORTRAIT_SIZE,
  },
  { dir: 'governors', match: /^ICON_GOVERNOR_/, exclude: NOT_VARIANT, size: PORTRAIT_SIZE },
  { dir: 'yields', match: /^ICON_YIELD_/, size: GLYPH_SIZE },
  {
    dir: 'resources',
    match: /^ICON_RESOURCE_/,
    exclude: /_(FOW|WHITE|BLACK)$|_LEY_LINE$|_TM_/,
    size: GLYPH_SIZE,
    packed: true,
  },
  {
    dir: 'features',
    match: /^ICON_FEATURE_/,
    exclude: /_(FOW|WHITE|BLACK)$|_BURN(ING|T)_|_COMET_LAKE$/,
    size: GLYPH_SIZE,
    packed: true,
  },
  { dir: 'policies', match: /^ICON_POLICY_(ECONOMIC|MILITARY|DIPLOMATIC|WILDCARD)$/, size: GLYPH_SIZE },
]

interface AtlasSize {
  filename: string
  perColumn: number
  perRow: number
  size: number
  source: string
}

interface Definition {
  atlas: string
  index: number
  source: string
}

interface CutCandidate {
  index: number
  perRow: number
  size?: number
  src: string
  whole?: boolean
}

interface CutJob {
  candidates: CutCandidate[]
  name: string
  out: string
  size: number
}

interface CutResult {
  error?: string
  name: string
  ok: boolean
  size?: number
}

interface Options {
  civ6Dir: string
  dryRun: boolean
  only: string[]
  sdkDir: string
  verbose: boolean
  workshopDir: string
}

function parseOptions(): Options {
  const options: Options = {
    civ6Dir: process.env.CIV6_DIR || DEFAULT_CIV6_DIR,
    dryRun: false,
    only: [],
    sdkDir: process.env.CIV6_SDK_DIR || DEFAULT_CIV6_SDK_DIR,
    verbose: false,
    workshopDir: process.env.CIV6_WORKSHOP_DIR || DEFAULT_WORKSHOP_DIR,
  }
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--verbose') options.verbose = true
    else if (arg === '--civ6-dir') options.civ6Dir = args[++i] ?? options.civ6Dir
    else if (arg === '--sdk-dir') options.sdkDir = args[++i] ?? options.sdkDir
    else if (arg === '--workshop-dir') options.workshopDir = args[++i] ?? options.workshopDir
    else if (arg === '--only') options.only = (args[++i] ?? '').split(',').filter(Boolean)
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

async function listFiles(root: string, test: (path: string) => boolean): Promise<string[]> {
  const entries = await readdir(root, { recursive: true })
  return entries.filter(test).map(entry => join(root, entry))
}

function attributesOf(row: string): Record<string, string> {
  return Object.fromEntries([...row.matchAll(/(\w+)="([^"]*)"/g)].map(match => [match[1]!, match[2]!]))
}

function sectionRows(xml: string, section: string): Array<Record<string, string>> {
  const rows: Array<Record<string, string>> = []
  for (const block of xml.matchAll(new RegExp(`<${section}>([\\s\\S]*?)</${section}>`, 'g')))
    for (const row of block[1]!.matchAll(/<Row\s+([^>]*?)\/?>/g)) rows.push(attributesOf(row[1]!))

  return rows
}

async function readIconXml(civ6Dir: string) {
  const files = await listFiles(
    civ6Dir,
    path => /icons/i.test(path) && path.endsWith('.xml') && !SKIPPED_SOURCES.test(path),
  )
  const atlases = new Map<string, AtlasSize[]>()
  const definitions = new Map<string, Definition[]>()
  const wonders = new Set<string>()

  for (const file of files.sort()) {
    const xml = await readFile(file, 'utf8')
    if (!xml.includes('<IconDefinitions') && !xml.includes('<IconTextureAtlases')) continue
    const source = relative(civ6Dir, file).replaceAll('\\', '/')

    for (const row of sectionRows(xml, 'IconTextureAtlases')) {
      if (!row.Name || !row.Filename) continue
      const sizes = atlases.get(row.Name) ?? []
      sizes.push({
        filename: row.Filename,
        perColumn: Number(row.IconsPerColumn),
        perRow: Number(row.IconsPerRow),
        size: Number(row.IconSize),
        source,
      })
      atlases.set(row.Name, sizes)
    }

    const isWonderFile = /wonders/i.test(basename(file))
    for (const row of sectionRows(xml, 'IconDefinitions')) {
      if (!row.Name || !row.Atlas) continue
      const list = definitions.get(row.Name) ?? []
      list.push({ atlas: row.Atlas, index: Number(row.Index ?? 0), source })
      definitions.set(row.Name, list)
      if (isWonderFile) wonders.add(row.Name)
    }
  }
  return { atlases, definitions, wonders }
}

async function readModIcons(modDirs: string[], { atlases, definitions }: Awaited<ReturnType<typeof readIconXml>>) {
  for (const dir of modDirs) {
    for (const file of await listFiles(dir, path => /icon.*\.sql$/i.test(path))) {
      const sql = await readFile(file, 'utf8')
      for (const [, name, size, perRow, perColumn, filename] of sql.matchAll(
        /\(\s*'(\w+)',\s*(\d+),\s*(\d+),\s*(\d+),\s*'([^']+)'\s*\)/g,
      ))
        atlases.set(name!, [
          ...(atlases.get(name!) ?? []),
          {
            filename: filename!,
            perColumn: Number(perColumn),
            perRow: Number(perRow),
            size: Number(size),
            source: file,
          },
        ])
      for (const [, name, atlas, index] of sql.matchAll(
        /\(\s*'(ICON_(?:RESOURCE|FEATURE)_\w+)',\s*'(\w+)',\s*(\d+)\s*\)/g,
      ))
        definitions.set(name!, [
          ...(definitions.get(name!) ?? []),
          { atlas: atlas!, index: Number(index), source: file },
        ])
    }
  }
}

/** Unpacks the atlases of icons that have no loose texture, and adds them to the index. */
async function unpackTextures(
  names: string[],
  parsed: Awaited<ReturnType<typeof readIconXml>>,
  textures: Map<string, string[]>,
  roots: string[],
  tempDir: string,
) {
  const wanted = new Map<string, string>()
  for (const name of names) {
    if (!CATEGORIES.some(category => category.packed && category.match.test(name))) continue
    for (const { atlas } of parsed.definitions.get(name)!)
      for (const { filename, size } of parsed.atlases.get(atlas) ?? []) {
        const key = filename.replace(/\.dds$/i, '')
        // Some atlases leave the size out of the listed file name.
        wanted.set(key, /\d$/.test(key) ? key : `${key}${size}`)
      }
  }
  if (!wanted.size) return
  for (const root of roots) {
    for (const path of await listFiles(root, path => /[\\/]Windows[\\/]BLPs[\\/]UI[\\/]Icons\.blp$/i.test(path))) {
      const file = await Bun.file(path).bytes()
      for (const [key, name] of wanted) {
        const dds = textures.has(key.toLowerCase()) ? null : readBlpTexture(file, name)
        if (!dds) continue
        const out = join(tempDir, `${name}.dds`)
        await writeFile(out, dds)
        textures.set(key.toLowerCase(), [out])
      }
    }
  }
}

async function indexTextures(roots: string[]): Promise<Map<string, string[]>> {
  const files: string[] = []
  for (const root of roots) files.push(...(await listFiles(root, path => path.toLowerCase().endsWith('.dds'))))
  const index = new Map<string, string[]>()
  for (const file of files) {
    const key = basename(file)
      .replace(/\.dds$/i, '')
      .toLowerCase()
    index.set(key, [...(index.get(key) ?? []), file])
  }
  return index
}

function findTexture(textures: Map<string, string[]>, filename: string, source: string): string | null {
  const candidates = textures.get(filename.replace(/\.dds$/i, '').toLowerCase())
  if (!candidates?.length) return null
  const dlc = source.match(/^DLC\/([^/]+)/)?.[1]?.toLowerCase()
  const normalized = candidates.map(path => path.replaceAll('\\', '/'))
  const sameDlc = dlc ? normalized.find(path => path.toLowerCase().includes(`/dlc/${dlc}/`)) : undefined
  return sameDlc ?? normalized.find(path => path.includes('/Civ6/pantry/')) ?? normalized[0]!
}

function sourceCandidates(
  definitions: Definition[],
  atlases: Map<string, AtlasSize[]>,
  textures: Map<string, string[]>,
): CutCandidate[] {
  const found: Array<CutCandidate & { size: number }> = []
  for (const definition of definitions) {
    for (const atlas of atlases.get(definition.atlas) ?? []) {
      if (atlas.perRow * atlas.perColumn <= 1 && definition.index > 0) continue
      const src = findTexture(textures, atlas.filename, atlas.source)
      if (src) found.push({ index: definition.index, perRow: atlas.perRow, size: atlas.size, src })
    }
  }
  return found.sort((a, b) => b.size - a.size)
}

function planJobs(
  parsed: Awaited<ReturnType<typeof readIconXml>>,
  textures: Map<string, string[]>,
  options: Options,
  shipped: ReadonlySet<string>,
) {
  const jobs: CutJob[] = []
  const skipped: string[] = []
  const taken = new Set<string>()
  const categories = options.only.length
    ? CATEGORIES.filter(category => options.only.includes(category.dir))
    : CATEGORIES

  for (const name of [...parsed.definitions.keys()].sort()) {
    if (parsed.wonders.has(name)) continue
    const category = categories.find(candidate => candidate.match.test(name) && !candidate.exclude?.test(name))
    if (!category || taken.has(name) || shipped.has(name)) continue

    if (category.standaloneTexture) {
      const texture = findTexture(textures, name.replace(/^ICON_/, ''), '')
      if (texture) {
        taken.add(name)
        jobs.push({
          candidates: [{ index: 0, perRow: 1, src: texture, whole: true }],
          name,
          out: join(OUTPUT_DIR, category.dir, `${name}.webp`),
          size: category.size,
        })
        continue
      }
    }

    const candidates = sourceCandidates(parsed.definitions.get(name)!, parsed.atlases, textures)
    if (!candidates.length) {
      skipped.push(name)
      continue
    }
    taken.add(name)
    jobs.push({ candidates, name, out: join(OUTPUT_DIR, category.dir, `${name}.webp`), size: category.size })
  }

  return { jobs, skipped }
}

async function runCut(jobs: CutJob[], tempDir: string): Promise<CutResult[]> {
  const jobsPath = join(tempDir, 'jobs.json')
  await Bun.write(jobsPath, JSON.stringify(jobs))
  const child = Bun.spawn(['uv', 'run', '--no-project', '--with', 'pillow', 'python', '-I', CUT_SCRIPT, jobsPath], {
    stderr: 'pipe',
    stdout: 'pipe',
    timeout: TOOL_TIMEOUT_MS,
  })
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited])
  if (exitCode !== 0) throw new Error(`Icon cutter failed: ${stderr.trim() || String(child.signalCode)}`)
  return JSON.parse(stdout) as CutResult[]
}

async function existingIcons(): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  for (const file of await readdir(join(PUBLIC_DIR, 'bbg/icons')))
    if (/^ICON_.*\.webp$/.test(file)) files[file.replace(/\.webp$/, '')] = `/assets/bbg/icons/${file}`

  return files
}

async function existingByFolder(folder: string, prefix: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  for (const file of await readdir(join(PUBLIC_DIR, folder))) {
    if (!file.endsWith('.webp')) continue
    const id =
      prefix +
      file
        .replace(/\.webp$/, '')
        .toUpperCase()
        .replaceAll('-', '_')
    files[id] = `/assets/${folder}/${file}`
  }
  return files
}

async function writeManifest(extracted: Record<string, string>): Promise<number> {
  const shipped = {
    ...(await existingByFolder('districts', 'ICON_DISTRICT_')),
    ...(await existingByFolder('governors', 'ICON_GOVERNOR_')),
    ...(await existingIcons()),
  }
  const entries = { ...shipped, ...extracted }
  const lines = Object.keys(entries)
    .sort()
    .map(id => `  ${id}: '${entries[id]}',`)
  const content =
    `// Generated by apps/activity/scripts/extract-civ-icons.ts. Do not edit by hand.\n` +
    `export const CIV_ICON_FILES = {\n${lines.join('\n')}\n} as const satisfies Record<string, string>\n\n` +
    `export type CivIconId = keyof typeof CIV_ICON_FILES\n`
  await mkdir(resolve(MANIFEST_PATH, '..'), { recursive: true })
  await writeFile(MANIFEST_PATH, content)
  return lines.length
}

async function main() {
  const options = parseOptions()
  await stat(options.civ6Dir).catch(() => {
    throw new Error(`Civ VI folder not found: ${options.civ6Dir} (set CIV6_DIR)`)
  })
  await stat(options.sdkDir).catch(() => {
    throw new Error(`Civ VI SDK Assets folder not found: ${options.sdkDir} (set CIV6_SDK_DIR)`)
  })

  const parsed = await readIconXml(options.civ6Dir)
  const modDirs = MOD_IDS.map(id => join(options.workshopDir, id))
  for (const dir of modDirs)
    await stat(dir).catch(() => {
      throw new Error(`Civ VI mod folder not found: ${dir} (set CIV6_WORKSHOP_DIR)`)
    })
  await readModIcons(modDirs, parsed)
  const textures = await indexTextures([options.sdkDir, ...modDirs])
  // The app already ships curated district and governor art; some DLC district atlases also cut badly.
  const shipped = new Set(
    Object.keys({
      ...(await existingByFolder('districts', 'ICON_DISTRICT_')),
      ...(await existingByFolder('governors', 'ICON_GOVERNOR_')),
    }),
  )
  const tempDir = await mkdtemp(join(tmpdir(), 'civ-icons-'))
  try {
    const { skipped } = planJobs(parsed, textures, options, shipped)
    await unpackTextures(
      skipped,
      parsed,
      textures,
      [join(options.civ6Dir, 'Base'), join(options.civ6Dir, 'DLC'), ...modDirs],
      tempDir,
    )
    await extract(planJobs(parsed, textures, options, shipped), parsed, options, tempDir)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

async function extract(
  { jobs, skipped }: ReturnType<typeof planJobs>,
  parsed: Awaited<ReturnType<typeof readIconXml>>,
  options: Options,
  tempDir: string,
) {
  console.log(
    `Planned ${jobs.length} icons from ${parsed.definitions.size} definitions (${skipped.length} without a texture)`,
  )
  if (options.verbose)
    console.log(`Atlases: ${[...new Set(jobs.map(job => basename(job.candidates[0]!.src)))].join(', ')}`)
  if (options.verbose && skipped.length) console.log(`No texture: ${skipped.join(', ')}`)
  if (options.dryRun) return

  if (!options.only.length) await rm(OUTPUT_DIR, { recursive: true, force: true })
  for (const dir of new Set(jobs.map(job => resolve(job.out, '..')))) await mkdir(dir, { recursive: true })

  const results = await runCut(jobs, tempDir)
  const failed = results.filter(result => !result.ok)
  for (const result of failed) console.log(`Failed ${result.name}: ${result.error}`)
  console.log(`Wrote ${results.length - failed.length} icons to ${OUTPUT_DIR}`)

  const extracted: Record<string, string> = {}
  for (const category of new Set(CATEGORIES.map(c => c.dir))) {
    const files = await readdir(join(OUTPUT_DIR, category)).catch(() => [])
    for (const file of files) extracted[file.replace(/\.webp$/, '')] = `/assets/civ/${category}/${file}`
  }
  console.log(`Manifest: ${await writeManifest(extracted)} entries`)
}

await main()
