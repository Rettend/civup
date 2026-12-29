// Civ 6 type names that the stats pages draw with game art. Analysis events carry type hashes; these tables
// resolve them in the browser with the game's hash (the same CRC32 as `@civup/analyzer`'s hash.ts, which
// can't be imported here because it reads the game database from disk).
import { WONDERS } from '@civup/analyzer/review-values'
import { resolveAssetUrl } from '../../lib/asset-url'

const CRC32_TABLE = (() => {
  const values = new Uint32Array(256)
  for (let index = 0; index < 256; index++) {
    let crc = index
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    values[index] = crc >>> 0
  }
  return values
})()

export function civHash(type: string): number {
  let crc = 0xffffffff
  for (const byte of new TextEncoder().encode(type)) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return ~((crc ^ 0xffffffff) >>> 0) >>> 0
}

export interface GameType {
  type: string
  name: string
  icon: string
}

const asset = (path: string) => resolveAssetUrl(path) ?? path
const slug = (type: string) => type.toLowerCase().replaceAll('_', '-')

/** Districts that count toward a build. City centres and wonder tiles are left out. */
const DISTRICTS: Record<string, string> = {
  CAMPUS: 'Campus',
  HOLY_SITE: 'Holy Site',
  ENCAMPMENT: 'Encampment',
  HARBOR: 'Harbor',
  COMMERCIAL_HUB: 'Commercial Hub',
  ENTERTAINMENT_COMPLEX: 'Entertainment Complex',
  THEATER: 'Theater Square',
  INDUSTRIAL_ZONE: 'Industrial Zone',
  GOVERNMENT: 'Government Plaza',
  AQUEDUCT: 'Aqueduct',
  NEIGHBORHOOD: 'Neighborhood',
  SPACEPORT: 'Spaceport',
  AERODROME: 'Aerodrome',
  PRESERVE: 'Preserve',
  DIPLOMATIC_QUARTER: 'Diplomatic Quarter',
  CANAL: 'Canal',
  DAM: 'Dam',
  WATER_ENTERTAINMENT_COMPLEX: 'Water Park',
  ACROPOLIS: 'Acropolis',
  HANSA: 'Hansa',
  LAVRA: 'Lavra',
  SEOWON: 'Seowon',
  IKANDA: 'Ikanda',
  HIPPODROME: 'Hippodrome',
  MBANZA: 'Mbanza',
  STREET_CARNIVAL: 'Street Carnival',
  WATER_STREET_CARNIVAL: 'Copacabana',
  OPPIDUM: 'Oppidum',
  SUGUBA: 'Suguba',
  OBSERVATORY: 'Observatory',
  COTHON: 'Cothon',
  BATH: 'Bath',
  ROYAL_NAVY_DOCKYARD: 'Royal Navy Dockyard',
  THANH: 'Thành',
}
/** Unique districts without their own art use their base district's. */
const DISTRICT_ART: Record<string, string> = { ROYAL_NAVY_DOCKYARD: 'HARBOR', THANH: 'ENCAMPMENT' }

const GOVERNORS: Record<string, [name: string, portrait: string]> = {
  THE_DEFENDER: ['Victor', 'victor'],
  THE_AMBASSADOR: ['Amani', 'amani'],
  THE_CARDINAL: ['Moksha', 'moksha'],
  THE_RESOURCE_MANAGER: ['Magnus', 'magnus'],
  THE_BUILDER: ['Liang', 'liang'],
  THE_EDUCATOR: ['Pingala', 'pingala'],
  THE_MERCHANT: ['Reyna', 'reyna'],
  IBRAHIM: ['Ibrahim', 'ibrahim'],
}

const GOVERNMENTS: Record<string, string> = {
  CHIEFDOM: 'Chiefdom',
  AUTOCRACY: 'Autocracy',
  OLIGARCHY: 'Oligarchy',
  CLASSICAL_REPUBLIC: 'Classical Republic',
  MONARCHY: 'Monarchy',
  THEOCRACY: 'Theocracy',
  MERCHANT_REPUBLIC: 'Merchant Republic',
  FASCISM: 'Fascism',
  COMMUNISM: 'Communism',
  DEMOCRACY: 'Democracy',
}

function table(entries: [string, GameType][]) {
  return {
    byHash: new Map(entries.map(([type, value]) => [civHash(type), value])),
    byType: new Map(entries),
  }
}

const districtTable = table(
  Object.entries(DISTRICTS).map(([key, name]) => [
    `DISTRICT_${key}`,
    { type: `DISTRICT_${key}`, name, icon: asset(`/assets/districts/${slug(DISTRICT_ART[key] ?? key)}.webp`) },
  ]),
)
const wonderTable = table(
  Object.entries(WONDERS).map(([key, name]) => [
    `BUILDING_${key}`,
    { type: `BUILDING_${key}`, name, icon: asset(`/assets/wonders/${slug(key)}.webp`) },
  ]),
)
const governorTable = table(
  Object.entries(GOVERNORS).map(([key, [name, portrait]]) => [
    `GOVERNOR_${key}`,
    { type: `GOVERNOR_${key}`, name, icon: asset(`/assets/governors/${portrait}.webp`) },
  ]),
)
const governmentTable = table(
  Object.entries(GOVERNMENTS).map(([key, name]) => [
    `GOVERNMENT_${key}`,
    { type: `GOVERNMENT_${key}`, name, icon: asset('/assets/bbg/icons/ICON_GOVERNMENT.webp') },
  ]),
)

const lookup = (source: ReturnType<typeof table>) => (value: number | string | null | undefined) =>
  value == null ? null : ((typeof value === 'number' ? source.byHash.get(value) : source.byType.get(value)) ?? null)

/** Resolves a district hash or type name; null for city centres, wonder tiles and unknown types. */
export const districtType = lookup(districtTable)
export const wonderType = lookup(wonderTable)
export const governorType = lookup(governorTable)
export const governmentType = lookup(governmentTable)

export const GOVERNOR_ICON = asset('/assets/bbg/icons/ICON_GOVERNOR.webp')

export function gameIcon(name: string) {
  return asset(`/assets/bbg/icons/${name}.webp`)
}
