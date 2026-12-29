import { afterEach, expect, test, vi } from 'vitest'
import { startAutomaticRecording } from '../src/client/platform/automatic-recording'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

function header() {
  const text = new TextEncoder()
  const stringEntry = (marker: number[], value: string) => {
    const bytes = text.encode(value)
    return [...marker, 5, 0, 0, 0, bytes.length + 1, 0, 0, 0x21, 0, 0, 0, 0, ...bytes, 0]
  }
  const player = (slot: number[], leader: string) => [
    ...slot,
    2,
    0,
    0,
    0,
    ...Array<number>(12).fill(0),
    ...stringEntry([0xbe, 0xab, 0x55, 0xca], 'CIVILIZATION_LEVEL_FULL_CIV'),
    ...stringEntry([0x2f, 0x5c, 0x5e, 0x9d], 'CIVILIZATION_SYNTHETIC'),
    ...stringEntry([0x5f, 0x5e, 0xcd, 0xe8], leader),
  ]
  return btoa(
    String.fromCharCode(
      ...text.encode('CIV6'),
      ...stringEntry([0x99, 0xb0, 0xd9, 0x05], 'GAMESPEED_ONLINE'),
      ...player([0xc8, 0x9b, 0x5f, 0x65], 'LEADER_TRAJAN'),
      ...player([0x5e, 0xab, 0x58, 0x12], 'LEADER_CLEOPATRA'),
      0,
      0,
      1,
      0,
      0,
    ),
  )
}

afterEach(() => {
  vi.useRealTimers()
  invoke.mockReset()
})

test('the desktop sends only slot and leader metadata for the authenticated player’s candidate', async () => {
  vi.useFakeTimers()
  const candidate = { sha256: 'synthetic-save', sessionId: 'session-a', sessionVersion: 7, accountId: 'account-a' }
  invoke.mockResolvedValueOnce({ ...candidate, header: header() }).mockResolvedValueOnce({ linked: true })
  const refresh = vi.fn()
  const stop = startAutomaticRecording(() => 'account-a', refresh)
  await vi.advanceTimersByTimeAsync(1000)
  expect(invoke).toHaveBeenNthCalledWith(2, 'companion_auto_recording', {
    excluded: [],
    observation: {
      ...candidate,
      slots: [
        { slot: 0, leader: 'LEADER_TRAJAN' },
        { slot: 1, leader: 'LEADER_CLEOPATRA' },
      ],
    },
  })
  expect(refresh).toHaveBeenCalledOnce()
  stop()
  await vi.advanceTimersByTimeAsync(15_000)
  expect(invoke).toHaveBeenCalledTimes(2)
})

test('a candidate from a previous account is ignored', async () => {
  vi.useFakeTimers()
  invoke.mockResolvedValueOnce({ accountId: 'account-b', header: header() })
  const stop = startAutomaticRecording(() => 'account-a', vi.fn())
  await vi.advanceTimersByTimeAsync(1000)
  expect(invoke).toHaveBeenCalledOnce()
  stop()
})
