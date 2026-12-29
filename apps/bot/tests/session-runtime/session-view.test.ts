import type { SessionRecord } from '../../src/session-runtime/session-record.ts'
import { expect, test } from 'bun:test'
import { buildSessionStateSnapshot } from '../../src/session-runtime/session-view.ts'

test('selected lifecycle snapshots carry only the canonical summary and sanitized roster', () => {
  const record = {
    id: 'session-one',
    matchId: 'match-one',
    phase: 'active',
    mode: '1v1',
    hostId: 'player-one',
    version: 7,
    createdAt: 10,
    updatedAt: 20,
    config: { closed: true, privateDraftChoice: 'hidden' },
    roster: {
      slots: ['player-one', null],
      participants: [
        {
          playerId: 'player-one',
          displayName: 'Player One',
          avatarUrl: null,
          slotIndex: 0,
          joinedAt: 1,
          partyIds: ['private-party'],
        },
      ],
    },
    projectionState: { channelId: 'private-channel' },
    terminalSync: { privateRetry: 'hidden' },
  } as unknown as SessionRecord
  expect(buildSessionStateSnapshot(record)).toEqual({
    terminalPending: true,
    session: {
      sessionId: 'session-one',
      matchId: 'match-one',
      phase: 'active',
      mode: '1v1',
      hostId: 'player-one',
      version: 7,
      participantCount: 1,
      targetSize: 2,
      closed: true,
      // A session that has started without a saved scouting choice shows scouting as off.
      scoutingEnabled: false,
      createdAt: 10,
      updatedAt: 20,
    },
    roster: [{ playerId: 'player-one', displayName: 'Player One', avatarUrl: null, slotIndex: 0 }],
  })
})
