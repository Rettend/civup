import { expect, test } from 'bun:test'
import { civHash } from './civ-hash.ts'
import { frontContacts } from './front-contact.ts'

const teams = new Map([
  [0, 1],
  [1, 1],
  [2, 2],
])
test('contact is directional, requires two visitors to the same enemy, and preserves gaps', () => {
  const scout = civHash('UNIT_SCOUT')
  const player = (id: number, ...xs: number[]) => ({
    id,
    unitDefinitions: [
      { type: 1, attack: 20 },
      { type: scout, attack: 10 },
      { type: 2, attack: 0 },
    ],
    units: [...xs.map(x => ({ x, y: 0, type: 1 })), { x: 2, y: 0, type: scout }, { x: 3, y: 0, type: 2 }],
  })
  const save = {
    map: { width: 5, tiles: [0, 1, 2, 2, 3].map(owner => ({ owner })) },
    players: { players: [player(0, 2, 3, 1, 1), player(1, 2, 4), player(2, 0, 1), player(3, 0, 0)] },
  }
  const rows = frontContacts(7, save, teams)
  expect(rows).toHaveLength(4)
  expect(rows.filter(r => r.outgoing)).toEqual([
    { turn: 7, slot: 0, enemy: 2, outgoing: true, incoming: false, units: 2 },
  ])
  expect(rows.filter(r => r.incoming)).toEqual([
    { turn: 7, slot: 2, enemy: 0, outgoing: false, incoming: true, units: 1 },
  ])
  expect(frontContacts(8, null, teams).every(r => r.incoming === null && r.outgoing === null)).toBe(true)
})
