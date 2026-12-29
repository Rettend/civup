import type { PlayerHistoryModeFilter } from '../embeds/player-history.ts'
import type { DiscordMessagePayload } from '../services/discord/index.ts'
import type { SeasonSelection } from '../services/season/selection.ts'
import type { Database } from '@civup/db'
import { Autocomplete, Command, Option } from 'discord-hono'
import { createDb } from '@civup/db'
import { GAME_MODE_CHOICES, parseGameMode } from '@civup/game'
import { playerHistoryPageEmbed } from '../embeds/player-history.ts'
import { upsertPlayerProfiles } from '../services/player/profile.ts'
import { resDeferGeneralCommandResponse } from '../services/response/general.ts'
import { paginationComponents } from '../services/response/pagination.ts'
import { parseSeasonSelection, seasonAutocompleteChoices } from '../services/season/selection.ts'
import { factory } from '../setup.ts'
import { getIdentityByUserId } from './identity.ts'

const HISTORY_PAGINATION_NAMESPACE = 'history'
const COMPACT_ID_PREFIX = '~'

interface Var {
  player?: string
  mode?: string
  teammate?: string
  opponent?: string
  season?: string
}

export interface PlayerHistoryCommandOptions {
  pageIndex?: number
  season?: SeasonSelection
  teammateId?: string
  opponentId?: string
}

export interface PlayerHistoryPaginationState {
  playerId: string
  mode: PlayerHistoryModeFilter
  season: SeasonSelection
  teammateId?: string
  opponentId?: string
}

export const command_history = factory.autocomplete<Var>(
  new Command('history', 'Show recent match history').options(
    new Option('player', 'Player to look up (defaults to you)', 'User'),
    new Option('mode', 'Filter by game mode').choices(...GAME_MODE_CHOICES),
    new Option('teammate', 'Show matches with this player as a teammate', 'User'),
    new Option('opponent', 'Show matches against this player', 'User'),
    new Option('season', 'Choose a season').autocomplete(),
  ),
  async c => {
    const input = typeof c.focused?.value === 'string' ? c.focused.value : ''
    const choices = await seasonAutocompleteChoices(createDb(c.env.DB), input)
    return c.resAutocomplete(new Autocomplete(input).choices(...choices))
  },
  c => {
    const targetId = c.var.player ?? c.interaction.member?.user?.id ?? c.interaction.user?.id
    const mode = (parseGameMode(c.var.mode) ?? 'all') as PlayerHistoryModeFilter
    const teammateId = c.var.teammate || undefined
    const opponentId = c.var.opponent || undefined
    const isDefaultSelfLookup = !c.var.player && !c.var.mode && !c.var.season && !teammateId && !opponentId
    let season: SeasonSelection
    try {
      season = parseSeasonSelection(c.var.season)
    } catch (error) {
      return c.res(error instanceof Error ? error.message : 'Choose a season.')
    }

    if (!targetId) return c.res('Could not identify the player.')
    const playerIds = [targetId, teammateId, opponentId].filter((id): id is string => id != null)
    if (new Set(playerIds).size !== playerIds.length) return c.res('Choose each player only once.')

    return resDeferGeneralCommandResponse(
      c,
      async c => {
        const db = createDb(c.env.DB)
        const identities = playerIds.flatMap(playerId => getIdentityByUserId(c, playerId) ?? [])
        if (identities.length > 0) {
          await upsertPlayerProfiles(
            db,
            identities.map(identity => ({
              playerId: identity.userId,
              displayName: identity.displayName,
              avatarUrl: identity.avatarUrl,
            })),
          )
        }
        return buildPlayerHistoryCommandPayload(db, targetId, mode, { season, teammateId, opponentId })
      },
      {
        ephemeral: isDefaultSelfLookup,
      },
    )
  },
)

export async function buildPlayerHistoryCommandPayload(
  db: Database,
  playerId: string,
  mode: PlayerHistoryModeFilter,
  options: PlayerHistoryCommandOptions = {},
): Promise<DiscordMessagePayload> {
  const season = options.season ?? 'current'
  const page = await playerHistoryPageEmbed(db, playerId, mode, {
    pageIndex: options.pageIndex,
    season,
    withIds: options.teammateId ? [options.teammateId] : [],
    againstIds: options.opponentId ? [options.opponentId] : [],
  })
  return {
    embeds: [page.embed],
    components: paginationComponents({
      namespace: HISTORY_PAGINATION_NAMESPACE,
      pageIndex: page.pageIndex,
      pageCount: page.pageCount,
      args: playerHistoryPaginationArgs({
        playerId,
        mode,
        season,
        teammateId: options.teammateId,
        opponentId: options.opponentId,
      }),
    }),
    allowed_mentions: { parse: [] },
  }
}

export function isPlayerHistoryPaginationNamespace(value: string): boolean {
  return value === HISTORY_PAGINATION_NAMESPACE
}

export function parsePlayerHistoryMode(value: string | undefined): PlayerHistoryModeFilter | null {
  if (value === 'all') return 'all'
  return parseGameMode(value)
}

export function playerHistoryPaginationArgs(state: PlayerHistoryPaginationState): string[] {
  const args = [
    encodePlayerId(state.playerId),
    state.mode,
    state.season === 'current' ? '' : String(state.season),
    state.teammateId ? encodePlayerId(state.teammateId) : '',
    state.opponentId ? encodePlayerId(state.opponentId) : '',
  ]
  while (args.length > 2 && args.at(-1) === '') args.pop()
  return args
}

export function parsePlayerHistoryPaginationArgs(args: readonly string[]): PlayerHistoryPaginationState | null {
  const [playerRaw, modeRaw, seasonRaw, teammateRaw, opponentRaw] = args
  const playerId = decodePlayerId(playerRaw)
  const mode = parsePlayerHistoryMode(modeRaw)
  if (!playerId || !mode) return null
  let season: SeasonSelection
  try {
    season = parseSeasonSelection(seasonRaw)
  } catch {
    return null
  }
  const teammateId = teammateRaw ? decodePlayerId(teammateRaw) : undefined
  const opponentId = opponentRaw ? decodePlayerId(opponentRaw) : undefined
  if (teammateId === null || opponentId === null) return null
  return { playerId, mode, season, teammateId, opponentId }
}

function encodePlayerId(playerId: string): string {
  if (!/^[1-9]\d{0,19}$/.test(playerId)) return playerId
  return `${COMPACT_ID_PREFIX}${BigInt(playerId).toString(36)}`
}

function decodePlayerId(value: string | undefined): string | null {
  if (!value) return null
  if (!value.startsWith(COMPACT_ID_PREFIX)) return value
  const digits = value.slice(COMPACT_ID_PREFIX.length)
  if (!/^[0-9a-z]{1,13}$/.test(digits)) return null
  let result = 0n
  for (const digit of digits) result = result * 36n + BigInt(Number.parseInt(digit, 36))
  return result.toString()
}
