import type { CivReplayPlayerSnapshot, CivReplayUnitDefinition } from './players.ts'
import { civHash } from '../civ-hash.ts'

/** Units without combat strength that can be missing from every player's unit list. */
const NONCOMBATANTS = new Set(
  [
    'GREAT_GENERAL',
    'GREAT_ADMIRAL',
    'GREAT_ENGINEER',
    'GREAT_MERCHANT',
    'GREAT_PROPHET',
    'GREAT_SCIENTIST',
    'GREAT_WRITER',
    'GREAT_ARTIST',
    'GREAT_MUSICIAN',
    'GREAT_DIPLOMAT',
    'COMANDANTE_GENERAL',
    'SETTLER',
    'BUILDER',
    'TRADER',
    'SPY',
    'ARCHAEOLOGIST',
    'NATURALIST',
    'ROCK_BAND',
    'MISSIONARY',
    'APOSTLE',
    'INQUISITOR',
    'GURU',
    'MONK',
    'PRIEST',
    'SOOTHSAYER',
    'BATTERING_RAM',
    'SIEGE_TOWER',
    'MILITARY_ENGINEER',
    'MEDIC',
    'OBSERVATION_BALLOON',
    'DRONE',
    'SUPPLY_CONVOY',
  ].map(name => civHash(`UNIT_${name}`)),
)

type Player = Pick<CivReplayPlayerSnapshot, 'id' | 'units' | 'unitDefinitions'>
type Definitions = Map<number, CivReplayUnitDefinition | null>

/** Null marks a type that the lists disagree about. */
function merge(into: Definitions, definition: CivReplayUnitDefinition) {
  const known = into.get(definition.type)
  if (known === undefined) into.set(definition.type, definition)
  else if (known && (known.hp !== definition.hp || known.attack !== definition.attack)) into.set(definition.type, null)
}

/** Each unit's strength scaled by its health. Null when a combat unit's strength isn't in the save. */
export function militaryStrengths(players: readonly Player[]): Map<number, number | null> {
  const shared: Definitions = new Map()
  for (const player of players) for (const definition of player.unitDefinitions ?? []) merge(shared, definition)
  return new Map(players.map(player => [player.id, strength(player, shared)]))
}

function strength({ units, unitDefinitions }: Player, shared: Definitions) {
  if (!unitDefinitions) return null
  const own = new Map(unitDefinitions.map(definition => [definition.type, definition]))
  if (own.size !== unitDefinitions.length) return null
  let total = 0
  for (const unit of units) {
    const definition = own.get(unit.type) ?? shared.get(unit.type)
    if (!definition) {
      if (definition === undefined && NONCOMBATANTS.has(unit.type)) continue
      return null
    }
    const { hp, attack } = definition
    if (unit.damage > hp) return null
    if (hp > 0) total += Math.floor((attack * (hp - unit.damage)) / hp)
  }
  return total
}
