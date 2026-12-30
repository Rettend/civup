import type { CivReplayUnitDefinition, CivReplayUnitSnapshot } from './players.ts'
import { expect, test } from 'bun:test'
import { civHash } from '../civ-hash.ts'
import { militaryStrengths } from './strength.ts'

const define = (name: string, attack: number, hp = 100): CivReplayUnitDefinition => ({
  type: civHash(`UNIT_${name}`),
  hp,
  attack,
})
const unit = (name: string, damage = 0) => ({ type: civHash(`UNIT_${name}`), damage }) as CivReplayUnitSnapshot
const player = (id: number, units: CivReplayUnitSnapshot[], unitDefinitions?: CivReplayUnitDefinition[]) => ({
  id,
  units,
  unitDefinitions,
})
const one = (...args: Parameters<typeof player>) => militaryStrengths([player(...args)]).get(args[0])

test('adds unit strength scaled by health and rounds each unit down', () => {
  expect(
    one(0, [unit('WARRIOR'), unit('WARRIOR', 25), unit('ARCHER', 1)], [define('WARRIOR', 20), define('ARCHER', 25)]),
  ).toBe(20 + 15 + 24)
  expect(one(0, [], [define('WARRIOR', 20)])).toBe(0)
  expect(one(0, [unit('SETTLER'), unit('GREAT_WRITER')], [define('SETTLER', 0)])).toBe(0)
})

test('reads a captured unit from another player and refuses lists that disagree', () => {
  const captor = player(0, [unit('SAMURAI', 50)], [define('WARRIOR', 20)])
  const owner = player(1, [], [define('SAMURAI', 48)])
  const other = player(2, [], [define('SAMURAI', 50)])
  expect(militaryStrengths([captor, owner]).get(0)).toBe(24)
  expect(militaryStrengths([captor, owner, other]).get(0)).toBeNull()
  expect(militaryStrengths([captor]).get(0)).toBeNull()
})

test('gives no strength when the save has no unit list or the values cannot be right', () => {
  expect(one(0, [unit('WARRIOR')])).toBeNull()
  expect(one(0, [unit('WARRIOR', 120)], [define('WARRIOR', 20)])).toBeNull()
  expect(one(0, [], [define('WARRIOR', 20), define('WARRIOR', 20)])).toBeNull()
})
