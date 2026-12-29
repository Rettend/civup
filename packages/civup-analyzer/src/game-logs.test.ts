import { expect, test } from 'bun:test'
import { goldPerTurnAt, parseDealsLog } from './deals-log.ts'
import { SYNTHETIC_DEALS, SYNTHETIC_MAYHEM } from './game-logs.fixtures.ts'
import { mayhemTotals, parseMayhemLog } from './mayhem-log.ts'
import { mergeTurnRuns, playerStatsRestartTurns } from './turn-log.ts'

test('a reload replaces records from the turn the game was loaded at, using Player_Stats when it knows that turn', () => {
  const first = [{ turn: 2 }, { turn: 6 }, { turn: 9 }]
  const restarted = [{ turn: 4 }, { turn: 8 }]
  expect(mergeTurnRuns([first, restarted]).records.map(record => record.turn)).toEqual([2, 4, 8])
  // Player_Stats shows the game was restarted from turn 1, so the turn 2 record belongs to the abandoned game.
  const restarts = playerStatsRestartTurns(['Game Turn, Player, Num Cities\n1, 0, 1\n9, 0, 2\n1, 0, 1\n4, 0, 1\n'])
  expect(restarts).toEqual([1, 1])
  const merged = mergeTurnRuns([first, restarted], restarts)
  expect(merged.records.map(record => record.turn)).toEqual([4, 8])
  expect(merged.supersededRows).toBe(3)
  expect(mergeTurnRuns([[...first, ...restarted]], restarts)).toMatchObject({ reloads: 1, supersededRows: 3 })
})

test('reads mayhem rows and skips rows that are not eight values', () => {
  const log = parseMayhemLog([`${SYNTHETIC_MAYHEM}\n3, Death, 0, UNIT_WARRIOR\n3, Something Else, 0, , 1, , 1.0, 1.0`])
  expect(log.events).toHaveLength(10)
  expect(log.skippedRows).toBe(2)
  expect(log.events[6]).toEqual({
    turn: 2,
    type: 'Improvement Pillaged',
    attacker: -1,
    attackerType: null,
    defender: 1,
    defenderType: 'IMPROVEMENT_MINE',
  })
})

test('credits kills to the winner, city captures to both sides and pillaging to the owner of the tiles', () => {
  const totals = mayhemTotals(parseMayhemLog([SYNTHETIC_MAYHEM]), new Set([0, 1]))
  expect(totals.get(1)!.get(0)).toMatchObject({ kills: 1, unitsLost: 0 })
  expect(totals.get(1)!.get(1)).toMatchObject({ unitsLost: 1, unitsCaptured: 1 })
  expect(totals.get(2)!.get(0)).toMatchObject({ citiesConquered: 1, pillagedBuildings: 1, unitsLostOther: 1 })
  expect(totals.get(2)!.get(1)).toMatchObject({ citiesLost: 1, pillagedImprovements: 1, pillagedDistricts: 1 })
  expect(totals.get(2)!.get(9)).toMatchObject({ kills: 1 })
})

test('reads enacted gold items and ignores other items and removals', () => {
  const log = parseDealsLog([`${SYNTHETIC_DEALS}, Enacting Deal Item ID 9, from player 0, garbled`])
  expect(log.transfers).toEqual([
    { turn: 1, from: 0, to: 1, amount: 50, duration: 0 },
    { turn: 2, from: 1, to: 0, amount: 7, duration: 30 },
  ])
  expect(log).toMatchObject({ deals: 2, skippedRows: 1 })
  expect(goldPerTurnAt(log.transfers, 0, 2)).toEqual({ given: 0, received: 7 })
  expect(goldPerTurnAt(log.transfers, 0, 32)).toEqual({ given: 0, received: 0 })
})

test('a remade game in the same deal log drops the abandoned game when Player_Stats shows the restart', () => {
  const abandoned = SYNTHETIC_DEALS.replaceAll('amount 50', 'amount 99').replace('Turn 2,', 'Turn 5,')
  const replayed = SYNTHETIC_DEALS.replace('Turn 1,', 'Turn 3,')
    .replace('Turn 1,', 'Turn 3,')
    .replace('Turn 2,', 'Turn 4,')
  expect(parseDealsLog([abandoned + replayed]).transfers.map(item => item.amount)).toEqual([99, 50, 7])
  expect(parseDealsLog([abandoned + replayed], { restartTurns: [1, 1] }).transfers.map(item => item.amount)).toEqual([
    50, 7,
  ])
})
