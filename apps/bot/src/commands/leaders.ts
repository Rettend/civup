import type { LeadersModeFilter } from '../embeds/player-leaders.ts'
import type { SeasonSelection } from '../services/season/selection.ts'
import { Autocomplete, Command, Option } from 'discord-hono'
import { createDb } from '@civup/db'
import { GAME_MODE_CHOICES, LEADERBOARD_MODES, parseGameMode, toLeaderboardMode } from '@civup/game'
import { playerLeadersEmbed } from '../embeds/player-leaders.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { syncPlayerProfileFromDiscord } from '../services/player/profile.ts'
import { getPlayerStatsRankProfile } from '../services/player/rank.ts'
import { getRankedRoleConfig } from '../services/ranked/roles.ts'
import { resDeferGeneralCommandResponse } from '../services/response/general.ts'
import {
  parseSeasonSelection,
  resolveSeasonSelection,
  seasonAutocompleteChoices,
} from '../services/season/selection.ts'
import { getSeasonSnapshotRoleMappings } from '../services/season/snapshot-roles.ts'
import { factory } from '../setup.ts'

interface Var {
  player?: string
  mode?: string
  season?: string
}

export const command_leaders = factory.autocomplete<Var>(
  new Command('leaders', 'View player leader stats').options(
    new Option('player', 'Player to look up (defaults to you)', 'User'),
    new Option('mode', 'Filter by game mode').choices(...GAME_MODE_CHOICES),
    new Option('season', 'Choose a season').autocomplete(),
  ),
  async c => {
    const input = typeof c.focused?.value === 'string' ? c.focused.value : ''
    return c.resAutocomplete(
      new Autocomplete(input).choices(...(await seasonAutocompleteChoices(createDb(c.env.DB), input))),
    )
  },
  c => {
    const guildId = c.interaction.guild_id
    const targetId = c.var.player ?? c.interaction.member?.user?.id ?? c.interaction.user?.id
    const mode = (parseGameMode(c.var.mode) ?? 'all') as LeadersModeFilter
    const isDefaultSelfLookup = !c.var.player && !c.var.mode && !c.var.season
    let season: SeasonSelection
    try {
      season = parseSeasonSelection(c.var.season)
    } catch (error) {
      return c.res(error instanceof Error ? error.message : 'Choose a season.')
    }

    if (!targetId) return c.res('Could not identify the player.')

    return resDeferGeneralCommandResponse(
      c,
      async c => {
        const db = createDb(c.env.DB)
        const kv = getKvStore(c.env)
        const selected = await resolveSeasonSelection(db, season)
        const historical = selected.season != null && !selected.season.active
        c.executionCtx.waitUntil(
          (async () => {
            try {
              await syncPlayerProfileFromDiscord(db, c.env.DISCORD_TOKEN, targetId)
            } catch (error) {
              console.error(`Failed to sync player profile for ${targetId}:`, error)
            }
          })(),
        )

        const rankProfile =
          guildId &&
          !historical &&
          (selected.ratingSeason?.ratingSystem === 'legacy' || (selected.ratingSeason?.publicReadsEnabled ?? true))
            ? await getPlayerStatsRankProfile(db, kv, guildId, targetId)
            : null
        const visibleModes =
          mode === 'all'
            ? LEADERBOARD_MODES
            : (() => {
                const leaderboardMode = toLeaderboardMode(mode)
                return leaderboardMode ? ([leaderboardMode] as const) : LEADERBOARD_MODES
              })()

        const historicalMapping =
          historical && guildId && selected.season
            ? (await getSeasonSnapshotRoleMappings(kv, guildId)).bySeasonId[selected.season.id]
            : undefined
        const embed = await playerLeadersEmbed(db, targetId, mode, {
          unrankedRoleId: historical && guildId ? (await getRankedRoleConfig(kv, guildId)).unrankedRoleId : undefined,
          kv,
          historicalRoleIds: historicalMapping?.roles,
          historicalRoleLabels: historicalMapping?.labels,
          rankProfile: rankProfile?.rankProfile ?? null,
          ratingRows: rankProfile?.ratingRows,
          visibleModes,
          season,
        })
        return { embeds: [embed] }
      },
      {
        ephemeral: isDefaultSelfLookup,
      },
    )
  },
)
