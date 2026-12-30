import type { CivReplayTurnSnapshot } from '../civreplay/snapshot.ts'
import type { BenchmarkSample } from './index.ts'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { civggSamples } from '../../scripts/civgg.ts'
import { civHash } from '../civ-hash.ts'
import {
  benchmarkLookup,
  benchmarkMedians,
  buildBenchmarks,
  detectFindings,
  parsePace,
  paceAt,
  paceComparison,
  playerSeries,
  savePaceTurn,
} from './index.ts'

const path = join(import.meta.dir, '../../fixtures/pace')
const csv = await Bun.file(join(path, 'Player_Stats.csv')).text()
const seat = { slot: 0, civilization: 'CIVILIZATION_ALPHA' }
test('reads the shared fixture and excludes minor civilizations', async () => {
  expect(parsePace([csv], [seat])).toEqual(await Bun.file(join(path, 'expected.json')).json())
})
test('keeps only completed rows on the latest timeline', () => {
  const replay = `${csv.split('\n')[1]!.replace('15, 16', '23, 24')}\n`
  for (const texts of [[csv + replay], [csv, replay]]) {
    const rows = parsePace(texts, [seat])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.metrics.production).toBe(23)
  }
  expect(parsePace([csv.trimEnd()], [seat])).toHaveLength(1)
  expect(parsePace([csv + csv], [seat])).toHaveLength(2)
  expect(parsePace([`${csv}Game Turn, Player\n${csv.split('\n')[3]}\n`], [seat])).toHaveLength(2)
})
test('uses save population and city counts for duplicate civilizations and refuses ties', () => {
  const row = csv.split('\n')[1]!
  const text = [row, row.replace('2, 4', '2, 9'), ''].join('\n')
  const player = (slot: number, population: number) => ({ ...seat, slot, points: [{ turn: 9, cities: 2, population }] })
  expect(paceAt(parsePace([text], [player(1, 9), player(0, 4)]), 1, 9)?.metrics.population).toBe(9)
  expect(paceAt(parsePace([text], [player(0, 9), player(1, 9)]), 1, 9)).toBeNull()
  expect(parsePace([text], [seat])).toEqual([])
})

test('tracks completed buildings, techs, government and era changes from saves', () => {
  const turn = (n: number) =>
    ({
      turnFromName: n,
      events: [{ type: 'cityFounded', playerId: 0 }],
      observedPlayers: [seat],
      map: { tiles: [] },
      players: {
        players: [
          {
            id: 0,
            cityCount: n + 1,
            units: n === 2 ? [{ type: civHash('UNIT_BUILDER') }] : [],
            goodyHuts: [{ hash: civHash('GOODYHUT_SURVIVORS'), value: n - 1 }],
            cities: [{ builtItems: [{ hash: civHash('BUILDING_LIBRARY'), value: n === 1 ? 65535 : 2 }] }],
            districts: [{ type: civHash('DISTRICT_CAMPUS'), built: n - 1 }],
            unitsCount: [
              { hash: civHash('UNIT_BUILDER'), value: 0 },
              { hash: civHash('UNIT_SETTLER'), value: n - 1 },
            ],
            techs: { found: [{ hash: civHash('TECH_CURRENCY'), value: true }] },
            government: civHash('GOVERNMENT_MONARCHY'),
            era: { previousScore: n, hasGoldenAge: n === 2 },
          },
        ],
      },
    }) as unknown as CivReplayTurnSnapshot
  const first = savePaceTurn(turn(1), null, 1).get(0)!
  const second = savePaceTurn(turn(2), turn(1), 2).get(0)!
  expect(second.buildersBuilt).toBe(0)
  expect(second.hutRewards).toEqual([{ categoryHash: civHash('GOODYHUT_SURVIVORS'), count: 1 }])
  expect(playerSeries([first, second], [], []).timings).toEqual({
    secondCity: 1,
    thirdCity: 2,
    firstBuilder: 2,
    firstSettler: 2,
    firstHut: 2,
    currency: 1,
    tier2Government: 1,
    library: 2,
    firstDistrict: 2,
    campus: 2,
    eraChange1: 2,
    goldenAge1: 2,
  })
})
test('scores delays and deficits, skips partial windows and ignores missing references', () => {
  const saves = Array.from({ length: 10 }, (_, i) => ({
    turn: 41 + i,
    buildersBuilt: 14,
    builderChargesUsed: 3,
    mines: 20,
    milestones: i === 9 ? ['campus'] : [],
  }))
  const series = playerSeries(saves, [], [{ slot: 0, turn: 50, metrics: { population: 40, production: 100 } }])
  const lookup = (metric: string) =>
    metric === 'buildersBuilt'
      ? null
      : {
          reference: { productionPerCitizen: 5, mines: 15, campus: 40 }[metric] ?? 30,
          referenceKind: 'strong-p50' as const,
        }
  expect(detectFindings(series, lookup).map(f => [f.metric, f.severity])).toEqual([
    ['productionPerCitizen', 'bad'],
    ['campus', 'bad'],
    ['builderChargesUsed', 'neutral'],
    ['mines', 'good'],
  ])
  expect(
    detectFindings({ ...series, turns: series.turns.slice(1) }, lookup).some(f => f.metric === 'builderChargesUsed'),
  ).toBeFalse()
})
test('deduplicates uploads, isolates sources and falls back at the requested turn', () => {
  const samples: BenchmarkSample[] = Array.from({ length: 10 }, (_, i) => ({
    matchId: String(i),
    playerId: 'a',
    leader: 'LEADER_ALPHA',
    mode: 'ffa',
    rankBand: i ? 'elite' : 'squire',
    turn: 10,
    speed: 'online',
    metrics: { production: i },
  }))
  const lookup = benchmarkLookup(buildBenchmarks([...samples, samples[0]!]))
  const cohort = { ...samples[0]!, source: 'civup' as const }
  expect(lookup(cohort, 'production', 10)).toMatchObject({
    cohort: { rankBand: null, mode: 'ffa' },
    point: { p25: 2.25, p50: 4.5, p75: 6.75, n: 10 },
  })
  expect(lookup({ ...cohort, source: 'archive' }, 'production', 10)).toBeNull()
  expect(lookup({ ...cohort, leader: 'LEADER_BETA' }, 'production', 10)?.cohort.leader).toBe('*')
  expect(paceComparison(107.5, { n: 10, p50: 100, turn: 10, p25: 0, p75: 110 }).color).toBe('gray')
})

test('drops short zero yield gaps without removing other stats or sustained zeroes', () => {
  const text = [5, 0, 0, 6, 0, 0, 0, 7]
    .map((production, i) => `${[i + 1, seat.civilization, ...Array(16).fill(1), production, 3].join(',')}\n`)
    .join('')
  const rows = parsePace([text], [seat])
  expect(rows.map(r => r.metrics.production)).toEqual([5, undefined, undefined, 6, 0, 0, 0, 7])
  expect(rows.every(r => r.metrics.food === 3)).toBe(true)
})
test('compares from turn one but only flags findings from turn three', () => {
  const series = playerSeries(
    [],
    [],
    [1, 2, 3, 10].map(turn => ({ slot: 0, turn, metrics: turn < 10 ? { food: 3, production: 1 } : {} })),
  )
  const point = { turn: 1, p50: 2, n: 10, p25: 1, p75: 3 }
  expect(paceComparison(3, point)).toEqual({ color: 'green', difference: 1 })
  expect(paceComparison(1, { ...point, n: 9 }).color).toBeNull()
  expect(
    detectFindings(series, () => ({ reference: 2, referenceKind: 'cohort-p50' })).map(f => [f.id, f.severity]),
  ).toEqual([
    ['production', 'bad'],
    ['food', 'good'],
  ])
})
test('does not judge turns before the first city or recordings that end before turn ten', () => {
  const findings = (last: number, founded: number | null) =>
    detectFindings(
      playerSeries(
        [],
        [],
        Array.from({ length: last }, (_, i) => ({
          slot: 0,
          turn: i + 1,
          metrics: { production: 1, ...(founded != null && { cities: Number(i + 1 >= founded) }) },
        })),
      ),
      () => ({ reference: 3, referenceKind: 'cohort-p50' }),
    ).map(f => f.turn)
  expect(findings(9, 1)).toEqual([])
  expect(findings(10, 1)).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
  expect(findings(10, 6)).toEqual([6, 7, 8, 9, 10])
  expect(findings(12, 99)).toEqual([])
  expect(findings(10, null)).toHaveLength(8)
})
test('raw replays use optional per-game rank matches and keep every turn', () => {
  const players = Array.from({ length: 12 }, (_, i) => ({
    type: 'PLAYER',
    player_index: i,
    pseudo: `seat${i}`,
    leader_key: 'LEADER_ALPHA',
    team: i % 2,
    stats: { series: { production: Array.from({ length: 100 }, (_value, t) => t + 1), gold: [99], goldNet: [7] } },
  }))
  const game = { game: { id: 42, game_speed: 'online' }, players }
  const seats = players.map((p, i) => ({
    slot: i,
    civggName: p.pseudo,
    playerId: i < 10 ? `synthetic-${i}` : null,
    rankBand: i < 10 ? ('elite' as const) : null,
  }))
  const samples = civggSamples(game, { games: { 42: { seats } } })
  expect(samples[0]?.metrics.gold).toBe(7)
  expect(samples.filter(s => s.rankBand)).toHaveLength(1000)
  expect(civggSamples(game).every(s => s.rankBand === null)).toBeTrue()
  const lookup = benchmarkLookup(buildBenchmarks(samples, 'civgg'))
  const target = { leader: 'LEADER_ALPHA', mode: 'squad', speed: 'online', rankBand: 'elite', source: 'civgg' } as const
  const turns = [1, 30, 50, 70, 80, 100]
  expect(benchmarkMedians(lookup, target, 'production', turns).map(p => p?.p50)).toEqual(turns)
  expect(lookup(target, 'production', 1)?.point.n).toBe(10)
  expect(lookup({ ...target, rankBand: null }, 'production', 1)?.point.n).toBe(12)
})

test('sparse leader ranks use a three-turn mode adjustment with both sample counts', () => {
  const samples: BenchmarkSample[] = []
  for (let i = 0; i < 30; i++) {
    for (const turn of [1, 2, 3]) {
      samples.push({
        matchId: String(i),
        playerId: 'a',
        leader: i < 10 ? 'LEADER_ALPHA' : i < 20 ? 'LEADER_BETA' : 'LEADER_GAMMA',
        mode: 'squad',
        rankBand: i >= 20 ? 'elite' : null,
        speed: 'online',
        turn,
        metrics: { production: i >= 20 ? (turn === 2 ? 40 : 20) : 10, food: 0 },
      })
    }
  }
  const target = { leader: 'LEADER_ALPHA', mode: 'squad', rankBand: 'elite', speed: 'online', source: 'civgg' } as const
  const lookup = benchmarkLookup(buildBenchmarks(samples, 'civgg'))
  const adjusted = lookup(target, 'production', 2)
  expect(adjusted?.cohort.estimate).toBe('rank-adjusted')
  expect(adjusted?.point).toMatchObject({ n: 10, rankN: 10, modeN: 30 })
  expect(adjusted?.point.p50).toBeCloseTo((10 * 8) / 3)
  expect(lookup({ ...target, leader: '*' }, 'production', 2)?.point.p50).toBe(40)
  expect(lookup({ ...target, leader: 'LEADER_GAMMA' }, 'production', 2)?.cohort.estimate).toBeUndefined()
  expect(lookup(target, 'food', 2)?.cohort.rankBand).toBeNull()
  expect(lookup({ ...target, speed: 'quick' }, 'production', 2)).toBeNull()
})
