import type { VoiceCueFrame } from '../src/client/client/voice-cues'
import { expect, test } from 'vite-plus/test'
import { createVoiceCueTracker } from '../src/client/client/voice-cues'

const frame = (overrides: Partial<VoiceCueFrame> = {}): VoiceCueFrame => ({
  owner: 'owner-one',
  sessionId: 'match-one',
  playerId: 'me',
  connected: true,
  joined: true,
  room: 'all',
  members: [{ playerId: 'me', role: 'player', assignedTeam: 0 }],
  ...overrides,
})
test('mounts and room reseeds do not emit a cue for every known participant', () => {
  const tracker = createVoiceCueTracker()
  expect(tracker.accept(frame())).toBeNull()
  expect(
    tracker.accept(
      frame({
        room: 'team:0',
        members: [...frame().members, { playerId: 'teammate', role: 'player', assignedTeam: 0 }],
      }),
    ),
  ).toBeNull()
})
test('real local Join and Leave transitions get one cue, but call moves do not announce a Leave', () => {
  const tracker = createVoiceCueTracker()
  tracker.accept(frame({ connected: false, joined: false, room: null, members: [] }))
  expect(tracker.accept(frame())).toBe('voice_join')
  expect(tracker.accept(frame())).toBeNull()
  expect(tracker.accept(frame({ connected: false, joined: true }))).toBeNull()
  tracker.accept(frame())
  expect(tracker.accept(frame({ connected: false, joined: false, room: null, members: [] }))).toBe('voice_join')
})
test('known opponent arrivals differ from spectators and unknown teams, without trusting roster membership', () => {
  const tracker = createVoiceCueTracker()
  tracker.accept(frame())
  const withSpectator = frame({
    members: [...frame().members, { playerId: 'viewer', role: 'spectator', assignedTeam: null }],
  })
  expect(tracker.accept(withSpectator)).toBe('voice_join')
  expect(
    tracker.accept(
      frame({ members: [...withSpectator.members, { playerId: 'opponent', role: 'player', assignedTeam: 1 }] }),
    ),
  ).toBe('opponent_join')
  expect(tracker.accept(frame({ owner: 'owner-two' }))).toBeNull()
})
