import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { gameDataDirectory, gameDataFiles } from '../../../config/game-data.ts'

// Usage: bun packages/game/scripts/build-leader-stats.ts <civgg-replays-dir> <civgg-leader-ids.json>
const [replaysDir, idsFile] = process.argv.slice(2)
if (!replaysDir || !idsFile) {
  console.error('Usage: bun packages/game/scripts/build-leader-stats.ts <civgg-replays-dir> <civgg-leader-ids.json>')
  process.exit(1)
}

const YIELDS = ['science', 'culture', 'production', 'faith', 'goldNet'] as const
const STATS = [...YIELDS, 'militaryStrength'] as const
const TURNS = [50, 80] as const

const ids: Record<string, string> = await Bun.file(idsFile).json()
const slugToId = new Map(Object.entries(ids).map(([id, slug]) => [slug, id]))

type Series = (number | null)[]
interface Replay {
  game: { id: number; has_ai?: number; game_speed?: string; series_turns: number[]; bbg_version?: string }
  players: { leader_key: string; type?: string; stats: { series: Record<string, Series> } }[]
}

const samples = new Map<string, Record<string, number[]>>()
const pool: Record<string, number[]> = {}
const versions = new Set<string>()
let games = 0
const unknown = new Set<string>()

for (const entry of await readdir(replaysDir, { withFileTypes: true })) {
  if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue
  const file = Bun.file(join(replaysDir, entry.name, 'game.json'))
  if (!(await file.exists())) continue
  const replay: Replay = await file.json()
  if (replay.game.has_ai) continue
  if (replay.game.game_speed && replay.game.game_speed !== 'GAMESPEED_ONLINE') continue
  games++
  if (replay.game.bbg_version) versions.add(replay.game.bbg_version)
  for (const player of replay.players) {
    const slug = player.leader_key.replace(/^LEADER_/, '').toLowerCase()
    const id = slugToId.get(slug)
    if (!id) {
      unknown.add(slug)
      continue
    }
    const bucket = samples.get(id) ?? {}
    samples.set(id, bucket)
    for (const turn of TURNS) {
      const index = replay.game.series_turns.indexOf(turn)
      if (index < 0) continue
      for (const stat of STATS) {
        const value = player.stats.series[stat]?.[index]
        if (value == null || !Number.isFinite(value)) continue
        const key = `${stat}${turn}`
        ;(bucket[key] ??= []).push(value)
        ;(pool[key] ??= []).push(value)
      }
    }
  }
}

function median(values: number[] | undefined): number | null {
  if (!values?.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  const value = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return Math.round(value * 10) / 10
}

function row(bucket: Record<string, number[]>) {
  const out: Record<string, number | null> = {}
  for (const turn of TURNS) {
    out[`n${turn}`] = Math.max(0, ...YIELDS.map(stat => bucket[`${stat}${turn}`]?.length ?? 0))
    for (const stat of STATS) out[`${stat}${turn}`] = median(bucket[`${stat}${turn}`])
  }
  return out
}

const leaders = Object.fromEntries([...samples.keys()].sort().map(id => [id, row(samples.get(id)!)]))
const source = `CivGG replays, ${games} online-speed games without AI, BBG ${[...versions].sort().join(', ')}`
const content = JSON.stringify({ source, games, pool: row(pool), leaders })
await Bun.write(join(gameDataDirectory, gameDataFiles.leaders), `${content}\n`)
console.warn(`${games} games, ${samples.size} leaders${unknown.size ? `, unmatched: ${[...unknown].join(', ')}` : ''}`)
