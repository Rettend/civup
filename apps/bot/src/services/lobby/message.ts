import type { LobbySessionProjectionOptions } from './mutations.ts'
import type { LobbyState } from './types.ts'
import { createChannelMessage, editChannelMessage, isDiscordApiError } from '../discord/index.ts'
import { matchVoiceLinksForMessage, withMatchVoiceLinks } from '../match-voice/index.ts'
import { setLobbyMessage } from './mutations.ts'

interface LobbyRenderPayload {
  embeds: unknown[]
  components?: unknown
}

/**
 * Update the tracked lobby message. If it was deleted, recreate it and rebind KV message ID.
 */
export async function upsertLobbyMessage(
  kv: KVNamespace,
  token: string,
  lobby: LobbyState,
  payload: LobbyRenderPayload,
  options?: LobbySessionProjectionOptions,
): Promise<LobbyState> {
  if (!lobby.channelId) return lobby
  const embeds = withMatchVoiceLinks(payload.embeds, await matchVoiceLinksForMessage(kv, lobby))
  if (lobby.messageId) {
    try {
      await editChannelMessage(token, lobby.channelId, lobby.messageId, {
        content: null,
        embeds,
        components: payload.components,
        allowed_mentions: { parse: [] },
      })
      return lobby
    } catch (error) {
      if (!isDiscordApiError(error, 404)) throw error
    }
  }
  const created = await createChannelMessage(token, lobby.channelId, {
    embeds,
    components: payload.components,
    allowed_mentions: { parse: [] },
  })

  const updated = await setLobbyMessage(kv, lobby.id, lobby.channelId, created.id, options)
  return (
    updated ?? {
      ...lobby,
      messageId: created.id,
      updatedAt: Date.now(),
    }
  )
}

/** Create a fresh message for the lobby and rebind the stored message ID. */
export async function repostLobbyMessage(
  kv: KVNamespace,
  token: string,
  lobby: LobbyState,
  payload: LobbyRenderPayload,
  options?: LobbySessionProjectionOptions,
): Promise<{ lobby: LobbyState; previousMessageId: string | null }> {
  const previousMessageId = lobby.messageId
  if (!lobby.channelId) return { lobby, previousMessageId }
  const created = await createChannelMessage(token, lobby.channelId, {
    embeds: withMatchVoiceLinks(payload.embeds, await matchVoiceLinksForMessage(kv, lobby)),
    components: payload.components,
    allowed_mentions: { parse: [] },
  })

  const updated = await setLobbyMessage(kv, lobby.id, lobby.channelId, created.id, options)
  return {
    previousMessageId,
    lobby: updated ?? {
      ...lobby,
      messageId: created.id,
      updatedAt: Date.now(),
    },
  }
}
