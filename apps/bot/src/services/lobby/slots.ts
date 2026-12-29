import type { LobbyState } from './types.ts'
import type { GameMode, QueueEntry } from '@civup/game'
import { normalizeStoredSlots } from './normalize.ts'

export function normalizeLobbySlots(
  mode: GameMode,
  slots: (string | null)[] | null | undefined,
  queueEntries: QueueEntry[],
): (string | null)[] {
  const normalized = normalizeStoredSlots(mode, slots)
  const queuedIds = new Set(queueEntries.map(entry => entry.playerId))
  const usedIds = new Set<string>()

  for (let i = 0; i < normalized.length; i++) {
    const playerId = normalized[i]
    if (!playerId) continue
    if (!queuedIds.has(playerId) || usedIds.has(playerId)) {
      normalized[i] = null
      continue
    }
    usedIds.add(playerId)
  }

  return normalized
}

export function mapLobbySlotsToEntries(
  slotPlayerIds: (string | null)[],
  queueEntries: QueueEntry[],
): (QueueEntry | null)[] {
  const entryByPlayer = new Map<string, QueueEntry>(queueEntries.map(entry => [entry.playerId, entry]))
  return slotPlayerIds.map(playerId => {
    if (!playerId) return null
    return entryByPlayer.get(playerId) ?? null
  })
}

export function sameLobbySlots(a: (string | null)[], b: (string | null)[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if ((a[i] ?? null) !== (b[i] ?? null)) return false
  }
  return true
}

export function filterQueueEntriesForLobby(lobby: LobbyState, queueEntries: QueueEntry[]): QueueEntry[] {
  const entryByPlayer = new Map(queueEntries.map(entry => [entry.playerId, entry]))
  const seen = new Set<string>()
  return lobby.memberPlayerIds.flatMap((playerId, index) => {
    if (seen.has(playerId)) return []
    seen.add(playerId)
    return (
      entryByPlayer.get(playerId) ?? {
        playerId,
        displayName: 'Unknown',
        avatarUrl: null,
        joinedAt: lobby.createdAt + index,
      }
    )
  })
}

export function buildTeamSlots(teamSize: number, teamIdsByTeam: string[][], slotCount: number): (string | null)[] {
  const slots = Array.from({ length: slotCount }, () => null as string | null)
  for (let team = 0; team < teamIdsByTeam.length; team++) {
    const teamIds = teamIdsByTeam[team] ?? []
    for (let index = 0; index < teamSize; index++) {
      slots[team * teamSize + index] = teamIds[index] ?? null
    }
  }
  return slots
}
