import type { CivReplayTurnSnapshot } from '../civreplay/snapshot.ts'
import type { createDistrictTracker } from './districts.ts'
import type { PaceMetric } from './types.ts'
import { civHash } from '../civ-hash.ts'
import { createCivReplayCityAttributionContext, inferTileOwningCity } from '../civreplay/city-attribution.ts'
import { DISTRICT_TIMINGS, districtFamily } from './districts.ts'

const notDistricts = new Set(['DISTRICT_CITY_CENTER', 'DISTRICT_WONDER'].map(name => civHash(name)))
const governments = new Set(['MONARCHY', 'THEOCRACY', 'MERCHANT_REPUBLIC'].map(name => civHash(`GOVERNMENT_${name}`)))
const features = new Set(['FOREST', 'JUNGLE', 'MARSH'].map(name => civHash(`FEATURE_${name}`)))
const mine = civHash('IMPROVEMENT_MINE')
const settler = civHash('UNIT_SETTLER')
const builder = civHash('UNIT_BUILDER')
const none = 0xffffffff

const saveColumns = {
  cities: 'cities',
  population: 'population',
  techs: 'technologies',
  civics: 'civics',
  science: 'science',
  culture: 'culture',
  production: 'production',
  food: 'food',
  gold: 'goldIncome',
  faith: 'faithIncome',
  goldBalance: 'treasury',
  faithBalance: 'faithBalance',
} as const satisfies Partial<Record<PaceMetric, string>>
export type SavePaceMetric = keyof typeof saveColumns
export const SAVE_PACE_METRICS = Object.keys(saveColumns) as SavePaceMetric[]

export function saveMetrics(values: Partial<Record<string, number | null>>) {
  const result = {} as Record<SavePaceMetric, number | null>
  for (const metric of SAVE_PACE_METRICS) {
    const value = values[saveColumns[metric]]
    result[metric] = value != null && Number.isFinite(value) ? value : null
  }
  return result
}

export interface SavePaceTurn {
  turn: number
  mines: number
  buildersBuilt: number | null
  builderChargesUsed: number | null
  milestones: string[]
  hutRewards?: { categoryHash: number; count: number }[]
  citiesFounded?: number
}

export function savePaceTurn(
  snapshot: CivReplayTurnSnapshot,
  previous: CivReplayTurnSnapshot | null,
  turn: number,
  tracker?: Pick<ReturnType<typeof createDistrictTracker>, 'captured'>,
) {
  const result = new Map<number, SavePaceTurn>()
  const before = previous?.turnFromName === turn - 1 ? previous : null
  for (const { slot } of snapshot.observedPlayers ?? []) {
    const player = snapshot.players.players.find(p => p.id === slot)
    if (!player) continue
    const old = before?.players.players.find(p => p.id === slot)
    const districts = player.districts.filter(d => d.built && !notDistricts.has(d.type) && !tracker?.captured(slot, d))
    const families = new Set(districts.map(d => districtFamily(d.type)))
    const hasBuilding = (name: string) =>
      player.cities.some(city =>
        city.builtItems.some(item => item.hash === civHash(`BUILDING_${name}`) && item.value !== 0xffff),
      )
    const hasTech = (name: string) => player.techs?.found.some(t => t.hash === civHash(`TECH_${name}`) && t.value)
    const eraChange =
      old?.era?.previousScore != null &&
      player.era?.previousScore != null &&
      old.era.previousScore !== player.era.previousScore
    const hutRewards = player.goodyHuts.flatMap(({ hash, value }) => {
      if (!old && turn > 1) return []
      const count = value - (old?.goodyHuts.find(h => h.hash === hash)?.value ?? 0)
      return count > 0 ? [{ categoryHash: hash, count }] : []
    })
    const buildersBuilt = player.unitsCount.find(u => u.hash === builder)?.value ?? null
    const milestones = Object.entries({
      firstSettler: player.unitsCount.some(u => u.hash === settler && u.value > 0),
      firstBuilder: !!buildersBuilt || player.units.some(u => u.type === builder),
      firstHut: hutRewards.length > 0,
      firstDistrict: districts.length > 0,
      ...Object.fromEntries(Object.entries(DISTRICT_TIMINGS).map(([id, family]) => [id, families.has(family)])),
      library: hasBuilding('LIBRARY'),
      university: hasBuilding('UNIVERSITY') || hasBuilding('MADRASA'),
      currency: hasTech('CURRENCY'),
      feudalism: player.civics?.found.some(c => c.hash === civHash('CIVIC_FEUDALISM') && c.value),
      tier2Government: governments.has(player.government ?? -1),
      industrialization: hasTech('INDUSTRIALIZATION'),
      eraChange,
      goldenAge: player.era?.hasGoldenAge && (eraChange || old?.era?.hasGoldenAge === false),
    })
      .filter(([, done]) => done)
      .map(([name]) => name)
    result.set(slot, {
      turn,
      mines: 0,
      buildersBuilt,
      hutRewards,
      citiesFounded:
        turn <= 1 && !old
          ? player.cityCount
          : snapshot.events.filter(e => e.type === 'cityFounded' && e.playerId === slot).length,
      builderChargesUsed: old ? 0 : null,
      milestones,
    })
  }
  const context = createCivReplayCityAttributionContext(snapshot)
  for (const tile of snapshot.map.tiles) {
    const old = before?.map.tiles[tile.index]
    // Tile changes approximate charges: repairs and actions outside owned land are invisible.
    const action =
      old &&
      tile.districtId == null &&
      tile.wonder == null &&
      ((tile.improvement !== none && old.improvement !== tile.improvement) ||
        (tile.feature === none && features.has(old.feature)) ||
        (tile.resource === none && old.resource !== none))
    if (!action && tile.improvement !== mine) continue
    const owner = inferTileOwningCity(context, tile)
    if (!owner) continue
    const row = result.get(owner.player.id)
    if (!row) continue
    if (tile.improvement === mine) row.mines++
    if (action && row.builderChargesUsed != null) row.builderChargesUsed++
  }
  return result
}
