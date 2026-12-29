import type { StatsModeFilter } from '../embeds/player-card.ts'
import type { SeasonSelection } from '../services/season/selection.ts'
import type { InteractionIdentityContext } from './identity.ts'
import { Autocomplete, Command, Option } from 'discord-hono'
import { createDb } from '@civup/db'
import {
  GAME_MODE_CHOICES,
  getLeaders,
  LEADERBOARD_MODES,
  parseGameMode,
  searchLeaders,
  toLeaderboardMode,
} from '@civup/game'
import { truncateAutocompleteName } from '../embeds/format.ts'
import { headToHeadEmbed } from '../embeds/head-to-head.ts'
import { leaderStatsEmbed } from '../embeds/leader-card.ts'
import { playerCardEmbed } from '../embeds/player-card.ts'
import { teamCardEmbed } from '../embeds/team-card.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { upsertPlayerProfiles } from '../services/player/profile.ts'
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
import { getIdentityByUserId } from './identity.ts'

interface Var {
  player?: string
  leader?: string
  mode?: string
  season?: string
  teammate1?: string
  teammate2?: string
  teammate3?: string
  teammate4?: string
  teammate5?: string
  opponent1?: string
  opponent2?: string
  opponent3?: string
}

const LIVE_LEADER_ID_SET = new Set(getLeaders('live').map(leader => leader.id))
const BETA_LEADER_ID_SET = new Set(getLeaders('beta').map(leader => leader.id))

export const command_stats = factory.autocomplete<Var>(
  new Command('stats', 'View player or leader stats').options(
    new Option('player', 'Player to look up (defaults to you)', 'User'),
    new Option('leader', 'Leader to look up').autocomplete(),
    new Option('mode', 'Filter by game mode').choices(...GAME_MODE_CHOICES),
    new Option('season', 'Choose a season').autocomplete(),
    new Option('teammate1', 'First teammate for lineup stats', 'User'),
    new Option('teammate2', 'Second teammate for lineup stats', 'User'),
    new Option('teammate3', 'Third teammate for lineup stats', 'User'),
    new Option('teammate4', 'Fourth teammate for lineup stats', 'User'),
    new Option('teammate5', 'Fifth teammate for lineup stats', 'User'),
    new Option('opponent1', 'Show matches against this player', 'User'),
    new Option('opponent2', 'Show matches against this player', 'User'),
    new Option('opponent3', 'Show matches against this player', 'User'),
  ),
  async c => {
    const input = typeof c.focused?.value === 'string' ? c.focused.value : ''
    const choices =
      c.focused?.name === 'season'
        ? await seasonAutocompleteChoices(createDb(c.env.DB), input)
        : buildLeaderAutocompleteChoices(input)
    return c.resAutocomplete(new Autocomplete(input).choices(...choices))
  },
  c => {
    const guildId = c.interaction.guild_id
    const leaderId = c.var.leader ? resolveLeaderInput(c.var.leader) : null
    const targetId = c.var.player ?? c.interaction.member?.user?.id ?? c.interaction.user?.id
    const teammateIds = [c.var.teammate1, c.var.teammate2, c.var.teammate3, c.var.teammate4, c.var.teammate5].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    )
    const opponentIds = [c.var.opponent1, c.var.opponent2, c.var.opponent3].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    )
    const mode = (parseGameMode(c.var.mode) ?? 'all') as StatsModeFilter
    const isDefaultSelfLookup =
      !c.var.player &&
      !c.var.leader &&
      !c.var.mode &&
      !c.var.season &&
      teammateIds.length === 0 &&
      opponentIds.length === 0
    let season: SeasonSelection
    try {
      season = parseSeasonSelection(c.var.season)
    } catch (error) {
      return c.res(error instanceof Error ? error.message : 'Choose a season.')
    }

    if (c.var.leader && !leaderId) return c.res('Choose a leader from the autocomplete suggestions.')

    if (opponentIds.length > 0) {
      if (!targetId) return c.res('Could not identify the player.')
      const lineupIds = [targetId, ...teammateIds, ...opponentIds]
      if (new Set(lineupIds).size !== lineupIds.length) return c.res('Choose each player only once.')
      return resDeferGeneralCommandResponse(c, async c => {
        const db = createDb(c.env.DB)
        await upsertCommandPlayerProfiles(c, db, lineupIds)
        const embed = await headToHeadEmbed(db, {
          playerId: targetId,
          withIds: teammateIds,
          againstIds: opponentIds,
          mode,
          season,
          leaderId: leaderId ?? undefined,
        })
        return { embeds: [embed] }
      })
    }
    if (leaderId && (c.var.player || teammateIds.length > 0))
      return c.res('Use either leader stats or player/team stats.')

    if (leaderId) {
      return resDeferGeneralCommandResponse(c, async c => {
        const db = createDb(c.env.DB)
        const embed = await leaderStatsEmbed(db, leaderId, mode, season)
        return { embeds: [embed] }
      })
    }

    if (!targetId) return c.res('Could not identify the player.')
    const playerIds = [targetId, ...teammateIds]
    if (new Set(playerIds).size !== playerIds.length) {
      return c.res('Pick unique players for lineup stats.')
    }

    return resDeferGeneralCommandResponse(
      c,
      async c => {
        const db = createDb(c.env.DB)
        const kv = getKvStore(c.env)
        const selected = await resolveSeasonSelection(db, season)
        const historical = selected.season != null && !selected.season.active
        await upsertCommandPlayerProfiles(c, db, playerIds)

        if (teammateIds.length > 0) {
          const embed = await teamCardEmbed(db, kv, guildId ?? null, playerIds, mode, season)
          return { embeds: [embed] }
        }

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
        const embed = await playerCardEmbed(db, targetId, mode, {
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

async function upsertCommandPlayerProfiles(
  c: InteractionIdentityContext,
  db: ReturnType<typeof createDb>,
  playerIds: readonly string[],
): Promise<void> {
  const identities = new Map(
    playerIds.flatMap(playerId => {
      const identity = getIdentityByUserId(c, playerId)
      return identity ? [[identity.userId, identity] as const] : []
    }),
  )
  await upsertPlayerProfiles(
    db,
    [...identities.values()].map(identity => ({
      playerId: identity.userId,
      displayName: identity.displayName,
      avatarUrl: identity.avatarUrl,
    })),
  )
}

function buildLeaderAutocompleteChoices(query: string): Array<{ name: string; value: string }> {
  const trimmed = query.trim()
  const leaders =
    trimmed.length > 0
      ? [...searchLeaders(trimmed, 'live'), ...searchLeaders(trimmed, 'beta')]
      : [...getLeaders('live'), ...getLeaders('beta')]
  const seen = new Set<string>()
  const choices: Array<{ name: string; value: string }> = []

  for (const leader of leaders) {
    if ((!LIVE_LEADER_ID_SET.has(leader.id) && !BETA_LEADER_ID_SET.has(leader.id)) || seen.has(leader.id)) continue
    seen.add(leader.id)
    choices.push({
      name: truncateAutocompleteName(`${leader.name} - ${leader.civilization}`),
      value: leader.id,
    })
    if (choices.length >= 25) break
  }

  return choices
}

function resolveLeaderInput(input: string): string | null {
  const normalized = input.trim()
  if (LIVE_LEADER_ID_SET.has(normalized) || BETA_LEADER_ID_SET.has(normalized)) return normalized

  const lower = normalized.toLowerCase()
  const exact = getLeaders('live').find(
    leader => leader.name.toLowerCase() === lower || `${leader.name} ${leader.civilization}`.toLowerCase() === lower,
  )
  if (exact) return exact.id
  const betaExact = getLeaders('beta').find(
    leader => leader.name.toLowerCase() === lower || `${leader.name} ${leader.civilization}`.toLowerCase() === lower,
  )
  if (betaExact) return betaExact.id

  const matches = searchLeaders(normalized, 'live').filter(leader => LIVE_LEADER_ID_SET.has(leader.id))
  if (matches.length === 1) return matches[0]!.id
  const betaMatches = searchLeaders(normalized, 'beta').filter(leader => BETA_LEADER_ID_SET.has(leader.id))
  return betaMatches.length === 1 ? betaMatches[0]!.id : null
}
