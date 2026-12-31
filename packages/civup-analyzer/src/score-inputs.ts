import type { CivReplayPlayerSnapshot } from './civreplay/players.ts'
import type { CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { ScoreGame, ScoreSeat } from './performance-score.ts'
import type { FrontContact } from './postgame-types.ts'
import { civHash } from './civ-hash.ts'
import { contactColumns, frontContacts } from './front-contact.ts'
import { saveMetrics } from './pace/saves.ts'
import { playerValues } from './postgame-report.ts'

const excluded = new Set([civHash('DISTRICT_CITY_CENTER'), civHash('DISTRICT_WONDER')])
const yields = ['production', 'food', 'science', 'culture', 'gold', 'faith'] as const
const counts = ['cities', 'population', 'techs', 'civics'] as const
const columns = [...yields, ...counts, 'districts', 'improvedTiles', 'militaryStrength', 'captured', 'lost'] as const

// The score baseline ignores units absent from this player's definitions.
function army(player: CivReplayPlayerSnapshot) {
  if (!player.unitDefinitions) return null
  const attack = new Map(player.unitDefinitions.map(d => [d.type, d.attack]))
  return player.units.reduce((total, u) => total + Math.floor(((attack.get(u.type) ?? 0) * (100 - u.damage)) / 100), 0)
}

type Major = Pick<ScoreSeat, 'slot' | 'team' | 'leader' | 'profile'>

/** Feed the finished game's saves in ascending order, after resolving reloads. */
export function createScoreInputs(mode: string, turns: number, majors: readonly Major[]) {
  const teams = new Map(majors.map(m => [m.slot, m.team]))
  const owners = new Map<string, number>()
  const contacts: FrontContact[] = []
  const states = new Map(
    majors.map(m => [
      m.slot,
      {
        col: Object.fromEntries(columns.map(k => [k, new Float32Array(turns + 1).fill(NaN)])) as Record<
          (typeof columns)[number],
          Float32Array
        >,
        districts: new Set<number>(),
        captured: 0,
        lost: 0,
        lastAlive: 0,
        lastObserved: 0,
        cities: new Set<number>(),
      },
    ]),
  )
  let previous = 0
  function add(snapshot: Pick<CivReplayTurnSnapshot, 'players' | 'map' | 'gameTurn' | 'turnFromName'>) {
    const t = (snapshot.gameTurn ?? snapshot.turnFromName ?? 0) - 1
    if (t < 1) return
    if (t <= previous) return
    previous = t
    if (mode !== 'ffa' && mode !== '1v1') contacts.push(...frontContacts(t, snapshot, teams))
    if (t > turns) return
    const improved = new Map<number, number>()
    for (const tile of snapshot.map.tiles) {
      if (tile.owner != null && tile.improvement !== 0xffffffff)
        improved.set(tile.owner, (improved.get(tile.owner) ?? 0) + 1)
    }
    for (const player of snapshot.players.players) {
      const state = states.get(player.id)
      if (!state) continue
      const { col, districts } = state
      const values = playerValues(player, army(player))
      const metrics = saveMetrics(values)
      for (const k of yields) col[k][t] = Math.round((metrics[k] ?? NaN) * 10) / 10
      for (const k of counts) col[k][t] = metrics[k] ?? NaN
      col.militaryStrength[t] = values.militaryStrength ?? NaN
      if (snapshot.map.tiles[0]?.owner !== undefined) col.improvedTiles[t] = improved.get(player.id) ?? 0
      // Count completed district IDs once per player, even after the city changes hands.
      if (values.districts != null) {
        for (const d of player.districts) if (d.built && !excluded.has(d.type)) districts.add(d.id)
        col.districts[t] = districts.size
      }
      if (values.cities != null) state.lastObserved = t
      if (values.cities) state.lastAlive = t
      for (const city of player.cities) {
        if (!city.name || state.cities.has(city.id)) continue
        const from = owners.get(city.name)
        if (from != null && teams.get(from) !== teams.get(player.id)) {
          states.get(from)!.lost++
          state.captured++
        }
        owners.set(city.name, player.id)
      }
      state.cities = new Set(player.cities.map(city => city.id))
    }
    for (const { col, captured, lost } of states.values()) {
      col.captured[t] = captured
      col.lost[t] = lost
    }
  }
  function finish(end = previous): ScoreGame {
    const seats = majors.map(m => {
      const { col, lastAlive, lastObserved } = states.get(m.slot)!
      // A missing last save is not evidence of elimination.
      return {
        ...m,
        lastAlive: lastAlive === lastObserved ? end : lastAlive,
        col: { ...col, ...contactColumns(contacts, m.slot, Math.min(end, turns)) },
      }
    })
    return { mode, turns: end, seats }
  }
  return { add, finish }
}
