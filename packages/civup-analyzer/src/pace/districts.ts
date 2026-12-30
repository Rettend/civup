import type { CivReplayPlayerSnapshot, CivReplayProgressionSnapshot } from '../civreplay/players.ts'
import type { CivReplayTurnSnapshot } from '../civreplay/snapshot.ts'
import type { CivupPaceDistrict } from './section.ts'
import { civHash } from '../civ-hash.ts'

/** Unique districts under the district they replace, including those from the leader mods CivUp drafts. */
const DISTRICT_FAMILIES = {
  CAMPUS: ['SEOWON', 'OBSERVATORY'],
  HOLY_SITE: ['LAVRA', 'SUK_DZONG'],
  THEATER: ['ACROPOLIS'],
  COMMERCIAL_HUB: ['SUGUBA'],
  HARBOR: ['ROYAL_NAVY_DOCKYARD', 'COTHON'],
  INDUSTRIAL_ZONE: ['HANSA', 'OPPIDUM'],
  ENCAMPMENT: ['IKANDA', 'THANH'],
  ENTERTAINMENT_COMPLEX: ['STREET_CARNIVAL', 'HIPPODROME', 'CVS_TAINO_UI'],
  WATER_ENTERTAINMENT_COMPLEX: ['WATER_STREET_CARNIVAL'],
  PRESERVE: [],
  AERODROME: [],
  GOVERNMENT: [],
  DIPLOMATIC_QUARTER: ['LIME_TEO_TOLLAN'],
  AQUEDUCT: ['BATH'],
  NEIGHBORHOOD: ['MBANZA'],
  DAM: [],
  CANAL: [],
  SPACEPORT: [],
} as const
export type DistrictFamily = keyof typeof DISTRICT_FAMILIES

const families = new Map<number, DistrictFamily>(
  Object.entries<readonly string[]>(DISTRICT_FAMILIES).flatMap(([family, uniques]) =>
    [family, ...uniques].map(name => [civHash(`DISTRICT_${name}`), family as DistrictFamily] as const),
  ),
)
const uniques = new Set(
  Object.values<readonly string[]>(DISTRICT_FAMILIES).flatMap(names => names.map(name => civHash(`DISTRICT_${name}`))),
)

/** What unlocks each kind of district that counts toward discounts. Unique ones follow the kind they replace. */
const DISTRICT_UNLOCKS = {
  CAMPUS: 'TECH_WRITING',
  HOLY_SITE: 'TECH_ASTROLOGY',
  THEATER: 'CIVIC_DRAMA_POETRY',
  COMMERCIAL_HUB: 'TECH_CURRENCY',
  HARBOR: 'TECH_CELESTIAL_NAVIGATION',
  INDUSTRIAL_ZONE: 'TECH_APPRENTICESHIP',
  ENCAMPMENT: 'TECH_BRONZE_WORKING',
  ENTERTAINMENT_COMPLEX: 'CIVIC_GAMES_RECREATION',
  WATER_ENTERTAINMENT_COMPLEX: 'CIVIC_NATURAL_HISTORY',
  PRESERVE: 'CIVIC_MYSTICISM',
  AERODROME: 'TECH_FLIGHT',
  GOVERNMENT: 'CIVIC_STATE_WORKFORCE',
  DIPLOMATIC_QUARTER: 'TECH_MATHEMATICS',
} as const satisfies Partial<Record<DistrictFamily, string>>
export const DISCOUNT_FAMILIES = Object.keys(DISTRICT_UNLOCKS) as (keyof typeof DISTRICT_UNLOCKS)[]

/** The techs and civics that directly need one of the unlocks above. */
const UNLOCK_LEADS_TO: Record<string, readonly string[]> = {
  TECH_WRITING: ['TECH_CURRENCY'],
  TECH_ASTROLOGY: ['TECH_CELESTIAL_NAVIGATION'],
  TECH_BRONZE_WORKING: ['TECH_IRON_WORKING'],
  TECH_CURRENCY: ['TECH_MATHEMATICS', 'TECH_APPRENTICESHIP'],
  TECH_MATHEMATICS: ['TECH_MILITARY_TACTICS', 'TECH_EDUCATION', 'TECH_BUTTRESS'],
  TECH_APPRENTICESHIP: ['TECH_STIRRUPS', 'TECH_EDUCATION', 'TECH_GUNPOWDER'],
  TECH_FLIGHT: ['TECH_RADIO'],
  CIVIC_MYSTICISM: ['CIVIC_THEOLOGY'],
  CIVIC_DRAMA_POETRY: ['CIVIC_RECORDED_HISTORY', 'CIVIC_THEOLOGY'],
  CIVIC_STATE_WORKFORCE: ['CIVIC_GAMES_RECREATION', 'CIVIC_POLITICAL_PHILOSOPHY'],
  CIVIC_GAMES_RECREATION: ['CIVIC_MILITARY_TRAINING', 'CIVIC_DEFENSIVE_TACTICS'],
  CIVIC_NATURAL_HISTORY: ['CIVIC_CONSERVATION', 'CIVIC_MASS_MEDIA'],
}
export const unlockLeadsTo = (unlock: string) => UNLOCK_LEADS_TO[unlock] ?? []

const ownUnlocks = new Map([
  [civHash('DISTRICT_OPPIDUM'), 'TECH_IRON_WORKING'],
  [civHash('DISTRICT_LIME_TEO_TOLLAN'), 'CIVIC_STATE_WORKFORCE'],
])

/** The tech or civic behind a district hash. Null for districts that don't count toward discounts. */
export function districtUnlock(type: number): string | null {
  const family = families.get(type)
  return ownUnlocks.get(type) ?? DISTRICT_UNLOCKS[family as keyof typeof DISTRICT_UNLOCKS] ?? null
}

/** The base district for a district hash. Null for city centres, wonders and unknown districts. */
export const districtFamily = (type: number) => families.get(type) ?? null

export const DISTRICT_TIMINGS = {
  campus: 'CAMPUS',
  holySite: 'HOLY_SITE',
  theater: 'THEATER',
  commercialHub: 'COMMERCIAL_HUB',
  harbor: 'HARBOR',
  industrialZone: 'INDUSTRIAL_ZONE',
  encampment: 'ENCAMPMENT',
  entertainmentComplex: 'ENTERTAINMENT_COMPLEX',
  waterPark: 'WATER_ENTERTAINMENT_COMPLEX',
  preserve: 'PRESERVE',
  aerodrome: 'AERODROME',
  governmentPlaza: 'GOVERNMENT',
  diplomaticQuarter: 'DIPLOMATIC_QUARTER',
  aqueduct: 'AQUEDUCT',
  neighborhood: 'NEIGHBORHOOD',
  dam: 'DAM',
  canal: 'CANAL',
  spaceport: 'SPACEPORT',
} as const satisfies Record<string, DistrictFamily>
export type DistrictTiming = keyof typeof DISTRICT_TIMINGS

const SPEED: Record<string, number> = {
  GAMESPEED_ONLINE: 0.5,
  GAMESPEED_QUICK: 0.67,
  GAMESPEED_STANDARD: 1,
  GAMESPEED_EPIC: 1.5,
  GAMESPEED_MARATHON: 3,
}
const TECHS = 77
const CIVICS = 61

/** Base cost, and the share left after a discount, in the standard game and in BBG. */
function prices(type: number): { base: number[]; share: number[] } | null {
  const family = families.get(type)
  if (!family) return null
  if (['AQUEDUCT', 'NEIGHBORHOOD', 'DAM', 'CANAL', 'SPACEPORT'].includes(family)) return null
  if (family === 'GOVERNMENT' || family === 'DIPLOMATIC_QUARTER') return { base: [30], share: [0.75, 0.8] }
  return { base: uniques.has(type) ? [27, 30] : [54], share: [0.6, 0.65] }
}

interface Progress {
  techs: CivReplayProgressionSnapshot | null
  civics: CivReplayProgressionSnapshot | null
}
function costFactor({ techs, civics }: Progress) {
  if (!techs || !civics) return null
  const share = (list: CivReplayProgressionSnapshot, total: number) =>
    Math.min(1, list.found.filter(item => item.value).length / total)
  return 1 + 9 * Math.max(share(techs, TECHS), share(civics, CIVICS))
}

/** Compares the cost locked in at placement with the prices possible that turn. */
export function districtDiscounted(
  district: { type: number; cost: number },
  before: Progress,
  after: Progress,
  speed: string | null | undefined,
): boolean | null {
  const price = prices(district.type)
  const pace = SPEED[speed ?? '']
  const from = costFactor(before)
  const to = costFactor(after)
  if (!price || !pace || from == null || to == null || district.cost <= 0) return null
  const fits = (share: number) =>
    price.base.some(
      base =>
        district.cost >= Math.floor(base * pace * from * share) - 1 &&
        district.cost <= Math.ceil(base * pace * to * share) + 1,
    )
  const full = fits(1)
  const reduced = price.share.some(fits)
  return full === reduced ? null : reduced
}

type PlacedDistrict = Pick<CivReplayPlayerSnapshot['districts'][number], 'type' | 'x' | 'y'>
/** Civ can swap a captured unique district for the standard one, so the key uses the base district. */
function districtKey({ type, x, y }: PlacedDistrict) {
  const family = families.get(type)
  return family ? `${x}:${y}:${family}` : null
}

function position(city: CivReplayPlayerSnapshot['cities'][number]) {
  return `${city.x}:${city.y}`
}

function createCityTracker() {
  const sites = new Set<string>()
  const bySlot = new Map<number, Map<string, number | null>>()
  return (player: CivReplayPlayerSnapshot, turn: number) => {
    const order = bySlot.get(player.id) ?? new Map<string, number | null>()
    const unknown = !bySlot.has(player.id) && turn > 1 && player.cities.length > 1
    bySlot.set(player.id, order)
    const acquired = player.cities.filter(city => !order.has(position(city)))
    // An existing city changed hands. Number newly settled cities first on a shared turn.
    acquired.sort((a, b) => Number(sites.has(position(a))) - Number(sites.has(position(b))) || a.y - b.y || a.x - b.x)
    for (const city of acquired) {
      const key = position(city)
      order.set(key, unknown ? null : order.size + 1)
      sites.add(key)
    }
    const numbers = new Map<number, number | null>()
    for (const city of player.cities)
      numbers.set(city.id, numbers.has(city.id) ? null : (order.get(position(city)) ?? null))
    return numbers
  }
}

/** Follows every district across a recording, so a captured one stays with the player who placed it. */
export function createDistrictTracker() {
  const cityNumbers = createCityTracker()
  const seen = new Map<string, { slot: number; district: CivupPaceDistrict }>()
  const bySlot = new Map<number, CivupPaceDistrict[]>()
  return {
    add(snapshot: CivReplayTurnSnapshot, previous: CivReplayTurnSnapshot | null, turn: number) {
      const before = previous?.turnFromName === turn - 1 ? previous : null
      const speed = snapshot.observedSettings?.gameSpeed
      for (const player of snapshot.players.players) {
        const cities = cityNumbers(player, turn)
        const old = before?.players.players.find(entry => entry.id === player.id)
        for (const district of player.districts) {
          const key = districtKey(district)
          if (!key) continue
          const known = seen.get(key)
          if (known) {
            if (known.slot === player.id && district.built) known.district.built ??= turn
            continue
          }
          const entry: CivupPaceDistrict = {
            type: district.type,
            placed: turn,
            city: cities.get(district.cityId) ?? null,
            built: district.built ? turn : null,
            discounted: old ? districtDiscounted(district, old, player, speed) : null,
          }
          seen.set(key, { slot: player.id, district: entry })
          bySlot.set(player.id, [...(bySlot.get(player.id) ?? []), entry])
        }
      }
    },
    get: (slot: number) => bySlot.get(slot) ?? [],
    /** True when another player placed this district first. */
    captured(slot: number, district: PlacedDistrict) {
      const key = districtKey(district)
      const known = key ? seen.get(key) : undefined
      return known != null && known.slot !== slot
    },
  }
}
