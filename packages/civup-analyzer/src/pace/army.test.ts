import { expect, test } from 'bun:test'
import { automaticArmyGroup } from './army.ts'

const limits = Array.from({ length: 80 }, (_, i) => [i + 1, 120, 120, 300] as const)
const row = (turn: number, militaryStrength?: number) => ({ turn, metrics: { militaryStrength } })
test('teams choose at 45, duels at 60 and FFA stays manual', () => {
  const turns = [row(44, 300), row(45, 300)]
  expect(automaticArmyGroup('duo', turns.slice(0, 1), limits)).toBe('all')
  expect(automaticArmyGroup('duo', turns, limits)).toBe('war')
  expect(automaticArmyGroup('squad', turns, limits)).toBe('war')
  expect(automaticArmyGroup('duel', turns, limits)).toBe('all')
  expect(automaticArmyGroup('duel', [...turns, row(60, 120)], limits)).toBe('freesim')
  expect(automaticArmyGroup('ffa', [row(60, 600), row(61, 600)], limits)).toBe('all')
})
test('only consecutive distinct turns confirm a change, including after a rewind', () => {
  const rows = [row(45, 330), row(46, 90), row(46, 90), row(48, 100), row(49), row(50, 90)]
  expect(automaticArmyGroup('squad', rows, limits)).toBe('war')
  const confirmed = [...rows, row(51, 110)]
  expect(automaticArmyGroup('squad', confirmed, limits)).toBe('freesim')
  expect(automaticArmyGroup('squad', [...confirmed, row(50, 220)], limits)).toBe('war')
  expect(automaticArmyGroup('squad', [...confirmed, row(51, 220), row(52, 220)], limits)).toBe('all')
})
test('a 40% loss needs all fifteen preceding turns and a positive peak', () => {
  const prior = Array.from({ length: 15 }, (_, i) => row(45 + i, i === 0 ? 200 : 110))
  const choose = (rows: ReturnType<typeof row>[]) => automaticArmyGroup('duel', rows, limits)
  expect(choose([...prior, row(60, 120)])).toBe('all')
  expect(choose([...prior.slice(1), row(60, 120)])).toBe('freesim')
  expect(choose([...prior, row(59), row(60, 120)])).toBe('freesim')
  expect(choose([...prior.map(r => row(r.turn, 0)), row(60, 0)])).toBe('freesim')
})
test('each turn uses its own limits and returns to All without separate cutoffs', () => {
  const rows = [row(45, 301), row(46, 301), row(47, 301)]
  expect(
    automaticArmyGroup('duo', rows, [
      [45, 100, 100, 300],
      [46, 100, 110, 310],
      [47, 100, 120, 320],
    ]),
  ).toBe('all')
  expect(automaticArmyGroup('duo', rows, limits.slice(0, 46))).toBe('all')
  expect(automaticArmyGroup('duo', rows, [...limits, [47, 100, 301, 301]])).toBe('all')
})
