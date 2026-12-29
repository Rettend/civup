import type { BenchmarkSample, PaceMetric, RankBand } from '../src/pace/index.ts'
import { join } from 'node:path'
import { buildBenchmarks, inferPaceMode } from '../src/pace/index.ts'

const fields = {
  food: 'food',
  science: 'science',
  culture: 'culture',
  gold: 'goldNet',
  faith: 'faith',
  cities: 'cities',
  population: 'population',
  production: 'production',
  tilesImproved: 'improvedTiles',
} satisfies Partial<Record<PaceMetric, string>>
interface Game {
  game: { id: number; game_speed: string }
  players: {
    type: string
    player_index: number
    pseudo: string
    leader_key: string
    team: number
    stats?: { series?: Record<string, number[]> }
  }[]
}
interface RankMap {
  games?: Record<
    string,
    { seats: { slot: number; civggName: string; playerId: string | null; rankBand: RankBand | null }[] }
  >
}
export function civggSamples({ game, players }: Game, ranks: RankMap = {}) {
  const seats = players.filter(p => p.type === 'PLAYER')
  const mode = inferPaceMode(seats.map(p => p.team))
  const samples: BenchmarkSample[] = []
  for (const seat of seats) {
    const match = ranks.games?.[game.id]?.seats.find(s => s.slot === seat.player_index && s.civggName === seat.pseudo)
    const rankBand =
      match?.playerId && match.rankBand && ['squire', 'gladiator', 'legion', 'elite'].includes(match.rankBand)
        ? match.rankBand
        : null
    const series = seat.stats?.series
    if (!seat.leader_key || !series) continue
    for (let i = 0; i < Math.max(...Object.values(fields).map(k => series[k]?.length ?? 0)); i++) {
      const metrics = Object.fromEntries(
        Object.entries(fields)
          .map(([id, k]) => [id, series[k]?.[i]])
          .filter(([, v]) => Number.isFinite(v)),
      )
      if (Object.keys(metrics).length) {
        samples.push({
          matchId: String(game.id),
          playerId: String(seat.player_index),
          speed: game.game_speed,
          leader: seat.leader_key,
          mode,
          rankBand,
          turn: i + 1,
          metrics,
        })
      }
    }
  }
  return samples
}

if (import.meta.main) {
  const dir = process.argv[2]
  if (!dir) throw new Error('Provide the folder of raw replay exports and optionally a rank map file.')
  const ranks: RankMap = process.argv[3] ? await Bun.file(process.argv[3]).json() : {}
  const samples: BenchmarkSample[] = []
  let games = 0
  for await (const file of new Bun.Glob('*/game.json').scan(dir)) {
    samples.push(...civggSamples(await Bun.file(join(dir, file)).json(), ranks))
    games++
  }
  const benchmarks = buildBenchmarks(samples, 'civgg')
  await Bun.write('.local/benchmarks/civgg.json', JSON.stringify(benchmarks))
  process.stdout.write(
    JSON.stringify({
      games,
      samples: samples.length,
      ranked: samples.filter(s => s.rankBand).length,
      benchmarks: benchmarks.length,
    }),
  )
}
