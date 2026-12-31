import type { CivReplayMapSnapshot, CivReplayMapTileSnapshot as Tile } from './civreplay/map.ts'
import type { CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { PlayerSpawn, SpawnWater } from './postgame-types.ts'
import type { SpawnWeights } from './spawn-weights.ts'
import type { TileYields } from './start-types.ts'
import { civHash } from './civ-hash.ts'
import { landScore } from './spawn-weights.ts'
import { around, distance, features, ice, lake, oasis, settler, terrains, validOpeningMap } from './start-facts.ts'
import { resources, wonders } from './start-types.ts'

const coast = civHash('TERRAIN_COAST')
const volcano = civHash('FEATURE_VOLCANO')
const fissure = civHash('FEATURE_GEOTHERMAL_FISSURE')
const torres = civHash('FEATURE_TORRES_DEL_PAINE')
const dover = civHash('FEATURE_CLIFFS_DOVER')
const harvest = new Set(['FOREST', 'JUNGLE', 'MARSH'].map(name => civHash(`FEATURE_${name}`)))
const workable = (t: Tile) =>
  !terrains.get(t.terrain)!.mountain &&
  t.feature !== ice &&
  t.feature !== volcano &&
  wonders.get(t.feature)?.yields !== null
const luxury = (t: Tile) => resources.get(t.resource)?.kind === 'luxury'

function waterAt(map: CivReplayMapSnapshot, tile: Tile): SpawnWater {
  if (tile.riverEdges) return 'fresh'
  let sea = false
  for (const t of around(map, tile, 1)) {
    if (t === tile) continue
    if (t.feature === oasis || wonders.get(t.feature)?.fresh) return 'fresh'
    if (terrains.get(t.terrain)!.water) {
      if (lake(map, t)) return 'fresh'
      sea = true
    }
  }
  return sea ? 'coast' : 'dry'
}

function add(a: TileYields, b: TileYields) {
  for (let k = 0; k < a.length; k++) a[k]! += b[k]!
}

function tileValues(map: CivReplayMapSnapshot, tile: Tile, w: SpawnWeights, center?: 'capital' | 'city') {
  const t = terrains.get(tile.terrain)!
  const wonder = wonders.get(tile.feature)
  const base: TileYields = [t.food, t.production, 0, 0, Number(tile.terrain === coast), 0]
  const y: TileYields = [...(wonder?.yields ?? base)]
  if (!wonder && !(center && harvest.has(tile.feature))) {
    const [food, production] = features.get(tile.feature)!
    y[0] += food
    y[1] += production
    if (tile.feature === oasis) y[4]++
    if (tile.feature === fissure) y[2]++
  }
  let doubled = false
  for (const next of around(map, tile, 1)) {
    if (next === tile) continue
    const adj = wonders.get(next.feature)?.adjacent
    if (adj) add(y, adj)
    if (!wonder && !doubled && next.feature === torres) {
      add(y, base)
      doubled = true
    }
  }
  const r = resources.get(tile.resource)
  if (r && r.kind !== 'strategic') add(y, r.yields)
  const value = (late: boolean) => {
    const f = center ? Math.max(2, y[0]) : y[0]
    const p = center ? Math.max(center === 'capital' ? 2 : 1, y[1]) : y[1]
    return f + (late && !center ? w.production : 1) * p + y[2] + y[3] + y[4] / w.gold + y[5] / w.faith
  }
  const first = value(false)
  if (r?.type === 'RESOURCE_HORSES') add(y, r.yields)
  const growing = value(false)
  if (r?.type === 'RESOURCE_IRON') add(y, r.yields)
  return [first, growing, value(true)] as const
}

interface Site {
  tile: Tile
  water: SpawnWater
  hills: number
  luxuries: number[]
  value: number
}

function land(map: CivReplayMapSnapshot, w?: SpawnWeights | null) {
  const values = new Map<number, ReturnType<typeof tileValues>>()
  const sites = new Map<number, Site>()
  const access = [0, 1, w?.secondRing, w?.thirdRing]
  function city(tile: Tile, capital = false): Site {
    const stages: number[][] = [[], [], []]
    const luxuries: number[] = []
    const accessible = new Set<number>()
    let hills = 0,
      chops = 0,
      strategic = 0
    for (const t of around(map, tile, 3)) {
      const ring = distance(map, tile, t)
      const open = workable(t)
      if (ring <= 2 && luxury(t)) {
        luxuries.push(t.resource)
        if (open) accessible.add(t.resource)
      }
      if (!open) continue
      if (ring <= 2) {
        const type = resources.get(t.resource)?.type
        if (type === 'RESOURCE_HORSES' || type === 'RESOURCE_IRON') strategic++
        if (!ring) continue
        if (terrains.get(t.terrain)!.hills) hills++
        if (harvest.has(t.feature) || type === 'RESOURCE_STONE') chops++
      }
      if (!w) continue
      let yields = values.get(t.index)
      if (!yields) {
        yields = tileValues(map, t, w)
        values.set(t.index, yields)
      }
      for (let stage = ring - 1; stage < 3; stage++) stages[stage]!.push(yields[stage]! * access[ring]!)
    }
    const site = { tile, water: waterAt(map, tile), hills, luxuries, value: 0 }
    if (!w) return site
    const [a, b, c] = tileValues(map, tile, w, capital ? 'capital' : 'city')
    const housing = site.water === 'fresh' ? 5 : site.water === 'coast' ? 3 : 2
    for (const stage of stages) stage.sort((x, y) => y - x)
    const best = (k: number) => stages[k === 1 ? 0 : k <= 3 ? 1 : 2]!.slice(0, k).reduce((s, v) => s + v, 0)
    site.value =
      (a + 2 * b + 3 * c) / 6 +
      best(1) / 6 +
      (best(2) + best(3)) / 6 +
      (best(4) + best(5) + best(6)) / 6 +
      w.housing * (housing - 2) +
      w.hill * hills +
      w.chop * chops +
      w.strategic * strategic +
      w.luxury * (accessible.size + Number(luxury(tile)))
    return site
  }

  function options(origin: Tile) {
    const reachable = new Map([[origin, 0]])
    const candidates: Site[] = []
    for (const [t, steps] of reachable) {
      if (steps < 9) {
        for (const next of around(map, t, 1)) {
          if (!reachable.has(next) && !terrains.get(next.terrain)!.water && workable(next))
            reachable.set(next, steps + 1)
        }
      }
      const d = distance(map, origin, t)
      if (d < 4 || d > 7 || t.feature === oasis || (wonders.has(t.feature) && t.feature !== dover)) continue
      let site = sites.get(t.index)
      if (!site) {
        site = city(t)
        sites.set(t.index, site)
      }
      candidates.push(site)
    }
    return candidates.sort((a, b) => b.value - a.value || a.tile.index - b.tile.index)
  }

  function expansion(origin: Tile) {
    const candidates = w ? options(origin) : []
    let best: Site[] = []
    let total = 0
    const path: Site[] = []
    function visit(from: number, sum: number) {
      if (sum > total) {
        total = sum
        best = path.slice()
      }
      if (path.length === 3) return
      for (let i = from; i < candidates.length; i++) {
        const site = candidates[i]!
        // Even filling all remaining slots at this value cannot improve the layout.
        if (sum + (3 - path.length) * site.value <= total) break
        if (path.some(s => distance(map, s.tile, site.tile) < 4)) continue
        path.push(site)
        visit(i + 1, sum + site.value)
        path.pop()
      }
    }
    visit(0, 0)
    const spots = best.map(({ tile, water, luxuries }) => ({ plot: tile.index, water, luxuries }))
    return { total, spots }
  }
  return { city, expansion }
}

export function playerSpawns(first: CivReplayTurnSnapshot, weights?: SpawnWeights | null): PlayerSpawn[] | undefined {
  const { map, observedPlayers: roster, players } = first
  if (first.gameTurn !== 1 || !roster?.length || !validOpeningMap(map)) return
  if (
    players.parsedPlayerCount !== players.internalPlayerCount ||
    new Set(players.players.map(p => p.id)).size !== players.parsedPlayerCount ||
    new Set(roster.map(p => p.slot)).size !== roster.length
  )
    return
  if (
    map.tiles.some(
      t =>
        !terrains.has(t.terrain) ||
        (t.resource !== 0xffffffff && !resources.has(t.resource)) ||
        (!features.has(t.feature) && !wonders.has(t.feature) && t.feature !== ice && t.feature !== volcano) ||
        t.riverEdges == null ||
        !Number.isInteger(t.riverEdges) ||
        t.riverEdges < 0 ||
        t.riverEdges >= 64,
    )
  )
    return

  const origins: { slot: number; team: number | null; tile: Tile }[] = []
  for (const { slot, team } of roster) {
    const player = players.players.find(p => p.id === slot)
    if (!player) return
    const settlers = player.units.filter(unit => unit.type === settler)
    if (settlers.length + player.cities.length !== 1) return
    const { x, y } = settlers[0] ?? player.cities[0]!
    const tile = map.tiles[y * map.width + x]
    if (!tile || tile.x !== x || tile.y !== y || !workable(tile)) return
    origins.push({ slot, team, tile })
  }
  if (new Set(origins.map(o => o.tile)).size !== origins.length) return
  const known = roster.every(p => p.team != null && Number.isInteger(p.team) && p.team >= 0)
  const board = land(map, weights)
  return origins.map(({ slot, team, tile }) => {
    const enemies = known ? origins.filter(o => o.team !== team).map(o => distance(map, tile, o.tile)) : []
    const enemyTiles = enemies.length ? Math.min(...enemies) : null
    const { water, hills, luxuries, value } = board.city(tile, true)
    const { total, spots } = board.expansion(tile)
    const nearby = new Set<number>()
    for (const t of around(map, tile, 7)) if (wonders.has(t.feature)) nearby.add(t.feature)
    const { score, parts } = weights ? landScore(weights, value, total) : { score: null, parts: null }
    return { slot, score, parts, enemyTiles, water, hills, luxuries, wonders: [...nearby], spots }
  })
}
