import type { CivupPostgameReport, StartFacts } from './postgame-types.ts'
import { civHash } from './civ-hash.ts'

type ResourceKind = StartFacts['resources'][number]['kind']
interface Resource {
  type: string
  kind: ResourceKind
  food: number
  production: number
}

export const resources = new Map<number, Resource>()
function register(kind: ResourceKind, food: number, production: number, names: string) {
  for (const name of names.split(' ')) {
    const type = `RESOURCE_${name}`
    resources.set(civHash(type), { type, kind, food, production })
  }
}

register('bonus', 0, 0, 'COPPER CRABS MAIZE')
register('bonus', 1, 0, 'BANANAS CATTLE FISH RICE SHEEP WHEAT')
register('bonus', 0, 1, 'DEER STONE')
register('luxury', 0, 0, 'AMBER COCOA COFFEE COTTON DIAMONDS DYES MARBLE P0K_OPAL SILK SILVER TOBACCO TRUFFLES TURTLES')
register('luxury', 1, 0, 'CVS_POMEGRANATES FURS INCENSE MERCURY P0K_MAPLE P0K_PENGUINS P0K_PLUMS SALT SPICES TEA WINE')
register('luxury', 2, 0, 'CITRUS HONEY SUGAR')
register('luxury', 0, 1, 'GYPSUM IVORY JADE OLIVES P0K_PAPYRUS PEARLS WHALES')
register('strategic', 0, 0, 'ALUMINUM COAL HORSES IRON NITER OIL URANIUM')

const wonderNames = [
  'BARRIER_REEF BARRINGER_CRATER BERMUDA_TRIANGLE BIOLUMINESCENT_BAY CERRO_DE_POTOSI CHOCOLATEHILLS CLIFFS_DOVER',
  'CRATER_LAKE DALLOL DEAD_SEA DELICATE_ARCH DEVILSTOWER EVEREST EYE_OF_THE_SAHARA EYJAFJALLAJOKULL',
  'FOUNTAIN_OF_YOUTH GALAPAGOS GIANTS_CAUSEWAY GIBRALTAR GOBUSTAN GRAND_MESA HA_LONG_BAY IKKIL KAILASH',
  'KILIMANJARO KRAKATOA LAKE_RETBA LAKE_VICTORIA LENCOIS_MARANHENSES LYSEFJORDEN MATTERHORN MOSI_OA_TUNYA',
  'MOTLATSE_CANYON NAMIB OLD_FAITHFUL OUNIANGA PAITITI PAMUKKALE PANTANAL PIOPIOTAHI RORAIMA SALAR_DE_UYUNI',
  'SINAI SRI_PADA TORRES_DEL_PAINE TSINGY UBSUNUR_HOLLOW ULURU VESUVIUS VREDEFORT_DOME WHITEDESERT WULINGYUAN',
  'YOSEMITE ZHANGYE_DANXIA',
]
export const wonders = new Map(
  wonderNames.flatMap(group =>
    group.split(' ').map(name => {
      const type = `FEATURE_${name}`
      return [civHash(type), type] as const
    }),
  ),
)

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
        (typeof row.naturalWonder !== 'string' || wonders.get(civHash(row.naturalWonder)) !== row.naturalWonder)) ||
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
