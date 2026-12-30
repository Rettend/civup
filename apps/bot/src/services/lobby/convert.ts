import type { LobbySessionProjectionOptions } from './mutations.ts'
import { GAME_MODES } from '@civup/game'
import { createChannelMessage } from '../discord/index.ts'
import { getOpenSessionLobbyProjectionsByMode } from '../session/index.ts'
import { setLobbyDraftConfig } from './mutations.ts'

export const RANKED_LOBBY_CONVERTED_NOTE = 'The season has ended, so this lobby is now unranked.'

export interface ConvertedLobbies {
  converted: number
  failed: number
}

/**
 * Turns every waiting ranked lobby into a normal game. Lobbies keep their players, settings and rank limits.
 * Safe to run again: lobbies that are already normal are left alone, so a crash can simply retry.
 */
export async function convertOpenRankedLobbiesToNormal(
  kv: KVNamespace,
  token: string | undefined,
  options: LobbySessionProjectionOptions & { db: NonNullable<LobbySessionProjectionOptions['db']> },
): Promise<ConvertedLobbies> {
  const lobbies = (
    await Promise.all(
      GAME_MODES.map(mode => getOpenSessionLobbyProjectionsByMode(options.db, mode, { includeStale: true })),
    )
  ).flat()
  let converted = 0
  let failed = 0
  for (const lobby of lobbies) {
    const agreement = lobby.draftConfig.gameSettings
    if (lobby.status !== 'open' || agreement?.playType !== 'ranked') continue
    try {
      const updated = await setLobbyDraftConfig(
        kv,
        lobby.id,
        {
          ...lobby.draftConfig,
          gameSettings: { ...agreement, playType: 'normal', revision: agreement.revision + 1 },
        },
        lobby,
        options,
      )
      if (!updated) throw new Error(`Lobby ${lobby.id} could not be updated`)
      converted += 1
      if (token && lobby.channelId) {
        await createChannelMessage(token, lobby.channelId, {
          content: RANKED_LOBBY_CONVERTED_NOTE,
          allowed_mentions: { parse: [] },
        }).catch(error => console.error(`Failed to post the season-end note in lobby ${lobby.id}:`, error))
      }
    } catch (error) {
      failed += 1
      console.error(`Failed to convert ranked lobby ${lobby.id} to a normal game; it will be retried:`, error)
    }
  }
  return { converted, failed }
}
