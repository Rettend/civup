import type { RankGraphScope } from '../services/player/rank-graph.ts'
import type { SeasonSelection } from '../services/season/selection.ts'
import type { Database } from '@civup/db'
import { Autocomplete, Command, Option } from 'discord-hono'
import { createDb } from '@civup/db'
import { DISCORD_EPHEMERAL_MESSAGE_FLAG } from '../constants/discord.ts'
import { ephemeralResponseEmbed } from '../embeds/response.ts'
import {
  createChannelMessageWithFiles,
  createInteractionFollowupMessage,
  editOriginalInteractionResponseWithFiles,
} from '../services/discord/index.ts'
import { loadAvatarDataUris } from '../services/image/avatar.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { upsertPlayerProfile } from '../services/player/profile.ts'
import {
  buildRankGraphImageData,
  buildRankGraphModeImageData,
  parseRankGraphScope,
  RankGraphError,
  renderRankGraphPng,
} from '../services/player/rank-graph.ts'
import { sendTransientEphemeralResponse } from '../services/response/ephemeral.ts'
import { parseSeasonSelection, seasonAutocompleteChoices, SeasonSelectionError } from '../services/season/selection.ts'
import { getSystemChannel } from '../services/system/channels.ts'
import { factory } from '../setup.ts'
import { getIdentityByUserId } from './identity.ts'

interface Var {
  player?: string
  mode?: string
  games?: string
  season?: string
}

interface RankCommandImage {
  scope: RankGraphScope
  filename: string
  data: Uint8Array
}

type RankCommandResult = { content: string } | { images: RankCommandImage[] }

export const RANK_GRAPH_MODE_CHOICES = [
  { name: 'All', value: 'all' },
  { name: 'Duel', value: 'duel' },
  { name: 'Duo', value: 'duo' },
  { name: 'Squad', value: 'squad' },
  { name: 'FFA', value: 'ffa' },
] as const

export const RANK_GRAPH_GAME_CHOICES = [
  { name: 'Last 20', value: '20' },
  { name: 'Last 50', value: '50' },
  { name: 'Last 100', value: '100' },
  { name: 'Last 200', value: '200' },
] as const

const DEFAULT_RANK_GRAPH_GAMES = 20

export const command_rank = factory.autocomplete<Var>(
  new Command('rank', 'View ranked rating history').options(
    new Option('player', 'Player to look up (defaults to you)', 'User'),
    new Option('mode', 'Game mode').choices(...RANK_GRAPH_MODE_CHOICES),
    new Option('games', 'X-axis window').choices(...RANK_GRAPH_GAME_CHOICES),
    new Option('season', 'Choose a season').autocomplete(),
  ),
  async c => {
    const input = typeof c.focused?.value === 'string' ? c.focused.value : ''
    return c.resAutocomplete(
      new Autocomplete(input).choices(...(await seasonAutocompleteChoices(createDb(c.env.DB), input, false))),
    )
  },
  async c => {
    const guildId = c.interaction.guild_id
    const requesterId = c.interaction.member?.user?.id ?? c.interaction.user?.id
    const targetId = c.var.player ?? requesterId
    const requestedScope = c.var.mode === 'all' ? 'overall' : parseRankGraphScope(c.var.mode)
    const scope = requestedScope ?? 'overall'
    const gameLimit = parseRankGraphGameLimit(c.var.games)
    const isSelfLookup = !!requesterId && targetId === requesterId
    let season: SeasonSelection
    try {
      season = parseSeasonSelection(c.var.season, false)
    } catch (error) {
      return c.res(error instanceof Error ? error.message : 'Choose a season.')
    }

    if (!guildId) return c.res('This command can only be used in a server.')
    if (!targetId) return c.res('Could not identify the player.')
    if (c.var.mode && !requestedScope) return c.res('Pick a rank mode.')
    if (c.var.games && gameLimit == null) return c.res('Pick a game window.')

    const kv = getKvStore(c.env)
    const commandsChannelId = await getSystemChannel(kv, 'commands')
    const interactionChannelId = c.interaction.channel?.id ?? c.interaction.channel_id ?? null
    const shouldRedirect =
      !isSelfLookup && !!commandsChannelId && !!interactionChannelId && interactionChannelId !== commandsChannelId
    const responder = isSelfLookup || shouldRedirect ? c.flags('EPHEMERAL') : c

    return responder.resDefer(async c => {
      const db = createDb(c.env.DB)
      const identity = getIdentityByUserId(c, targetId)
      if (identity) {
        await upsertPlayerProfile(db, {
          playerId: identity.userId,
          displayName: identity.displayName,
          avatarUrl: identity.avatarUrl,
        })
      }

      const result = await buildRankCommandImages(db, kv, guildId, targetId, {
        scope,
        gameLimit: gameLimit ?? DEFAULT_RANK_GRAPH_GAMES,
        season,
        discordToken: c.env.DISCORD_TOKEN,
      })
      if ('content' in result) {
        await c.followup({ content: result.content, allowed_mentions: { parse: [] } })
        return
      }

      const files = result.images.map(({ filename, data }) => ({ filename, data, contentType: 'image/png' }))
      try {
        if (shouldRedirect && commandsChannelId) {
          await createChannelMessageWithFiles({
            token: c.env.DISCORD_TOKEN,
            channelId: commandsChannelId,
            files,
          })
        } else {
          await editOriginalInteractionResponseWithFiles({
            applicationId: c.env.DISCORD_APPLICATION_ID,
            interactionToken: c.interaction.token,
            files,
          })
        }
      } catch (error) {
        console.error('Failed to send rank graphs:', { guildId, targetId, scope, shouldRedirect }, error)
        const payload = {
          embeds: [ephemeralResponseEmbed('Couldn’t send rank graphs.', 'error')],
          allowed_mentions: { parse: [] },
        }
        try {
          if (shouldRedirect || isSelfLookup) {
            await c.followup(payload)
          } else {
            // Clear an unanswered public defer before sending a private error.
            await c.followup()
            await createInteractionFollowupMessage({
              applicationId: c.env.DISCORD_APPLICATION_ID,
              interactionToken: c.interaction.token,
              payload: { ...payload, flags: DISCORD_EPHEMERAL_MESSAGE_FLAG },
            })
          }
        } catch (feedbackError) {
          console.error('Failed to send rank graph error:', { guildId, targetId }, feedbackError)
        }
        return
      }
      if (shouldRedirect && commandsChannelId)
        await sendTransientEphemeralResponse(c, `Posted in <#${commandsChannelId}>.`, 'info')
    })
  },
)

export async function buildRankCommandImages(
  db: Database,
  kv: KVNamespace,
  guildId: string,
  playerId: string,
  options: {
    scope: RankGraphScope
    gameLimit: number
    season?: SeasonSelection
    discordToken?: string | null
  },
): Promise<RankCommandResult> {
  try {
    const data =
      options.scope === 'overall'
        ? await buildRankGraphModeImageData(db, kv, guildId, playerId, options)
        : [await buildRankGraphImageData(db, kv, guildId, playerId, options)]
    if (options.scope === 'overall' && data.length === 0) return { content: 'Not enough games in this season.' }
    if (data.every(graph => graph.player.points.length === 0))
      return { content: 'No ranked games found for this view.' }

    const avatars = await loadAvatarDataUris(data.map(graph => graph.player))
    const images: RankCommandImage[] = []
    for (const graph of data) {
      images.push({
        scope: graph.scope,
        filename: `rank-${graph.scope}-${graph.gameLimit}.png`,
        data: await renderRankGraphPng(graph, avatars),
      })
    }
    return { images }
  } catch (error) {
    if (error instanceof RankGraphError || error instanceof SeasonSelectionError) return { content: error.message }
    console.error('Failed to build rank graphs:', { guildId, playerId, ...options }, error)
    return { content: 'Could not load rating history.' }
  }
}

function parseRankGraphGameLimit(value: string | null | undefined): number | null {
  if (value == null || value.trim().length === 0) return DEFAULT_RANK_GRAPH_GAMES
  const normalized = Number(value)
  if (!Number.isFinite(normalized)) return null
  const rounded = Math.round(normalized)
  return RANK_GRAPH_GAME_CHOICES.some(choice => choice.value === String(rounded)) ? rounded : null
}
