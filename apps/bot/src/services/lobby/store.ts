import type { LobbyState } from './types.ts'
import { kvMput } from '../kv/batch.ts'
import { channelIndexKey, hostKey, idKey, LOBBY_TTL, modeIndexKey } from './keys.ts'
import { parseLobbyState } from './normalize.ts'

interface LobbyStoreEntry {
  key: string
  value: string
  expirationTtl: number
}

export async function getLobbyById(kv: KVNamespace, lobbyId: string): Promise<LobbyState | null> {
  const raw = await kv.get(idKey(lobbyId), 'json')
  return parseLobbyState(raw)
}

function isCurrentLobbyStatus(status: LobbyState['status']): boolean {
  return status === 'open' || status === 'drafting' || status === 'active'
}

export async function putLobby(kv: KVNamespace, lobby: LobbyState): Promise<void> {
  await putLobbyEntries(kv, lobby)
}

export async function putLobbyEntries(
  kv: KVNamespace,
  lobby: LobbyState,
  additionalEntries: LobbyStoreEntry[] = [],
): Promise<void> {
  const entries: LobbyStoreEntry[] = [
    {
      key: idKey(lobby.id),
      value: JSON.stringify(lobby),
      expirationTtl: LOBBY_TTL,
    },
  ]
  entries.push(...buildLobbyProjectionEntries(lobby))
  entries.push(...additionalEntries)
  await kvMput(kv, entries)
}

function buildLobbyProjectionEntries(lobby: LobbyState): LobbyStoreEntry[] {
  const entries: LobbyStoreEntry[] = [
    {
      key: modeIndexKey(lobby.mode, lobby.id),
      value: String(lobby.revision),
      expirationTtl: LOBBY_TTL,
    },
  ]
  if (lobby.channelId)
    entries.push({
      key: channelIndexKey(lobby.channelId, lobby.id),
      value: String(lobby.revision),
      expirationTtl: LOBBY_TTL,
    })

  if (isCurrentLobbyStatus(lobby.status)) {
    entries.push({
      key: hostKey(lobby.hostId),
      value: lobby.id,
      expirationTtl: LOBBY_TTL,
    })
  }

  return entries
}
