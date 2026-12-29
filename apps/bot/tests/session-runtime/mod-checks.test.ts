import type { SeatModChecks } from '../../src/session-runtime/mod-checks.ts'
import { describe, expect, test } from 'bun:test'
import { dropSeatModChecks, seatModCheckSnapshot, setSeatModCheck } from '../../src/session-runtime/mod-checks.ts'

describe('seat mod checks', () => {
  test('keeps the latest report per player and announces only real changes', () => {
    const checks: SeatModChecks = new Map()
    expect(setSeatModCheck(checks, 'player-a', 'socket-1', { items: ['logging-off'] })).toBe(true)
    expect(setSeatModCheck(checks, 'player-a', 'socket-2', { items: ['logging-off'] })).toBe(false)
    expect(setSeatModCheck(checks, 'player-a', 'socket-2', { items: ['bbg-version'] })).toBe(true)
    expect(setSeatModCheck(checks, 'player-a', 'socket-2', { items: ['every mod I have'] })).toBe(false)
    expect(checks.get('player-a')).toEqual({
      connectionId: 'socket-2',
      report: { status: 'problem', items: ['bbg-version'] },
    })
  })

  test('clears a report when the player or the socket that sent it leaves', () => {
    const checks: SeatModChecks = new Map()
    setSeatModCheck(checks, 'player-a', 'socket-1', { items: [] })
    setSeatModCheck(checks, 'player-b', 'socket-2', { items: ['extra-mods'] })
    expect(dropSeatModChecks(checks, 'socket-3')).toBe(false)
    expect(dropSeatModChecks(checks, 'socket-1')).toBe(true)
    expect(setSeatModCheck(checks, 'player-b', 'socket-2', null)).toBe(true)
    expect(setSeatModCheck(checks, 'player-b', 'socket-2', null)).toBe(false)
    expect(checks.size).toBe(0)
  })

  test('shares only seated players', () => {
    const checks: SeatModChecks = new Map()
    setSeatModCheck(checks, 'player-a', 'socket-1', { items: [] })
    setSeatModCheck(checks, 'spectator', 'socket-2', { items: ['extra-mods'] })
    expect(seatModCheckSnapshot(checks, ['player-a', null, 'player-c'])).toEqual({
      'player-a': { status: 'ok', items: [] },
    })
  })
})
