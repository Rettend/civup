import type { SessionDiscoveryEntry } from '@civup/session'
import { expect, test } from 'vitest'
import { lobbyCardData, lobbyTitle } from '../src/client/client/LobbyCard'

const entry: SessionDiscoveryEntry = {
  sessionId: 'session-1',
  matchId: null,
  phase: 'open',
  mode: '2v2',
  hostId: 'host-1',
  version: 3,
  participantCount: 2,
  targetSize: 4,
  closed: false,
  createdAt: 1,
  updatedAt: 2,
  players: [
    { playerId: 'player-2', displayName: 'Player Two', avatarUrl: 'https://example.test/two.png', slotIndex: 2 },
    { playerId: 'host-1', displayName: 'Host One', avatarUrl: 'https://example.test/host.png', slotIndex: 0 },
  ],
}

test('discovery players take their slots with avatars, teams and the host name', () => {
  const lobby = lobbyCardData(entry, { playerId: 'player-2', member: false })
  expect(lobby.seats.map(seat => seat.filled)).toEqual([true, false, true, false])
  expect(lobby.seats.map(seat => seat.avatarUrl)).toEqual([
    'https://example.test/host.png',
    null,
    'https://example.test/two.png',
    null,
  ])
  expect(lobby.seats.map(seat => seat.team)).toEqual([0, 0, 1, 1])
  expect(lobby.seats.map(seat => seat.own)).toEqual([false, false, true, false])
  expect(lobby.hostName).toBe('Host One')
  expect(lobby.role).toBeNull()
})

test('a selected roster still wins over the discovery players', () => {
  const roster = [{ playerId: 'host-1', displayName: 'Renamed Host', avatarUrl: null, slotIndex: 1 }]
  const lobby = lobbyCardData(entry, { roster, playerId: null, member: false })
  expect(lobby.seats.map(seat => seat.filled)).toEqual([false, true, false, false])
  expect(lobby.hostName).toBe('Renamed Host')
})

test('running Red Death matches keep their label even without a saved play type', () => {
  const lobby = lobbyCardData(
    { ...entry, phase: 'active', gameSettings: { ruleset: 'red-death' } },
    { playerId: null, member: false },
  )
  expect(lobbyTitle(lobby)).toContain('Red Death')
  expect(lobby.playType).toBeNull()
})

test('a private lobby stays closed for its host', () => {
  const lobby = lobbyCardData({ ...entry, closed: true }, { playerId: entry.hostId, member: true })
  expect(lobby.status).toBe('closed')
  expect(lobby.role).toBe('host')
})
