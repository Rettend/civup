import type { LobbySessionProjectionOptions } from './mutations.ts'
import type { LobbyState } from './types.ts'
import type { GameMode, QueueEntry } from '@civup/game'
import { slotToTeamIndex } from '@civup/game'
import { lobbyCancelledEmbed } from '../../embeds/match.ts'
import { getSessionRecord } from '../../session-runtime/session-do-client.ts'
import {
  buildLobbyProjectionFromSessionRecord,
  buildSessionRosterQueueEntries,
} from '../../session-runtime/session-record.ts'
import { syncLobbyDerivedState } from './live-snapshot.ts'
import { upsertLobbyMessage } from './message.ts'
import { setLobbyRoster, setLobbyStatus } from './mutations.ts'
import { buildOpenLobbyRenderPayload } from './render.ts'
import { filterQueueEntriesForLobby, mapLobbySlotsToEntries, normalizeLobbySlots, sameLobbySlots } from './slots.ts'

const RESTORE_ATTEMPTS = 4

type LeaveOpenLobbyForJoinResult =
  | { ok: true; transferredFrom: { lobbyId: string; mode: GameMode } }
  | { ok: false; error: string }

export async function leaveOpenLobbyForLobbyJoin(
  kv: KVNamespace,
  token: string | undefined,
  lobby: LobbyState,
  movingPlayerIds: string[],
  targetMode: GameMode,
  options?: LobbySessionProjectionOptions,
): Promise<LeaveOpenLobbyForJoinResult> {
  const currentLobby = lobby
  if (currentLobby.status !== 'open') return { ok: false, error: 'You are already in a live match.' }

  const uniqueMovingPlayerIds = [
    ...new Set(movingPlayerIds.filter(playerId => currentLobby.memberPlayerIds.includes(playerId))),
  ]
  if (uniqueMovingPlayerIds.length === 0) {
    return { ok: true, transferredFrom: { lobbyId: currentLobby.id, mode: currentLobby.mode } }
  }

  const movingPlayerIdSet = new Set(uniqueMovingPlayerIds)
  const remainingMemberIds = currentLobby.memberPlayerIds.filter(playerId => !movingPlayerIdSet.has(playerId))
  if (movingPlayerIdSet.has(currentLobby.hostId) && remainingMemberIds.length > 0) {
    return {
      ok: false,
      error:
        uniqueMovingPlayerIds.length === 1 && uniqueMovingPlayerIds[0] === currentLobby.hostId
          ? 'You are hosting another open lobby with other players. Cancel it first.'
          : `<@${currentLobby.hostId}> is hosting another open lobby with other players. Cancel it first.`,
    }
  }

  void targetMode
  const sourceLobbyQueueEntries = filterQueueEntriesForLobby(
    currentLobby,
    options?.queueEntries ? [...options.queueEntries] : [],
  )

  if (remainingMemberIds.length === 0) {
    const cancelledLobby = (await setLobbyStatus(kv, currentLobby.id, 'cancelled', currentLobby, {
      ...options,
      queueEntries: sourceLobbyQueueEntries,
    })) ?? { ...currentLobby, status: 'cancelled' as const }
    if (token) {
      try {
        await upsertLobbyMessage(
          kv,
          token,
          cancelledLobby,
          {
            embeds: [
              lobbyCancelledEmbed(
                currentLobby.mode,
                buildCancelledLobbyParticipants(currentLobby, sourceLobbyQueueEntries),
                'cancel',
                undefined,
                currentLobby.draftConfig.leaderDataVersion,
                currentLobby.draftConfig.redDeath,
                undefined,
                currentLobby.draftConfig.civBlitz,
              ),
            ],
            components: [],
          },
          options,
        )
      } catch (error) {
        console.error(`Failed to update cancelled transfer source lobby ${currentLobby.id}:`, error)
      }
    }

    return {
      ok: true,
      transferredFrom: {
        lobbyId: currentLobby.id,
        mode: currentLobby.mode,
      },
    }
  }

  const changedAt = Date.now()
  const previewLobby = { ...currentLobby, memberPlayerIds: remainingMemberIds }
  let nextSlots = normalizeLobbySlots(
    currentLobby.mode,
    currentLobby.slots.map(playerId => (playerId != null && movingPlayerIdSet.has(playerId) ? null : playerId)),
    filterQueueEntriesForLobby(previewLobby, sourceLobbyQueueEntries),
  )
  if (
    sameLobbySlots(nextSlots, currentLobby.slots) &&
    remainingMemberIds.length === currentLobby.memberPlayerIds.length
  )
    nextSlots = currentLobby.slots

  const nextPreviewLobby = {
    ...currentLobby,
    memberPlayerIds: remainingMemberIds,
    slots: nextSlots,
  }
  const nextLobbyQueueEntries = filterQueueEntriesForLobby(nextPreviewLobby, sourceLobbyQueueEntries)
  const updatedLobby =
    (await setLobbyRoster(
      kv,
      currentLobby.id,
      {
        memberPlayerIds: remainingMemberIds,
        slots: nextSlots,
        lastActivityAt: changedAt,
        now: changedAt,
      },
      currentLobby,
      {
        ...options,
        queueEntries: nextLobbyQueueEntries,
      },
    )) ?? currentLobby
  await publishOpenLobbyRoster(kv, token, updatedLobby, nextSlots, nextLobbyQueueEntries, options)

  return {
    ok: true,
    transferredFrom: {
      lobbyId: currentLobby.id,
      mode: currentLobby.mode,
    },
  }
}

export async function restoreOpenLobbyTransferSource(
  kv: KVNamespace,
  token: string | undefined,
  source: { lobby: LobbyState; queueEntries: QueueEntry[] },
  movingPlayerIds: string[],
  at: number,
  options: LobbySessionProjectionOptions,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const failed = {
    ok: false as const,
    error: 'Could not restore your previous lobby after the transfer failed. Please refresh and try again.',
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const record = await getSessionRecord(options.sessionNamespace, source.lobby.id)
      const current = record && buildLobbyProjectionFromSessionRecord(record)
      if (!record || current?.status !== 'open') return failed

      const returning = new Set(
        movingPlayerIds.filter(
          playerId => source.lobby.memberPlayerIds.includes(playerId) && !current.memberPlayerIds.includes(playerId),
        ),
      )
      if (returning.size === 0) return { ok: true }

      const memberPlayerIds = [...new Set([...source.lobby.memberPlayerIds, ...current.memberPlayerIds])].filter(
        playerId => returning.has(playerId) || current.memberPlayerIds.includes(playerId),
      )
      const slots = [...current.slots]
      for (const [slot, playerId] of source.lobby.slots.entries()) {
        if (!playerId || !returning.has(playerId)) continue
        const freeSlot = slots[slot] === null ? slot : slots.indexOf(null)
        if (freeSlot >= 0) slots[freeSlot] = playerId
      }
      const returningEntries = source.queueEntries.filter(entry => returning.has(entry.playerId))
      const restored =
        (await setLobbyRoster(
          kv,
          current.id,
          { memberPlayerIds, slots, lastActivityAt: Math.max(current.lastActivityAt, at), now: Date.now() },
          current,
          { ...options, queueEntries: returningEntries },
        )) ?? current
      const queueEntries = filterQueueEntriesForLobby(restored, [
        ...buildSessionRosterQueueEntries(record),
        ...returningEntries,
      ])
      await publishOpenLobbyRoster(kv, token, restored, slots, queueEntries, options)
      return { ok: true }
    } catch (error) {
      if (isSessionVersionStaleError(error) && attempt < RESTORE_ATTEMPTS) continue
      console.error(`Failed to restore transfer source lobby ${source.lobby.id}:`, error)
      return failed
    }
  }
}

export function isSessionVersionStaleError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Session version is stale')
}

async function publishOpenLobbyRoster(
  kv: KVNamespace,
  token: string | undefined,
  lobby: LobbyState,
  slots: (string | null)[],
  queueEntries: QueueEntry[],
  options: LobbySessionProjectionOptions | undefined,
): Promise<void> {
  try {
    await syncLobbyDerivedState(options?.db ?? null, kv, lobby, { queueEntries, slots })
    if (!token) return
    const renderPayload = await buildOpenLobbyRenderPayload(kv, lobby, mapLobbySlotsToEntries(slots, queueEntries))
    await upsertLobbyMessage(
      kv,
      token,
      lobby,
      { embeds: renderPayload.embeds, components: renderPayload.components },
      options,
    )
  } catch (error) {
    console.error(`Failed to update transfer source lobby ${lobby.id}:`, error)
  }
}

export function buildCancelledLobbyParticipants(
  lobby: { mode: GameMode; slots: (string | null)[] },
  entries: QueueEntry[],
) {
  const entryByPlayerId = new Map(entries.map(entry => [entry.playerId, entry]))
  return lobby.slots
    .map((playerId, slot) => {
      if (!playerId) return null
      const entry = entryByPlayerId.get(playerId)
      return {
        playerId,
        team: slotToTeamIndex(lobby.mode, slot, lobby.slots.length),
        civId: null,
        placement: null,
        ratingBeforeMu: null,
        ratingBeforeSigma: null,
        ratingAfterMu: null,
        ratingAfterSigma: null,
        displayName: entry?.displayName,
      }
    })
    .filter((participant): participant is NonNullable<typeof participant> => participant != null)
}
