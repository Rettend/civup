import type { LobbySnapshot } from '../activity/session-state.ts'
import type { LeaderboardModeSnapshot } from '../leaderboard/snapshot.ts'
import type { LobbyState } from './types.ts'
import type { Database } from '@civup/db'
import type { GameMode, QueueEntry } from '@civup/game'
import { toBalanceLeaderboardMode } from '@civup/game'
import { buildOpenSessionRecordFromLobby } from '../../session-runtime/session-record.ts'
import { attachLobbyBalanceRatingsToSnapshot, buildLobbySnapshotFromSessionRecord } from '../activity/session-state.ts'
import { filterQueueEntriesForLobby, normalizeLobbySlots } from './slots.ts'

export type { LobbySnapshot }

export async function buildLobbyLiveSnapshot(
  db: Database | null | undefined,
  kv: KVNamespace,
  mode: GameMode,
  lobby: LobbyState,
  queueEntries: QueueEntry[],
): Promise<LobbySnapshot> {
  const slots = normalizeLobbySlots(mode, lobby.slots, queueEntries)
  return buildLobbyLiveSnapshotFromParts(db, kv, mode, lobby, queueEntries, slots)
}

export async function buildLobbyLiveSnapshotFromParts(
  db: Database | null | undefined,
  kv: KVNamespace,
  _mode: GameMode,
  lobby: LobbyState,
  queueEntries: QueueEntry[],
  slots: (string | null)[],
  balanceSnapshot?: LeaderboardModeSnapshot,
): Promise<LobbySnapshot> {
  return buildLobbySnapshotFromSessionRecord(
    db,
    kv,
    buildOpenSessionRecordFromLobby({ ...lobby, slots }, queueEntries),
    balanceSnapshot,
  )
}

export async function syncLobbyDerivedState(
  db: Database | null | undefined,
  kv: KVNamespace,
  lobby: LobbyState,
  options?: {
    queueEntries?: QueueEntry[]
    slots?: (string | null)[]
    balanceSnapshot?: LeaderboardModeSnapshot | null
  },
): Promise<LobbySnapshot | null> {
  if (lobby.status !== 'open') return null

  const queueEntries = options?.queueEntries ?? filterLobbySnapshotQueueEntries(lobby, [])

  const slots = options?.slots ?? normalizeLobbySlots(lobby.mode, lobby.slots, queueEntries)
  const board = options?.balanceSnapshot
  const ownBoard = board?.mode === toBalanceLeaderboardMode(lobby.mode, lobby.draftConfig) ? board : undefined
  const snapshot = await buildLobbyLiveSnapshotFromParts(db, kv, lobby.mode, lobby, queueEntries, slots, ownBoard)
  // A mode change passes the previous mode's board, which still goes over the new mode's ratings.
  return board && !ownBoard ? attachLobbyBalanceRatingsToSnapshot(kv, lobby.mode, snapshot, board) : snapshot
}

export function filterLobbySnapshotQueueEntries(lobby: LobbyState, queueEntries: QueueEntry[]): QueueEntry[] {
  return filterQueueEntriesForLobby(lobby, queueEntries)
}
