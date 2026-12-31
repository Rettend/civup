import type { CivupPostgameReport, StartFacts } from './postgame-types.ts'
import { civHash } from './civ-hash.ts'

// BBG 7.5.1 base plot yields, before improvements and leader abilities.
export type TileYields = [
  food: number,
  production: number,
  science: number,
  culture: number,
  gold: number,
  faith: number,
]
type ResourceKind = StartFacts['resources'][number]['kind']
export const resources = new Map<number, { type: string; kind: ResourceKind; yields: TileYields }>()
function register(kind: ResourceKind, names: string, yields: TileYields) {
  for (const name of names.split(' ')) {
    const type = `RESOURCE_${name}`
    resources.set(civHash(type), { type, kind, yields })
  }
}

register('bonus', 'BANANAS CATTLE FISH RICE SHEEP WHEAT', [1, 0, 0, 0, 0, 0])
register('bonus', 'COPPER CRABS MAIZE', [0, 0, 0, 0, 2, 0])
register('bonus', 'DEER STONE', [0, 1, 0, 0, 0, 0])
register('luxury', 'CITRUS HONEY SUGAR', [2, 0, 0, 0, 0, 0])
register('luxury', 'COCOA DIAMONDS', [0, 0, 0, 0, 2, 0])
register('luxury', 'AMBER COFFEE SILK', [0, 0, 0, 1, 0, 0])
register('luxury', 'COTTON', [0, 0, 0, 0, 4, 0])
register('luxury', 'DYES TOBACCO', [0, 0, 0, 0, 0, 1])
register('luxury', 'FURS P0K_MAPLE SALT SPICES WINE', [1, 0, 0, 0, 1, 0])
register('luxury', 'GYPSUM IVORY OLIVES WHALES', [0, 1, 0, 0, 1, 0])
register('luxury', 'CVS_POMEGRANATES INCENSE', [1, 0, 0, 0, 0, 1])
register('luxury', 'JADE', [0, 1, 0, 1, 0, 0])
register('luxury', 'MARBLE', [0, 0, 0, 1, 2, 0])
register('luxury', 'MERCURY P0K_PENGUINS TEA', [1, 0, 1, 0, 0, 0])
register('luxury', 'PEARLS', [0, 1, 0, 0, 0, 1])
register('luxury', 'P0K_OPAL SILVER TRUFFLES', [0, 0, 0, 0, 3, 0])
register('luxury', 'TURTLES', [0, 0, 1, 0, 0, 0])
register('luxury', 'P0K_PAPYRUS', [0, 1, 1, 0, 0, 0])
register('luxury', 'P0K_PLUMS', [1, 0, 0, 1, 0, 0])
register('strategic', 'ALUMINUM IRON', [0, 0, 1, 0, 0, 0])
register('strategic', 'COAL URANIUM', [0, 2, 0, 0, 0, 0])
register('strategic', 'HORSES NITER', [1, 1, 0, 0, 0, 0])
register('strategic', 'OIL', [0, 3, 0, 0, 0, 0])

export const wonders = new Map<
  number,
  { type: string; yields: TileYields | null; adjacent?: TileYields; fresh: boolean }
>()
function wonder(name: string, yields: TileYields | null, adjacent?: TileYields, fresh = false) {
  const type = `FEATURE_${name}`
  wonders.set(civHash(type), { type, yields, adjacent, fresh })
}

wonder('BARRIER_REEF', [3, 1, 2, 0, 0, 0])
wonder('BARRINGER_CRATER', [2, 0, 3, 0, 3, 0])
wonder('BERMUDA_TRIANGLE', [0, 0, 0, 0, 0, 0])
wonder('BIOLUMINESCENT_BAY', [1, 0, 3, 0, 1, 0])
wonder('CERRO_DE_POTOSI', null, [0, 1, 0, 0, 3, 0])
wonder('CHOCOLATEHILLS', [3, 3, 1, 0, 0, 0])
wonder('CLIFFS_DOVER', [2, 0, 0, 3, 3, 0])
wonder('CRATER_LAKE', [2, 0, 2, 0, 0, 5], [0, 0, 0, 0, 0, 0], true)
wonder('DALLOL', [2, 2, 2, 0, 1, 0])
wonder('DEAD_SEA', [2, 0, 0, 2, 0, 2], [0, 0, 0, 0, 0, 0], true)
wonder('DELICATE_ARCH', null, [0, 0, 0, 0, 3, 2])
wonder('DEVILSTOWER', null, [0, 1, 0, 0, 0, 2])
wonder('EVEREST', null, [0, 0, 0, 0, 0, 3])
wonder('EYE_OF_THE_SAHARA', [2, 2, 2, 0, 0, 0])
wonder('EYJAFJALLAJOKULL', null, [1, 0, 0, 1, 0, 0])
wonder('FOUNTAIN_OF_YOUTH', [0, 0, 4, 0, 0, 4], [0, 0, 0, 0, 0, 0], true)
wonder('GALAPAGOS', null, [1, 0, 2, 0, 0, 0])
wonder('GIANTS_CAUSEWAY', null, [0, 0, 0, 1, 0, 0])
wonder('GIBRALTAR', null, [1, 1, 0, 0, 1, 0])
wonder('GOBUSTAN', [0, 4, 0, 4, 0, 0])
wonder('GRAND_MESA', null, [1, 0, 0, 1, 0, 0])
wonder('HA_LONG_BAY', [3, 1, 0, 1, 0, 0])
wonder('IKKIL', null, [0, 0, 0, 0, 0, 0], true)
wonder('KAILASH', null, [0, 0, 0, 1, 0, 1])
wonder('KILIMANJARO', null, [2, 0, 0, 0, 0, 0])
wonder('KRAKATOA', null, [0, 0, 2, 0, 0, 0])
wonder('LAKE_RETBA', [2, 1, 0, 2, 2, 0], [0, 0, 0, 0, 0, 0], true)
wonder('LAKE_VICTORIA', [3, 1, 0, 1, 1, 0], [0, 0, 0, 0, 0, 0], true)
wonder('LENCOIS_MARANHENSES', [2, 0, 0, 2, 2, 0], [0, 0, 0, 0, 0, 0], true)
wonder('LYSEFJORDEN', null, [0, 1, 0, 0, 0, 0])
wonder('MATTERHORN', null, [0, 0, 0, 1, 0, 0])
wonder('MOSI_OA_TUNYA', null, [2, 0, 0, 0, 0, 0], true)
wonder('MOTLATSE_CANYON', null, [0, 0, 0, 1, 0, 1])
wonder('NAMIB', [2, 2, 0, 2, 2, 0])
wonder('OLD_FAITHFUL', [2, 0, 3, 0, 1, 1])
wonder('OUNIANGA', [2, 0, 0, 2, 2, 0], [1, 0, 0, 0, 0, 0], true)
wonder('PAITITI', null, [0, 0, 0, 1, 1, 0])
wonder('PAMUKKALE', null, [0, 0, 0, 0, 0, 0], true)
wonder('PANTANAL', [2, 1, 2, 2, 0, 0])
wonder('PIOPIOTAHI', null, [0, 0, 0, 1, 1, 0])
wonder('RORAIMA', null, [0, 0, 1, 0, 0, 1])
wonder('SALAR_DE_UYUNI', [0, 2, 2, 0, 4, 0])
wonder('SINAI', null, [0, 0, 0, 0, 0, 2])
wonder('SRI_PADA', null, [1, 0, 0, 0, 0, 1])
wonder('TORRES_DEL_PAINE', null)
wonder('TSINGY', null, [1, 0, 1, 1, 0, 0])
wonder('UBSUNUR_HOLLOW', [2, 2, 0, 0, 0, 2])
wonder('ULURU', null, [0, 0, 0, 2, 0, 2])
wonder('VESUVIUS', null, [0, 1, 0, 0, 0, 0])
wonder('VREDEFORT_DOME', [2, 1, 2, 1, 0, 0])
wonder('WHITEDESERT', [1, 0, 2, 2, 6, 0])
wonder('WULINGYUAN', null, [0, 0, 0, 1, 0, 0])
wonder('YOSEMITE', null, [1, 0, 1, 0, 1, 0])
wonder('ZHANGYE_DANXIA', null)

const range = (n: unknown, min: number, max: number) =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max
const fields = new Set([
  'seat',
  'from',
  'water',
  'hills',
  'food',
  'production',
  'goodTiles',
  'chops',
  'resources',
  'nearestAlly',
  'nearestEnemy',
  'naturalWonder',
])
export function hasOpeningSave(report: Pick<CivupPostgameReport, 'captures' | 'coverage'>) {
  const first = report.captures[0]
  const turn = first?.turn
  return (
    first?.turnBasis === 'save-metadata' &&
    (turn === 1 || turn === 2) &&
    turn === report.coverage.turns[0] &&
    first.duplicateOf == null &&
    !report.coverage.failed.some(failure => failure.turn == null || failure.turn <= turn)
  )
}

export function hasSpawnSave(report: Pick<CivupPostgameReport, 'source' | 'captures' | 'coverage'>) {
  const first = report.captures[0]
  return (
    report.source.kind !== 'snapshot-timeline' &&
    first?.turn === 1 &&
    first.hashBasis === 'save-bytes' &&
    first.sha256 != null &&
    hasOpeningSave(report)
  )
}

export function validSpawns(
  report: CivupPostgameReport,
  allowed: (v: Record<string, unknown>, fields: string[]) => boolean,
) {
  const rows: unknown = report.spawns
  if (!hasSpawnSave(report) || !Array.isArray(rows) || !rows.length) return false
  const majors = report.players.filter(p => p.classification === 'major')
  const slots = new Set(majors.map(p => p.slot))
  if (rows.length > slots.size) return false
  const validSite = (v: { water: unknown; luxuries: unknown }) =>
    (v.water === 'fresh' || v.water === 'coast' || v.water === 'dry') &&
    Array.isArray(v.luxuries) &&
    v.luxuries.length <= 19 &&
    v.luxuries.every(hash => resources.get(hash)?.kind === 'luxury')
  for (const row of rows) {
    if (
      !row ||
      !allowed(row, ['slot', 'score', 'parts', 'enemyTiles', 'water', 'hills', 'luxuries', 'wonders', 'spots']) ||
      !slots.delete(row.slot) ||
      !validSite(row) ||
      !range(row.hills, 0, 18) ||
      (row.enemyTiles !== null && !range(row.enemyTiles, 1, 200000)) ||
      !Array.isArray(row.wonders) ||
      row.wonders.length > wonders.size ||
      new Set(row.wonders).size !== row.wonders.length ||
      !row.wonders.every((hash: number) => wonders.has(hash)) ||
      !Array.isArray(row.spots) ||
      row.spots.length > 3
    )
      return false
    const plots = new Set<number>()
    for (const spot of row.spots) {
      if (
        !spot ||
        !allowed(spot, ['plot', 'water', 'luxuries']) ||
        !validSite(spot) ||
        !range(spot.plot, 0, 200000) ||
        plots.has(spot.plot)
      )
        return false
      plots.add(spot.plot)
    }
    if (row.score === null && row.parts === null) continue
    const p = row.parts
    if (
      !range(row.score, 0, 100) ||
      !p ||
      !allowed(p, ['capital', 'cities']) ||
      !Number.isSafeInteger(p.capital) ||
      !Number.isSafeInteger(p.cities) ||
      p.capital + p.cities !== row.score - 50
    )
      return false
  }
  return true
}

export function validStarts(
  rows: unknown,
  majors: Set<number>,
  allowed: (v: Record<string, unknown>, fields: string[]) => boolean,
): rows is StartFacts[] {
  if (!Array.isArray(rows) || !rows.length || rows.length > majors.size) return false
  const seen = new Set<number>()
  for (const row of rows) {
    if (
      !row ||
      typeof row !== 'object' ||
      !allowed(row, [...fields]) ||
      !majors.has(row.seat) ||
      seen.has(row.seat) ||
      (row.from !== undefined && !['start', 'settler', 'capital'].includes(row.from)) ||
      !['river', 'lake', 'oasis', 'coast', 'none'].includes(row.water) ||
      typeof row.hills !== 'boolean' ||
      !range(row.food, 0, 288) ||
      !range(row.production, 0, 288) ||
      !range(row.goodTiles, 0, 36) ||
      !range(row.chops, 0, 36) ||
      ![row.nearestAlly, row.nearestEnemy].every(n => n === null || range(n, 1, 200000)) ||
      (row.naturalWonder !== null &&
        (typeof row.naturalWonder !== 'string' ||
          wonders.get(civHash(row.naturalWonder))?.type !== row.naturalWonder)) ||
      !Array.isArray(row.resources) ||
      row.resources.length > 37
    )
      return false
    seen.add(row.seat)
    for (const item of row.resources) {
      if (
        !item ||
        typeof item.type !== 'string' ||
        !allowed(item, ['type', 'kind', 'distance']) ||
        !range(item.distance, 0, 3)
      )
        return false
      const match = resources.get(civHash(item.type))
      if (!match || match.type !== item.type || match.kind !== item.kind) return false
    }
  }
  return true
}
