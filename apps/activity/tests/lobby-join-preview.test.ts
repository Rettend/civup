import type { LobbySnapshot } from '../src/client/stores'
import { describe, expect, test } from 'vitest'
import {
  applyLobbyIntents,
  resolveOptimisticLobbyPlacementAction,
  resolvePendingJoinGhostSlot,
} from '../src/client/pages/draft-setup/helpers'

const baseLobby: LobbySnapshot = {
  id: 'lobby-1',
  revision: 1,
  mode: '2v2',
  hostId: 'host-1',
  status: 'open',
  steamLobbyLink: null,
  minRole: null,
  maxRole: null,
  lastArrange: null,
  entries: [{ playerId: 'host-1', displayName: 'Host', avatarUrl: null }, null, null, null],
  minPlayers: 4,
  targetSize: 4,
  draftConfig: {
    banTimerSeconds: null,
    pickTimerSeconds: null,
    leaderPoolSize: null,
    leaderDataVersion: 'live',
    mapVoteEnabled: true,
    blindBans: true,
    blindPicks: false,
    simultaneousPick: false,
    redDeath: false,
    permanentAlly: false,
    dealOptionsSize: 2,
    civBlitz: false,
    civBlitzOptionCount: 4,
    civBlitzExcludeBbgExpanded: true,
    randomDraft: false,
    hiddenDraft: false,
    duplicateFactions: false,
  },
  serverDefaults: {
    banTimerSeconds: null,
    pickTimerSeconds: null,
  },
}

describe('resolvePendingJoinGhostSlot', () => {
  test('returns the predicted slot when a pending join is eligible', () => {
    expect(
      resolvePendingJoinGhostSlot(baseLobby, 'player-2', true, {
        canJoin: true,
        blockedReason: null,
        pendingSlot: 1,
      }),
    ).toBe(1)
  })

  test('returns null when the pending join is blocked', () => {
    expect(
      resolvePendingJoinGhostSlot(baseLobby, 'player-2', true, {
        canJoin: false,
        blockedReason: 'This lobby requires at least Rank 2.',
        pendingSlot: null,
      }),
    ).toBeNull()
  })

  test('uses the clicked empty slot for local spectator joins', () => {
    expect(
      resolvePendingJoinGhostSlot(
        baseLobby,
        'player-2',
        true,
        {
          canJoin: true,
          blockedReason: null,
          pendingSlot: 1,
        },
        2,
      ),
    ).toBe(2)
  })

  test('returns null once the viewer is already in the lobby snapshot', () => {
    const joinedLobby = {
      ...baseLobby,
      entries: [
        { playerId: 'host-1', displayName: 'Host', avatarUrl: null },
        { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
        null,
        null,
      ],
    }

    expect(
      resolvePendingJoinGhostSlot(joinedLobby, 'player-2', true, {
        canJoin: true,
        blockedReason: null,
        pendingSlot: 1,
      }),
    ).toBeNull()
  })
})

describe('resolveOptimisticLobbyPlacementAction', () => {
  test('returns place-self for click-to-move when the viewer is already slotted', () => {
    expect(resolveOptimisticLobbyPlacementAction(baseLobby, 'host-1', 'host-1', 1, true)).toEqual({
      kind: 'place-self',
      targetSlot: 1,
    })
  })

  test('records the picked seat for a viewer who is still joining', () => {
    expect(resolveOptimisticLobbyPlacementAction(baseLobby, 'player-2', 'player-2', 1, false)).toEqual({
      kind: 'place-self',
      targetSlot: 1,
    })
  })

  test('returns null when the viewer picks the seat they already have', () => {
    expect(resolveOptimisticLobbyPlacementAction(baseLobby, 'host-1', 'host-1', 0, true)).toBeNull()
  })

  test('allows optimistic self-moves to another team slot', () => {
    const teamLobby: LobbySnapshot = {
      ...baseLobby,
      entries: [
        { playerId: 'host-1', displayName: 'Host', avatarUrl: null },
        { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
        null,
        null,
      ],
    }

    expect(resolveOptimisticLobbyPlacementAction(teamLobby, 'host-1', 'host-1', 2, true)).toEqual({
      kind: 'place-self',
      targetSlot: 2,
    })
  })
})

describe('applyLobbyIntents', () => {
  const seatOf = (lobby: LobbySnapshot | null, playerId: string) =>
    lobby?.entries.findIndex(entry => entry?.playerId === playerId) ?? -1

  test('leaves a joining viewer out until the lobby lists them', () => {
    const lobby = applyLobbyIntents(
      baseLobby,
      [{ kind: 'place-self', targetSlot: 2 }],
      undefined,
      'player-2',
      'Player 2',
      null,
    )
    expect(seatOf(lobby, 'player-2')).toBe(-1)
  })

  test('moves a viewer to their latest pick once the join lands', () => {
    const joined: LobbySnapshot = {
      ...baseLobby,
      revision: 2,
      entries: [baseLobby.entries[0]!, { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null }, null, null],
    }
    const intents = [
      { kind: 'place-self', targetSlot: 1 },
      { kind: 'place-self', targetSlot: 3 },
    ] as const
    expect(seatOf(applyLobbyIntents(joined, intents, undefined, 'player-2', 'Player 2', null), 'player-2')).toBe(3)
  })
})
