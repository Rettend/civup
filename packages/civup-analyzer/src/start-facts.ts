import type { CivReplayMapSnapshot, CivReplayMapTileSnapshot } from './civreplay/map.ts'
import type { CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { StartFacts } from './postgame-types.ts'
import { civHash } from './civ-hash.ts'
import { resources, wonders } from './start-types.ts'

interface Position {
  x: number
  y: number
}
const empty = 0xffffffff
const settler = civHash('UNIT_SETTLER')
const terrains = new Map<
  number,
  { food: number; production: number; hills: boolean; mountain: boolean; water: boolean }
>()
for (const name of ['GRASS', 'PLAINS', 'DESERT', 'TUNDRA', 'SNOW', 'COAST', 'OCEAN']) {
  const water = name === 'COAST' || name === 'OCEAN'
  const food = name === 'GRASS' ? 2 : water || name === 'PLAINS' || name === 'TUNDRA' ? 1 : 0
  for (const suffix of water ? [''] : ['', '_HILLS', '_MOUNTAIN']) {
    const hills = suffix === '_HILLS'
    terrains.set(civHash(`TERRAIN_${name}${suffix}`), {
      food,
      production: Number(hills) + Number(name === 'PLAINS'),
      hills,
      mountain: suffix === '_MOUNTAIN',
      water,
    })
  }
}

const features = new Map<number, [number, number]>([
  [empty, [0, 0]],
  [civHash('FEATURE_FOREST'), [0, 1]],
  [civHash('FEATURE_JUNGLE'), [1, 0]],
  [civHash('FEATURE_MARSH'), [1, 0]],
  [civHash('FEATURE_OASIS'), [3, 0]],
  [civHash('FEATURE_REEF'), [1, 1]],
  [civHash('FEATURE_FLOODPLAINS'), [2, 0]],
  [civHash('FEATURE_FLOODPLAINS_GRASSLAND'), [0, 0]],
  [civHash('FEATURE_FLOODPLAINS_PLAINS'), [0, 0]],
  [civHash('FEATURE_GEOTHERMAL_FISSURE'), [0, 0]],
  [civHash('FEATURE_VOLCANIC_SOIL'), [0, 0]],
])
const ice = civHash('FEATURE_ICE')
const oasis = civHash('FEATURE_OASIS')
const woods = new Set([civHash('FEATURE_FOREST'), civHash('FEATURE_JUNGLE')])

const axial = ({ x, y }: Position) => x - Math.floor(y / 2)
function distance(map: CivReplayMapSnapshot, a: Position, b: Position) {
  const dq = axial(a) - axial(b)
  const dy = a.y - b.y
  const length = (q: number) => Math.max(Math.abs(q), Math.abs(dy), Math.abs(q + dy))
  return map.wrapX ? Math.min(length(dq), length(dq - map.width), length(dq + map.width)) : length(dq)
}

function around(map: CivReplayMapSnapshot, center: Position, radius: number) {
  const tiles = new Set<CivReplayMapTileSnapshot>()
  for (let dy = -radius; dy <= radius; dy++) {
    const y = center.y + dy
    if (y < 0 || y >= map.height!) continue
    for (let dq = Math.max(-radius, -radius - dy); dq <= Math.min(radius, radius - dy); dq++) {
      let x = axial(center) + dq + Math.floor(y / 2)
      if (map.wrapX) x = ((x % map.width) + map.width) % map.width
      if (x >= 0 && x < map.width) tiles.add(map.tiles[y * map.width + x]!)
    }
  }
  return tiles
}

function lake(map: CivReplayMapSnapshot, tile: CivReplayMapTileSnapshot) {
  const body = new Set([tile])
  for (const current of body) {
    for (const neighbor of around(map, current, 1)) {
      if (terrains.get(neighbor.terrain)?.water) body.add(neighbor)
      if (body.size > 9) return false
    }
  }
  return true
}

function collect(
  map: CivReplayMapSnapshot,
  origin: CivReplayMapTileSnapshot,
  seat: number,
  from: NonNullable<StartFacts['from']>,
) {
  const terrain = terrains.get(origin.terrain)
  if (
    !terrain ||
    origin.riverEdges == null ||
    !Number.isInteger(origin.riverEdges) ||
    origin.riverEdges < 0 ||
    origin.riverEdges >= 64
  )
    return
  const row: StartFacts = {
    seat,
    from,
    water: origin.riverEdges ? 'river' : 'none',
    hills: terrain.hills,
    food: 0,
    production: 0,
    goodTiles: 0,
    chops: 0,
    resources: [],
    nearestAlly: null,
    nearestEnemy: null,
    naturalWonder: null,
  }
  const tiles = Array.from(around(map, origin, 3), tile => ({ tile, d: distance(map, origin, tile) }))
  tiles.sort((a, b) => a.d - b.d || a.tile.index - b.tile.index)
  for (const { tile, d } of tiles) {
    const base = terrains.get(tile.terrain)
    const resource = resources.get(tile.resource)
    if (!base || (tile.resource !== empty && !resource)) return
    if (resource) row.resources.push({ type: resource.type, kind: resource.kind, distance: d })
    if (d === 1 && row.water !== 'river' && row.water !== 'lake') {
      if (base.water && lake(map, tile)) row.water = 'lake'
      else if (tile.feature === oasis) row.water = 'oasis'
      else if (base.water && row.water === 'none') row.water = 'coast'
    }
    const wonder = wonders.get(tile.feature)
    if (wonder) row.naturalWonder ??= wonder.type
    if (!d || wonder || base.mountain || tile.feature === ice) continue
    const feature = features.get(tile.feature)
    if (!feature) return
    const yields = resource?.kind === 'strategic' ? undefined : resource?.yields
    const food = base.food + feature[0] + (yields?.[0] ?? 0)
    const production = base.production + feature[1] + (yields?.[1] ?? 0)
    row.food += food
    row.production += production
    if (food + production >= 4) row.goodTiles++
    if (woods.has(tile.feature)) row.chops++
  }
  return row
}

export { around, distance, features, ice, lake, oasis, settler, terrains }

export function validOpeningMap(map: CivReplayMapSnapshot) {
  if (
    !Number.isSafeInteger(map.width) ||
    map.width < 1 ||
    !map.height ||
    !Number.isSafeInteger(map.height) ||
    typeof map.wrapX !== 'boolean' ||
    !Array.isArray(map.tiles) ||
    map.width * map.height !== map.tiles.length ||
    map.tileCount !== map.tiles.length ||
    map.tiles.some(
      (tile, i) => !tile || tile.index !== i || tile.x !== i % map.width || tile.y !== Math.floor(i / map.width),
    )
  )
    return false
  return true
}

export function startFacts({ map, observedPlayers, players }: CivReplayTurnSnapshot) {
  if (!observedPlayers?.length || !validOpeningMap(map)) return
  const valid = (pos?: Position): pos is Position =>
    !!pos &&
    Number.isInteger(pos.x) &&
    Number.isInteger(pos.y) &&
    pos.x >= 0 &&
    pos.x < map.width &&
    pos.y >= 0 &&
    pos.y < map.height!
  const origins = []
  for (const { slot, team } of observedPlayers) {
    const player = players.players.find(p => p.id === slot)
    if (!player) return
    const units = player.units.filter(unit => unit.type === settler)
    const start = player.startingPosition
    const unit = units.length === 1 ? units[0] : undefined
    const city = player.cities.length === 1 ? player.cities[0] : undefined
    const position = valid(start) ? start : valid(unit) ? unit : city
    if (!valid(position)) return
    const tile = map.tiles[position.y * map.width + position.x]!
    const row = collect(map, tile, slot, position === start ? 'start' : position === unit ? 'settler' : 'capital')
    if (!row) return
    origins.push({ row, team, tile })
  }
  if (new Set(origins.map(o => o.tile.index)).size !== origins.length) return
  if (origins.every(o => o.team != null)) {
    for (const a of origins) {
      for (const b of origins) {
        if (a === b) continue
        const key = a.team === b.team ? 'nearestAlly' : 'nearestEnemy'
        a.row[key] = Math.min(a.row[key] ?? Infinity, distance(map, a.tile, b.tile))
      }
    }
  }
  return origins.map(o => o.row)
}
