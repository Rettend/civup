import type { Benchmark, BenchmarkSample } from '@civup/analyzer/pace/benchmarks'
import { ALL_LEADERS, buildBenchmarks } from '@civup/analyzer/pace/benchmarks'
import { acceptedPaceMatch } from './pace-samples.ts'

const prefix = 'pace:v1:'
type Stored = Omit<BenchmarkSample, 'metrics'> & { metrics: string; cursor: number }

export async function rebuildBenchmarks(db: D1Database, kv: KVNamespace, apply = false) {
  const published = new Map<string, Benchmark>()
  let samples: BenchmarkSample[] = []
  let total = 0
  let turn = -1
  let cursor = 0
  let start = 0
  // Keep one adjacent turn on either side for the analyzer's smoothed rank estimates.
  function flush(end: number) {
    for (const b of buildBenchmarks(samples)) {
      const points = b.points.filter(p => p.turn >= start && p.turn < end && p.n >= 10)
      if (!points.length) continue
      const key = JSON.stringify([b.cohort, b.metric])
      const previous = published.get(key)
      if (previous) previous.points.push(...points)
      else published.set(key, { ...b, points })
    }
    start = end
    samples = samples.filter(s => s.turn >= start - 1)
  }
  for (;;) {
    const page = await db
      .prepare(`SELECT p.rowid cursor,p.match_id matchId,p.player_id playerId,p.leader,p.rank_band rankBand,
      s.mode,s.speed,p.turn,p.metrics FROM pace_samples p JOIN pace_sets s ON s.match_id=p.match_id
      WHERE (p.turn,p.rowid)>(?,?) AND EXISTS (SELECT 1 ${acceptedPaceMatch} AND t.id=s.attempt_id AND m.id=p.match_id)
      ORDER BY p.turn,p.rowid LIMIT 2000`)
      .bind(turn, cursor)
      .all<Stored>()
    for (const row of page.results) {
      if (row.turn !== turn && samples.length >= 20000 && turn > start) flush(turn)
      samples.push({ ...row, metrics: JSON.parse(row.metrics) })
      cursor = row.cursor
      turn = row.turn
      total++
    }
    if (page.results.length < 2000) break
  }
  flush(Infinity)
  const groups = Map.groupBy(published.values(), b => b.cohort.leader)
  if (apply) {
    const prior = (await kv.get<string[]>(`${prefix}leaders`, 'json')) ?? []
    for (const [leader, data] of groups) await kv.put(`${prefix}${leader}`, JSON.stringify(data))
    for (const leader of prior) if (!groups.has(leader)) await kv.delete(`${prefix}${leader}`)
    await kv.put(`${prefix}leaders`, JSON.stringify([...groups.keys()]))
  }
  return { samples: total, series: published.size }
}

export async function readBenchmarks(kv: KVNamespace, leader: string, query: Record<string, string>) {
  const parts = await Promise.all([leader, ALL_LEADERS].map(key => kv.get<Benchmark[]>(`${prefix}${key}`, 'json')))
  return parts
    .flatMap(part => part ?? [])
    .filter(
      ({ cohort: c }) =>
        (!query.speed || c.speed === query.speed) &&
        (!c.mode || c.mode === query.mode) &&
        (!c.rankBand || (c.leader !== ALL_LEADERS && c.rankBand === query.rankBand)),
    )
}
