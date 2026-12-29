// Game type hashing without filesystem or SQLite access, so Workers can resolve known types.

const CRC32_TABLE = createCrc32Table()

export const DISTRICT_TYPE_NAMES = [
  'DISTRICT_CITY_CENTER',
  'DISTRICT_CAMPUS',
  'DISTRICT_HOLY_SITE',
  'DISTRICT_ENCAMPMENT',
  'DISTRICT_HARBOR',
  'DISTRICT_COMMERCIAL_HUB',
  'DISTRICT_ENTERTAINMENT_COMPLEX',
  'DISTRICT_THEATER',
  'DISTRICT_INDUSTRIAL_ZONE',
  'DISTRICT_GOVERNMENT',
  'DISTRICT_AQUEDUCT',
  'DISTRICT_WONDER',
  'DISTRICT_NEIGHBORHOOD',
  'DISTRICT_SPACEPORT',
  'DISTRICT_AERODROME',
  'DISTRICT_PRESERVE',
  'DISTRICT_DIPLOMATIC_QUARTER',
  'DISTRICT_CANAL',
  'DISTRICT_DAM',
  'DISTRICT_WATER_ENTERTAINMENT_COMPLEX',
] as const

export const GOVERNOR_TYPE_NAMES = [
  'GOVERNOR_THE_AMBASSADOR',
  'GOVERNOR_THE_BUILDER',
  'GOVERNOR_THE_CARDINAL',
  'GOVERNOR_THE_DEFENDER',
  'GOVERNOR_THE_EDUCATOR',
  'GOVERNOR_THE_MERCHANT',
  'GOVERNOR_THE_RESOURCE_MANAGER',
  'GOVERNOR_IBRAHIM',
] as const

export function crc32(value: Uint8Array | string): number {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

export function civHash(type: string): number {
  return ~crc32(type) >>> 0
}

function createCrc32Table(): Uint32Array {
  const table = new Uint32Array(256)
  for (let index = 0; index < table.length; index += 1) {
    let crc = index
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    table[index] = crc >>> 0
  }
  return table
}
