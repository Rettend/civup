import { expect, test } from 'vitest'
import { shouldReconnectVisibleActivityTarget } from '../src/client/lib/activity-targets'

test('canonical active and pending terminal sessions reconnect after the draft ends, without changing legacy defaults', () => {
  const input = {
    appStatus: 'authenticated' as const,
    connectionStatus: 'disconnected',
    draftStatus: 'complete',
    hasOpenSwapWindow: false,
  }
  expect(shouldReconnectVisibleActivityTarget(input)).toBe(false)
  expect(shouldReconnectVisibleActivityTarget({ ...input, sessionPhase: 'active' })).toBe(true)
  expect(shouldReconnectVisibleActivityTarget({ ...input, sessionPhase: 'reported', terminalPending: true })).toBe(true)
  expect(shouldReconnectVisibleActivityTarget({ ...input, sessionPhase: 'cancelled', terminalPending: true })).toBe(
    true,
  )
  expect(shouldReconnectVisibleActivityTarget({ ...input, sessionPhase: 'reported', terminalPending: false })).toBe(
    false,
  )
  expect(
    shouldReconnectVisibleActivityTarget({ ...input, sessionPhase: 'active', connectionStatus: 'connected' }),
  ).toBe(false)
})
