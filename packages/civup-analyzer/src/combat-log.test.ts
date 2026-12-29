import { expect, test } from 'bun:test'
import { combatDamage, MAX_COMBAT_LOG_BYTES, parseCombatLog } from './combat-log.ts'

const HEADER =
  'Game Turn, Attacking Civ, DefendingCiv, AttackerObjType, DefenderObjType, Attacker Type, Defender Type, AttackerID, DefenderID, AttackerStr, DefenderStr, AttackerStrMod, DefenderStrMod, AttackerDmg, DefenderDmg'

function row(
  turn: number,
  attacker: number,
  defender: number,
  attackerDamage = 0,
  defenderDamage = 10,
  objects = '1:1',
) {
  return `${turn}, ${attacker}, ${defender}, ${objects}, 65538:65541, UNIT_WARRIOR, UNIT_ARCHER, 20, 15, 0, 0, ${attackerDamage}, ${defenderDamage}`
}

test('reads the 13 values of each row under the 15-name header', () => {
  const log = parseCombatLog([[HEADER, row(4, 0, 1, 12, 30), 'not a row', '5, 0, 1, 1:1', ''].join('\r\n')])
  expect(log.rows).toEqual([
    {
      turn: 4,
      attacker: { player: 0, objectType: 1, id: 65538, type: 'UNIT_WARRIOR' },
      defender: { player: 1, objectType: 1, id: 65541, type: 'UNIT_ARCHER' },
      attackerDamage: 12,
      defenderDamage: 30,
    },
  ])
  expect(log.skippedRows).toBe(2)
})

test('a reload inside one file replaces the rows from the reloaded turn on and keeps earlier turns', () => {
  const log = parseCombatLog([
    [HEADER, row(1, 0, 1), row(2, 0, 1), row(3, 0, 1), row(2, 1, 0), row(3, 1, 0)].join('\n'),
  ])
  expect(log.rows.map(item => [item.turn, item.attacker.player])).toEqual([
    [1, 0],
    [2, 1],
    [3, 1],
  ])
  expect(log).toMatchObject({ reloads: 1, supersededRows: 2 })
})

test('a restarted file keeps earlier rows for turns before it starts', () => {
  const first = [HEADER, row(1, 0, 1), row(3, 0, 1), row(5, 0, 1)].join('\n')
  const restarted = [HEADER, row(4, 1, 0), row(6, 1, 0)].join('\n')
  const log = parseCombatLog([first, restarted])
  expect(log.rows.map(item => [item.turn, item.attacker.player])).toEqual([
    [1, 0],
    [3, 0],
    [4, 1],
    [6, 1],
  ])
  expect(log).toMatchObject({ reloads: 0, supersededRows: 1 })
  expect(parseCombatLog([first, HEADER]).rows).toHaveLength(3)
})

test('rejects a combat log over the size limit', () => {
  expect(() => parseCombatLog(['x'.repeat(MAX_COMBAT_LOG_BYTES + 1)])).toThrow('size limit')
})

test('credits both sides of an exchange and stops counting at the health a unit had left', () => {
  const log = parseCombatLog([
    [
      HEADER,
      row(1, 0, 1, 10, 25),
      // Two hits on the same archer in one turn: it had 20 damage, so only 80 more can be removed.
      row(2, 0, 1, 0, 60),
      row(2, 0, 1, 0, 60),
      // A city strike is a district attacking; its defender type column repeats the district.
      '2, 9, 0, 3:1, 7:65538, DISTRICT_CITY_CENTER, DISTRICT_CITY_CENTER, 20, 15, 0, 0, 0, 15',
      // District damage is counted as logged.
      '2, 0, 1, 1:3, 65538:4, UNIT_WARRIOR, UNKNOWN, 20, 30, 0, 0, 5, 120',
    ].join('\n'),
  ])
  const damage = combatDamage(log, {
    majorSlots: new Set([0, 1]),
    unitDamageAtTurnStart: (turn, player, index, type) =>
      turn === 2 && player === 1 && index === 5 && (type == null || type === 'UNIT_ARCHER') ? 20 : null,
  })
  expect(damage.byTurn.get(1)!.get(0)).toEqual({
    dealt: { major: { units: 25, cities: 0 }, other: { units: 0, cities: 0 } },
    taken: { major: { units: 10, cities: 0 }, other: { units: 0, cities: 0 } },
  })
  expect(damage.byTurn.get(2)!.get(0)).toEqual({
    dealt: { major: { units: 80, cities: 120 }, other: { units: 0, cities: 0 } },
    taken: { major: { units: 5, cities: 0 }, other: { units: 15, cities: 0 } },
  })
  expect(damage.byTurn.get(2)!.get(1)!.taken.major).toEqual({ units: 80, cities: 120 })
  expect(damage.byTurn.get(2)!.get(9)!.dealt.major.units).toBe(15)
  expect(damage.excessRemoved).toBe(40)
})
