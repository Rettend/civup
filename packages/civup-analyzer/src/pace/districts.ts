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

/** Follows every district across a recording, so a captured one stays with the player who placed it. */
export function createDistrictTracker() {
  const seen = new Map<string, { slot: number; district: CivupPaceDistrict }>()
  const bySlot = new Map<number, CivupPaceDistrict[]>()
  return {
    add(snapshot: CivReplayTurnSnapshot, previous: CivReplayTurnSnapshot | null, turn: number) {
      const before = previous?.turnFromName === turn - 1 ? previous : null
      const speed = snapshot.observedSettings?.gameSpeed
      for (const player of snapshot.players.players) {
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
