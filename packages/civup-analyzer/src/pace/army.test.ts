import { expect, test } from 'bun:test'
import { automaticArmyGroup } from './army.ts'

const limits = Array.from({ length: 80 }, (_, i) => [i + 1, 120, 120, 300] as const)
const row = (turn: number, militaryStrength?: number, cities = 6) => ({ turn, metrics: { militaryStrength, cities } })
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
  expect(automaticArmyGroup('squad', [...confirmed, row(50, 320)], limits)).toBe('war')
})
test('a lost city ends Freesim until the turn is replayed, but a big army still means War', () => {
  const lost = [row(40, 90, 6), row(41, 90, 5), row(45, 90, 5), row(46, 90, 7)]
  expect(automaticArmyGroup('squad', lost, limits)).toBe('all')
  expect(automaticArmyGroup('squad', [...lost, row(47, 400, 7), row(48, 400, 7)], limits)).toBe('war')
  expect(automaticArmyGroup('squad', [...lost, row(41, 90, 6), row(45, 90, 6)], limits)).toBe('freesim')
})
test('each turn uses its own cutoff and turns without one stay on All', () => {
  const rows = [row(45, 301), row(46, 301), row(47, 301)]
  const own = [
    [45, 100, 100, 300],
    [46, 100, 110, 310],
    [47, 100, 120, 320],
  ] as const
  expect(automaticArmyGroup('duo', rows, own)).toBe('freesim')
  expect(automaticArmyGroup('duo', rows, limits.slice(0, 46))).toBe('all')
})
