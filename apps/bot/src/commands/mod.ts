import type { ManualReportedMatchPlayerInput } from '../services/match/index.ts'
import type { MatchVar } from './match/shared'
import type { GameMode, Leader, LeaderDataVersion } from '@civup/game'
import { Autocomplete, Command, Option, SubCommand, SubGroup } from 'discord-hono'
import { createDb } from '@civup/db'
import {
  formatModeLabel,
  GAME_MODE_CHOICES,
  getLeader,
  getLeaders,
  hasBetaLeaderData,
  maxPlayerCount,
  parseGameMode,
  playerCountOptions,
  searchLeaders,
  startPlayerCountOptions,
} from '@civup/game'
import * as m from '@civup/i18n/messages'
import { truncateAutocompleteName } from '../embeds/format.ts'
import { lobbyCancelledEmbed, lobbyComponents, lobbyDraftCompleteEmbed, lobbyResultEmbed } from '../embeds/match'
import { createChannelMessage } from '../services/discord/index.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { markLeaderboardsDirty, markResultLeaderboardsChanged } from '../services/leaderboard/message.ts'
import { buildCancelledLobbyParticipants, filterQueueEntriesForLobby, setLobbyStatus } from '../services/lobby/index.ts'
import { upsertLobbyMessage } from '../services/lobby/message.ts'
import {
  cancelMatchByModerator,
  correctMatchLeadersByModerator,
  createManualReportedMatch,
  createRemapReportedMatch,
  getLeaderDataVersionFromDraftData,
  getMapVoteResultFromDraftData,
  getStoredGameModeContext,
  resolveMatchByModerator,
  substituteMatchPlayerByModerator,
} from '../services/match/index.ts'
import { formatAllowedCounts } from '../services/match/manual.ts'
import { storeMatchMessageMapping } from '../services/match/message.ts'
import { syncReportedMatchDiscordMessages } from '../services/match/report-discord.ts'
import { canUseModCommands, parseRoleIds } from '../services/permissions/index.ts'
import { sendEphemeralResponse, sendTransientEphemeralResponse } from '../services/response/ephemeral.ts'
import { getSessionLobbyProjectionByMatch } from '../services/session/index.ts'
import { getSystemChannel } from '../services/system/channels.ts'
import { isMatchTournamentLinked, refreshTournamentLeaderboard } from '../services/tournament/index.ts'
import { factory } from '../setup'
import { buildFfaPlacementOptions, collectFfaPlacementUserIds, getIdentity, getIdentityByUserId } from './match/shared'

interface ModVar extends MatchVar {
  leader?: string
  reason?: string
  sub?: string
  swap_with?: string
  [key: `player_${number}`]: string | undefined
  [key: `leader_${number}`]: string | undefined
}

const LIVE_LEADER_ID_SET = new Set(getLeaders('live').map(leader => leader.id))
const BETA_LEADER_ID_SET = new Set(getLeaders('beta').map(leader => leader.id))
const MANUAL_MATCH_MAX_PLAYERS = 12
const MANUAL_MATCH_SLOT_NUMBERS = Array.from({ length: MANUAL_MATCH_MAX_PLAYERS }, (_, index) => index + 1)
const STANDARD_MANUAL_MODES = GAME_MODE_CHOICES.flatMap(choice =>
  choice.value === 'ffa'
    ? [
        { name: 'FFA', value: 'ffa' },
        { name: 'FFA Classic', value: 'ffa-classic' },
      ]
    : [choice],
)
const BETA_MODE_SUFFIX = '-beta'
const MANUAL_GAME_MODE_CHOICES = [
  ...STANDARD_MANUAL_MODES,
  ...(hasBetaLeaderData
    ? STANDARD_MANUAL_MODES.map(({ name, value }) => ({ name: `${name} (Beta)`, value: `${value}${BETA_MODE_SUFFIX}` }))
    : []),
]

export const command_mod = factory.autocomplete<ModVar>(
  new Command('mod', 'Moderation commands for match and lobby operations').options(
    new SubGroup('match', 'Match moderation').options(
      new SubCommand('cancel', 'Cancel a match, including completed history').options(
        new Option('match_id', 'Match or lobby ID').required(),
        new Option('reason', 'Optional short reason for cancellation').max_length(140),
      ),
      new SubCommand('resolve', 'Resolve or correct a match result').options(
        new Option('match_id', 'Match ID').required(),
        new Option('winner', 'Winner (1v1/team) or 1st place (FFA)', 'User'),
        ...buildFfaPlacementOptions(),
        new Option('reason', 'Optional short reason for correction').max_length(140),
      ),
      new SubCommand('manual', 'Create a completed match report from players and leaders').options(
        new Option('mode', 'Game mode for the manual report').required().choices(...MANUAL_GAME_MODE_CHOICES),
        ...buildManualReportOptions(),
      ),
      new SubCommand('remap', m.bot_match_remap_description()).options(
        new Option('match_id', m.bot_match_remap_id_description()).required(),
        new Option('winner', m.bot_match_remap_winner_description(), 'User'),
        ...buildFfaPlacementOptions(),
      ),
      new SubCommand('swap', 'Set or swap reported match leaders').options(
        new Option('match_id', 'Match ID').required(),
        new Option('player', 'Participant to correct', 'User').required(),
        new Option('leader', 'Leader to assign').autocomplete(),
        new Option('swap_with', 'Participant to swap leaders with', 'User'),
        new Option('reason', 'Optional short reason for correction').max_length(140),
      ),
      new SubCommand('sub', 'Substitute or swap match players').options(
        new Option('match_id', 'Match ID').required(),
        new Option('player', 'Participant to substitute', 'User').required(),
        new Option('sub', 'Replacement player or participant to swap with', 'User').required(),
        new Option('reason', 'Optional short reason for correction').max_length(140),
      ),
    ),
  ),
  c =>
    c.resAutocomplete(
      new Autocomplete(typeof c.focused?.value === 'string' ? c.focused.value : '').choices(
        ...buildLeaderAutocompleteChoices(typeof c.focused?.value === 'string' ? c.focused.value : ''),
      ),
    ),
  async c => {
    const guildId = c.interaction.guild_id
    const kv = getKvStore(c.env)
    if (!guildId) {
      return c.flags('EPHEMERAL').resDefer(async c => {
        await sendTransientEphemeralResponse(c, 'This command can only be used in a server.', 'error')
      })
    }

    const allowed = await canUseModCommands({
      kv,
      guildId,
      permissions: c.interaction.member?.permissions,
      roles: parseRoleIds(c.interaction.member?.roles),
    })

    if (!allowed) {
      return c.flags('EPHEMERAL').resDefer(async c => {
        await sendTransientEphemeralResponse(
          c,
          'You need Administrator/Manage Server permission or a configured Mod role (`/admin permission add`) for /mod commands.',
          'error',
        )
      })
    }

    switch (c.sub.string) {
      // ── match cancel ────────────────────────────────────
      case 'match cancel': {
        const matchId = c.var.match_id
        const reason = c.var.reason?.trim() ?? null

        if (!matchId) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, 'Please provide a match ID.', 'error')
          })
        }

        return c.flags('EPHEMERAL').resDefer(async c => {
          let cancelledItem: string | null = null
          try {
            const db = createDb(c.env.DB)
            const actorId = c.interaction.member?.user?.id ?? c.interaction.user?.id
            if (!actorId) {
              await sendTransientEphemeralResponse(c, 'Could not identify moderator user.', 'error')
              return
            }

            const directLobby = await getSessionLobbyProjectionByMatch(db, matchId)
            if (directLobby && directLobby.status === 'open' && !directLobby.matchId) {
              const lobbyQueueEntries = filterQueueEntriesForLobby(directLobby, [])
              const cancelledLobby =
                (await setLobbyStatus(kv, directLobby.id, 'cancelled', directLobby, {
                  db,
                  sessionNamespace: c.env.SessionDO,
                  queueEntries: lobbyQueueEntries,
                })) ?? directLobby

              if (cancelledLobby.status === 'cancelled') cancelledItem = `Lobby **${directLobby.id}**`
              await sendTransientEphemeralResponse(c, `Cancelled open lobby **${directLobby.id}**.`, 'success')
              c.executionCtx.waitUntil(
                (async () => {
                  try {
                    await upsertLobbyMessage(
                      kv,
                      c.env.DISCORD_TOKEN,
                      cancelledLobby,
                      {
                        embeds: [
                          lobbyCancelledEmbed(
                            directLobby.mode,
                            buildCancelledLobbyParticipants(directLobby, lobbyQueueEntries),
                            'cancel',
                            { actorId, reason },
                            directLobby.draftConfig.leaderDataVersion,
                            directLobby.draftConfig.redDeath,
                            undefined,
                            directLobby.draftConfig.civBlitz,
                          ),
                        ],
                        components: [],
                      },
                      { db, sessionNamespace: c.env.SessionDO },
                    )
                  } catch (error) {
                    console.error(`Failed to update cancelled embed for lobby ${directLobby.id}:`, error)
                  }
                })(),
              )
              return
            }

            const existingLobby = directLobby?.matchId
              ? directLobby
              : await getSessionLobbyProjectionByMatch(db, matchId)
            const result = await cancelMatchByModerator(
              db,
              kv,
              {
                matchId,
                cancelledAt: Date.now(),
                actorId: c.interaction.member?.user?.id ?? c.interaction.user?.id ?? null,
                reason: 'Match cancelled by a Discord moderator.',
              },
              {
                sessionNamespace: c.env.SessionDO,
                rankedRoleGuildId: existingLobby?.guildId ?? c.interaction.guild_id ?? null,
              },
            )

            if ('error' in result) {
              await sendTransientEphemeralResponse(c, result.error, 'error')
              return
            }

            if (result.match.status === 'cancelled') cancelledItem = `Match **${result.match.id}**`
            const matchContext = getStoredGameModeContext(result.match.gameMode, result.match.draftData)
            if (!matchContext) {
              console.error('Cancelled match has an unsupported game mode', {
                matchId: result.match.id,
                gameMode: result.match.gameMode,
              })
              await sendTransientEphemeralResponse(
                c,
                `Match **${result.match.id}** was cancelled, but its Discord messages could not be updated.`,
                'error',
              )
              return
            }

            const mode = matchContext.mode
            const moderation = { actorId, reason }
            const isTournamentMatch = await isMatchTournamentLinked(db, result.match.id)
            const archiveChannelType = isTournamentMatch ? 'tournament-archive' : 'archive'
            try {
              if (!isTournamentMatch)
                await markResultLeaderboardsChanged(db, kv, `mod-cancel:${result.match.id}`, matchContext, {
                  rebuild: false,
                })
            } catch (error) {
              console.error(`Failed to mark leaderboards dirty after cancelling match ${result.match.id}:`, error)
            }

            const recalculated = result.recalculatedMatchIds.length
            await sendTransientEphemeralResponse(
              c,
              `Cancelled match **${result.match.id}** (was ${result.previousStatus}). Recalculated ${recalculated} completed ${formatModeLabel(mode, mode, { redDeath: matchContext.redDeath, civBlitz: matchContext.civBlitz })} matches.`,
              'success',
            )

            c.executionCtx.waitUntil(
              (async () => {
                try {
                  if (isTournamentMatch) {
                    await refreshTournamentLeaderboard(db, kv, c.env.DISCORD_TOKEN).catch(error => {
                      console.error(
                        `Failed to refresh tournament leaderboard after cancelling match ${result.match.id}:`,
                        error,
                      )
                    })
                  }

                  if (existingLobby) {
                    try {
                      const updatedLobby = await upsertLobbyMessage(
                        kv,
                        c.env.DISCORD_TOKEN,
                        existingLobby,
                        {
                          embeds: [
                            lobbyCancelledEmbed(
                              mode,
                              result.participants,
                              'cancel',
                              moderation,
                              matchContext.leaderDataVersion,
                              existingLobby.draftConfig.redDeath,
                              undefined,
                              existingLobby.draftConfig.civBlitz,
                              matchContext.bbgBetaVersion,
                            ),
                          ],
                          components: [],
                        },
                        { db, sessionNamespace: c.env.SessionDO },
                      )
                      await storeMatchMessageMapping(db, updatedLobby.messageId, result.match.id)
                    } catch (error) {
                      console.error(`Failed to update cancelled embed for match ${result.match.id}:`, error)
                    }
                  }

                  const archiveChannelId =
                    result.previousStatus === 'completed' ? await getSystemChannel(kv, archiveChannelType) : null
                  if (archiveChannelId) {
                    try {
                      const archiveMessage = await createChannelMessage(c.env.DISCORD_TOKEN, archiveChannelId, {
                        embeds: [
                          lobbyCancelledEmbed(
                            mode,
                            result.participants,
                            'cancel',
                            moderation,
                            matchContext.leaderDataVersion,
                            matchContext.redDeath,
                            undefined,
                            matchContext.civBlitz,
                            matchContext.bbgBetaVersion,
                          ),
                        ],
                      })
                      await storeMatchMessageMapping(db, archiveMessage.id, result.match.id)
                    } catch (error) {
                      console.error(`Failed to post archive cancellation note for match ${result.match.id}:`, error)
                    }
                  }
                } catch (error) {
                  console.error(`Failed to sync Discord messages after cancelling match ${result.match.id}:`, error)
                }
              })(),
            )
          } catch (error) {
            console.error(`Failed to cancel match ${matchId} by moderator:`, error)
            try {
              await sendEphemeralResponse(
                c,
                cancelledItem
                  ? `${cancelledItem} was cancelled, but its Discord messages could not be updated.`
                  : 'Could not confirm the cancellation. Check the match before trying again.',
                'error',
              )
            } catch (responseError) {
              console.error(`Failed to send cancellation error response for match ${matchId}:`, responseError)
            }
          }
        })
      }

      // ── match resolve ───────────────────────────────────
      case 'match resolve': {
        const matchId = c.var.match_id
        const placements = getModerationPlacements(c.var)
        const reason = c.var.reason?.trim() ?? null

        if (!matchId) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, 'Please provide a match ID.', 'error')
          })
        }

        if (!placements) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, 'Provide at least a `winner` (or FFA 1st place).', 'error')
          })
        }

        return c.flags('EPHEMERAL').resDefer(async c => {
          try {
            const db = createDb(c.env.DB)
            const actorId = c.interaction.member?.user?.id ?? c.interaction.user?.id
            if (!actorId) {
              await sendTransientEphemeralResponse(c, 'Could not identify moderator user.', 'error')
              return
            }

            const result = await resolveMatchByModerator(
              db,
              kv,
              {
                matchId,
                placements,
                resolvedAt: Date.now(),
              },
              {
                sessionNamespace: c.env.SessionDO,
                rankedRoleGuildId: c.interaction.guild_id ?? null,
              },
            )

            if ('error' in result) {
              await sendTransientEphemeralResponse(c, result.error, 'error')
              return
            }

            const matchContext = getStoredGameModeContext(result.match.gameMode, result.match.draftData)
            if (!matchContext) {
              await sendTransientEphemeralResponse(
                c,
                `Match **${result.match.id}** has unsupported game mode: ${result.match.gameMode}.`,
                'error',
              )
              return
            }

            const existingLobby =
              result.previousStatus === 'completed' ? null : await getSessionLobbyProjectionByMatch(db, result.match.id)
            const mode = matchContext.mode
            const leaderDataVersion = getLeaderDataVersionFromDraftData(
              result.match.draftData,
              existingLobby?.draftConfig.leaderDataVersion ?? 'live',
            )
            const moderation = { actorId, reason }
            const isTournamentMatch = await isMatchTournamentLinked(db, result.match.id)
            const archiveChannelType = isTournamentMatch ? 'tournament-archive' : 'archive'
            if (isTournamentMatch) {
              await refreshTournamentLeaderboard(db, kv, c.env.DISCORD_TOKEN).catch(error => {
                console.error(
                  `Failed to refresh tournament leaderboard after resolving match ${result.match.id}:`,
                  error,
                )
              })
            }

            try {
              if (!result.historicalSeason && !isTournamentMatch)
                await markResultLeaderboardsChanged(db, kv, `mod-resolve:${result.match.id}`, matchContext, {
                  rebuild: false,
                })
            } catch (error) {
              console.error(`Failed to mark leaderboards dirty after resolving match ${result.match.id}:`, error)
            }

            const recalculated = result.recalculatedMatchIds.length
            await sendEphemeralResponse(
              c,
              `Resolved match **${result.match.id}** (was ${result.previousStatus}). Recalculated ${recalculated} completed ${formatModeLabel(mode)} matches.`,
              'success',
            )

            c.executionCtx.waitUntil(
              (async () => {
                if (isTournamentMatch) {
                  const syncResult = await syncReportedMatchDiscordMessages({
                    db,
                    kv,
                    token: c.env.DISCORD_TOKEN,
                    matchId: result.match.id,
                    reportedMode: mode,
                    reportedRedDeath: matchContext.redDeath,
                    reportedCivBlitz: matchContext.civBlitz,
                    participants: result.participants,
                    lobby: existingLobby,
                    sessionNamespace: c.env.SessionDO,
                    matchDraftData: result.match.draftData,
                    archivePolicy: 'always',
                    archiveChannelType: 'tournament-archive',
                  })
                  if (syncResult.errors.length > 0) {
                    console.error(
                      `Failed to sync resolved tournament match ${result.match.id} images:`,
                      syncResult.errors,
                    )
                  }
                  return
                }

                if (existingLobby) {
                  try {
                    const updatedLobby = await upsertLobbyMessage(
                      kv,
                      c.env.DISCORD_TOKEN,
                      existingLobby,
                      {
                        embeds: [
                          lobbyResultEmbed(
                            mode,
                            result.participants,
                            moderation,
                            {
                              leaderDataVersion,
                              bbgBetaVersion: matchContext.bbgBetaVersion,
                              civBlitz: existingLobby.draftConfig.civBlitz,
                              unranked: !matchContext.ranked,
                            },
                            existingLobby.draftConfig.redDeath,
                          ),
                        ],
                        components: [],
                      },
                      { db, sessionNamespace: c.env.SessionDO },
                    )
                    await storeMatchMessageMapping(db, updatedLobby.messageId, result.match.id)
                  } catch (error) {
                    console.error(`Failed to update resolved result embed for match ${result.match.id}:`, error)
                  }
                }

                const archiveChannelId = await getSystemChannel(kv, archiveChannelType)
                if (archiveChannelId) {
                  try {
                    const archiveMessage = await createChannelMessage(c.env.DISCORD_TOKEN, archiveChannelId, {
                      embeds: [
                        lobbyResultEmbed(
                          mode,
                          result.participants,
                          moderation,
                          {
                            leaderDataVersion,
                            bbgBetaVersion: matchContext.bbgBetaVersion,
                            civBlitz: matchContext.civBlitz,
                            unranked: !matchContext.ranked,
                          },
                          matchContext.redDeath,
                        ),
                      ],
                    })
                    await storeMatchMessageMapping(db, archiveMessage.id, result.match.id)
                  } catch (error) {
                    console.error(`Failed to post archive resolve note for match ${result.match.id}:`, error)
                  }
                }
              })(),
            )
          } catch (error) {
            console.error(`Failed to resolve match ${matchId} by moderator:`, error)
            try {
              await sendTransientEphemeralResponse(c, 'Failed to resolve match. Check bot logs for details.', 'error')
            } catch (responseError) {
              console.error(`Failed to send resolve error response for match ${matchId}:`, responseError)
            }
          }
        })
      }

      // ── match manual / remap ────────────────────────────
      case 'match remap':
      case 'match manual': {
        const action = c.sub.string === 'match remap' ? 'remap' : 'manual'
        const parsedInput = action === 'remap' ? parseRemapReportInput(c.var) : parseManualReportInput(c)
        if ('error' in parsedInput) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, parsedInput.error, 'error')
          })
        }

        return c.flags('EPHEMERAL').resDefer(async c => {
          try {
            const db = createDb(c.env.DB)
            const actor = getIdentity(c)
            if (!actor) {
              await sendTransientEphemeralResponse(c, 'Could not identify moderator user.', 'error')
              return
            }

            const reportDetails = { reporterId: actor.userId, reportedAt: Date.now() }
            const options = { rankedRoleGuildId: guildId }
            const result =
              'sourceMatchId' in parsedInput
                ? await createRemapReportedMatch(db, kv, { ...parsedInput, ...reportDetails }, options)
                : await createManualReportedMatch(db, kv, { ...parsedInput, ...reportDetails }, options)

            if ('error' in result) {
              await sendTransientEphemeralResponse(c, result.error, 'error')
              return
            }

            const matchContext = getStoredGameModeContext(result.match.gameMode, result.match.draftData)
            if (!matchContext) {
              await sendTransientEphemeralResponse(
                c,
                m.bot_match_saved_missing_post({ matchId: result.match.id }),
                'error',
              )
              return
            }

            try {
              await markResultLeaderboardsChanged(db, kv, `mod-${action}:${result.match.id}`, matchContext, {
                rebuild: false,
              })
            } catch (error) {
              console.error(`Failed to mark leaderboards dirty after ${action} report ${result.match.id}:`, error)
            }

            const recalculated = result.recalculatedMatchIds.length
            await sendEphemeralResponse(
              c,
              'sourceMatchId' in parsedInput
                ? m.bot_match_remap_reported({ matchId: result.match.id, sourceMatchId: parsedInput.sourceMatchId })
                : recalculated > 0
                  ? m.bot_match_manual_reported_recalculated({
                      mode: matchContext.label,
                      matchId: result.match.id,
                      recalculated,
                    })
                  : m.bot_match_manual_reported({ mode: matchContext.label, matchId: result.match.id }),
              'success',
            )

            c.executionCtx.waitUntil(
              (async () => {
                const syncResult = await syncReportedMatchDiscordMessages({
                  db,
                  kv,
                  token: c.env.DISCORD_TOKEN,
                  matchId: result.match.id,
                  reportedMode: matchContext.mode,
                  reportedRedDeath: matchContext.redDeath,
                  reportedCivBlitz: matchContext.civBlitz,
                  participants: result.participants,
                  matchDraftData: result.match.draftData,
                  reporter: actor,
                  archivePolicy: 'always',
                })
                if (syncResult.errors.length > 0) {
                  console.error(`Failed to sync ${action} match ${result.match.id} embeds:`, syncResult.errors)
                }
              })(),
            )
          } catch (error) {
            console.error(`Failed to create ${action} match report:`, error)
            try {
              await sendTransientEphemeralResponse(
                c,
                action === 'remap' ? m.bot_match_remap_failed() : m.bot_match_manual_failed(),
                'error',
              )
            } catch (responseError) {
              console.error(`Failed to send ${action} report error response:`, responseError)
            }
          }
        })
      }

      // ── match swap ──────────────────────────────────────
      case 'match swap': {
        const matchId = c.var.match_id
        const playerId = c.var.player
        const leaderInput = c.var.leader?.trim() ?? ''
        const swapWithPlayerId = c.var.swap_with ?? null
        const reason = c.var.reason?.trim() ?? null

        if (!matchId || !playerId) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, 'Please provide a match ID and player.', 'error')
          })
        }

        const hasLeader = leaderInput.length > 0
        const hasSwapWith = Boolean(swapWithPlayerId)
        if (hasLeader === hasSwapWith) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, 'Provide exactly one of `leader` or `swap_with`.', 'error')
          })
        }

        const leaderId = hasLeader ? resolveLeaderInput(leaderInput) : null
        if (hasLeader && !leaderId) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, 'Choose a leader from the autocomplete suggestions.', 'error')
          })
        }

        return c.flags('EPHEMERAL').resDefer(async c => {
          try {
            const db = createDb(c.env.DB)
            const result = await correctMatchLeadersByModerator(
              db,
              {
                matchId,
                playerId,
                leaderId,
                swapWithPlayerId,
                correctedAt: Date.now(),
              },
              { sessionNamespace: c.env.SessionDO },
            )

            if ('error' in result) {
              await sendTransientEphemeralResponse(c, result.error, 'error')
              return
            }

            const matchContext = getStoredGameModeContext(result.match.gameMode, result.match.draftData)
            if (!matchContext) {
              await sendTransientEphemeralResponse(
                c,
                `Match **${result.match.id}** has unsupported game mode: ${result.match.gameMode}.`,
                'error',
              )
              return
            }
            const isTournamentMatch = await isMatchTournamentLinked(db, result.match.id)
            if (isTournamentMatch) {
              await refreshTournamentLeaderboard(db, kv, c.env.DISCORD_TOKEN).catch(error => {
                console.error(
                  `Failed to refresh tournament leaderboard after correcting match ${result.match.id}:`,
                  error,
                )
              })
            }

            try {
              if (
                !isTournamentMatch &&
                !matchContext.redDeath &&
                !matchContext.civBlitz &&
                result.corrections.some(correction => correction.previousCivId !== correction.nextCivId)
              ) {
                await markLeaderboardsDirty(db, `mod-leader:${result.match.id}`, {
                  civ: true,
                  modes: matchContext.leaderboardMode ? [matchContext.leaderboardMode] : [],
                })
              }
            } catch (error) {
              console.error(
                `Failed to mark leaderboards dirty after correcting leaders for match ${result.match.id}:`,
                error,
              )
            }

            const leaderDataVersion = getLeaderDataVersionFromDraftData(result.match.draftData)
            await sendEphemeralResponse(
              c,
              `Updated leaders for match **${result.match.id}**.${reason ? ` Reason: ${reason}` : ''}\n${formatLeaderCorrections(result.corrections, leaderDataVersion)}`,
              'success',
            )

            c.executionCtx.waitUntil(
              (async () => {
                const existingLobby = await getSessionLobbyProjectionByMatch(db, result.match.id)
                const syncResult = await syncReportedMatchDiscordMessages({
                  db,
                  kv,
                  token: c.env.DISCORD_TOKEN,
                  matchId: result.match.id,
                  reportedMode: matchContext.mode,
                  reportedRedDeath: matchContext.redDeath,
                  reportedCivBlitz: matchContext.civBlitz,
                  participants: result.participants,
                  lobby: existingLobby,
                  sessionNamespace: c.env.SessionDO,
                  matchDraftData: result.match.draftData,
                  archivePolicy: 'if-missing',
                  archiveChannelType: isTournamentMatch ? 'tournament-archive' : 'archive',
                })
                if (syncResult.errors.length > 0) {
                  console.error(
                    `Failed to refresh leader-corrected match ${result.match.id} embeds:`,
                    syncResult.errors,
                  )
                }
              })(),
            )
          } catch (error) {
            console.error(`Failed to correct leaders for match ${matchId} by moderator:`, error)
            try {
              await sendTransientEphemeralResponse(
                c,
                'Failed to correct match leaders. Check bot logs for details.',
                'error',
              )
            } catch (responseError) {
              console.error(`Failed to send leader correction error response for match ${matchId}:`, responseError)
            }
          }
        })
      }

      // ── match sub ───────────────────────────────────────
      case 'match sub': {
        const matchId = c.var.match_id
        const playerId = c.var.player
        const subPlayerId = c.var.sub
        const reason = c.var.reason?.trim() ?? null

        if (!matchId || !playerId || !subPlayerId) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, 'Please provide a match ID, player, and sub.', 'error')
          })
        }

        if (playerId === subPlayerId) {
          return c.flags('EPHEMERAL').resDefer(async c => {
            await sendTransientEphemeralResponse(c, '`sub` must be a different player.', 'error')
          })
        }

        return c.flags('EPHEMERAL').resDefer(async c => {
          try {
            const db = createDb(c.env.DB)
            const subIdentity = getIdentityByUserId(c, subPlayerId)
            const result = await substituteMatchPlayerByModerator(
              db,
              kv,
              {
                matchId,
                playerId,
                subPlayer: {
                  playerId: subPlayerId,
                  displayName: subIdentity?.displayName ?? subPlayerId,
                  avatarUrl: subIdentity?.avatarUrl ?? null,
                },
                correctedAt: Date.now(),
              },
              {
                sessionNamespace: c.env.SessionDO,
                rankedRoleGuildId: c.interaction.guild_id ?? null,
              },
            )

            if ('error' in result) {
              await sendTransientEphemeralResponse(c, result.error, 'error')
              return
            }

            const matchContext = getStoredGameModeContext(result.match.gameMode, result.match.draftData)
            if (!matchContext) {
              await sendTransientEphemeralResponse(
                c,
                `Match **${result.match.id}** has unsupported game mode: ${result.match.gameMode}.`,
                'error',
              )
              return
            }

            const isTournamentMatch = await isMatchTournamentLinked(db, result.match.id)
            if (isTournamentMatch) {
              await refreshTournamentLeaderboard(db, kv, c.env.DISCORD_TOKEN).catch(error => {
                console.error(
                  `Failed to refresh tournament leaderboard after substituting players for match ${result.match.id}:`,
                  error,
                )
              })
            }

            try {
              if (!isTournamentMatch && result.match.status === 'completed' && matchContext.leaderboardMode)
                await markResultLeaderboardsChanged(db, kv, `mod-sub:${result.match.id}`, matchContext, {
                  civ: false,
                  rebuild: false,
                })
            } catch (error) {
              console.error(
                `Failed to mark leaderboards dirty after substituting players for match ${result.match.id}:`,
                error,
              )
            }

            const recalculated = result.recalculatedMatchIds.length
            const statusLine =
              result.match.status === 'completed'
                ? ` Recalculated ${recalculated} completed ${formatModeLabel(matchContext.mode, matchContext.mode, { redDeath: matchContext.redDeath, civBlitz: matchContext.civBlitz })} matches.`
                : ''
            const leaderDataVersion = getLeaderDataVersionFromDraftData(result.match.draftData)
            await sendEphemeralResponse(
              c,
              `Updated players for match **${result.match.id}**.${statusLine}${reason ? ` Reason: ${reason}` : ''}\n${formatPlayerSubstitutions(result.substitutions, leaderDataVersion)}`,
              'success',
            )

            c.executionCtx.waitUntil(
              (async () => {
                const existingLobby = await getSessionLobbyProjectionByMatch(db, result.match.id)
                if (result.match.status === 'active') {
                  if (existingLobby) {
                    try {
                      const updatedLobby = await upsertLobbyMessage(
                        kv,
                        c.env.DISCORD_TOKEN,
                        existingLobby,
                        {
                          embeds: [
                            lobbyDraftCompleteEmbed(
                              matchContext.mode,
                              result.participants,
                              getMapVoteResultFromDraftData(result.match.draftData),
                              leaderDataVersion,
                              matchContext.redDeath,
                              matchContext.civBlitz,
                              !matchContext.ranked,
                              matchContext.bbgBetaVersion,
                            ),
                          ],
                          components: lobbyComponents(existingLobby.mode, existingLobby.id),
                        },
                        { db, sessionNamespace: c.env.SessionDO },
                      )
                      await storeMatchMessageMapping(db, updatedLobby.messageId, result.match.id)
                    } catch (error) {
                      console.error(
                        `Failed to refresh substituted draft-complete match ${result.match.id} embed:`,
                        error,
                      )
                    }
                  }
                  return
                }

                const syncResult = await syncReportedMatchDiscordMessages({
                  db,
                  kv,
                  token: c.env.DISCORD_TOKEN,
                  matchId: result.match.id,
                  reportedMode: matchContext.mode,
                  reportedRedDeath: matchContext.redDeath,
                  reportedCivBlitz: matchContext.civBlitz,
                  participants: result.participants,
                  lobby: existingLobby,
                  sessionNamespace: c.env.SessionDO,
                  matchDraftData: result.match.draftData,
                  archivePolicy: 'if-missing',
                  archiveChannelType: isTournamentMatch ? 'tournament-archive' : 'archive',
                })
                if (syncResult.errors.length > 0) {
                  console.error(
                    `Failed to refresh player-substituted match ${result.match.id} embeds:`,
                    syncResult.errors,
                  )
                }
              })(),
            )
          } catch (error) {
            console.error(`Failed to substitute players for match ${matchId} by moderator:`, error)
            try {
              await sendTransientEphemeralResponse(
                c,
                'Failed to substitute match players. Check bot logs for details.',
                'error',
              )
            } catch (responseError) {
              console.error(`Failed to send player substitution error response for match ${matchId}:`, responseError)
            }
          }
        })
      }

      default:
        return c.flags('EPHEMERAL').resDefer(async c => {
          await sendTransientEphemeralResponse(c, 'Unknown mod subcommand.', 'error')
        })
    }
  },
)

function buildManualReportOptions() {
  return MANUAL_MATCH_SLOT_NUMBERS.flatMap(slot => [
    new Option(`player_${slot}`, `Slot ${slot} player`, 'User'),
    new Option(`leader_${slot}`, `Slot ${slot} leader`).autocomplete(),
  ])
}

function getModerationPlacements(vars: ModVar): string {
  return collectFfaPlacementUserIds(vars)
    .map(playerId => `<@${playerId}>`)
    .join('\n')
}

function parseRemapReportInput(vars: ModVar): { sourceMatchId: string; placements: string } | { error: string } {
  const sourceMatchId = vars.match_id?.trim()
  if (!sourceMatchId) return { error: m.bot_match_remap_choose_id() }
  const placements = getModerationPlacements(vars)
  if (!placements) return { error: m.bot_match_remap_choose_winner() }
  return { sourceMatchId, placements }
}

type ManualReportParseResult =
  | {
      mode: GameMode
      permanentAlly: boolean
      leaderDataVersion: LeaderDataVersion
      players: ManualReportedMatchPlayerInput[]
    }
  | { error: string }

function parseManualReportInput(
  c: Parameters<typeof getIdentityByUserId>[0] & { var: ModVar },
): ManualReportParseResult {
  const parsedMode = parseManualReportMode(c.var.mode)
  if (!parsedMode) return { error: 'Please provide a valid game mode.' }
  const { mode, permanentAlly } = parsedMode

  const highestSlot = findHighestManualReportSlot(c.var)
  if (highestSlot === 0) return { error: 'Provide player and leader slots for the completed match.' }

  const allowedCounts = manualReportPlayerCountOptions(mode, permanentAlly)
  if (!allowedCounts.includes(highestSlot)) {
    return {
      error: `${formatModeLabel(mode, mode)} manual reports require ${formatAllowedCounts(allowedCounts)} players. Fill slots 1-${allowedCounts[allowedCounts.length - 1]}.`,
    }
  }

  const playerIds = new Set<string>()
  const leaderIds = new Set<string>()
  const players: ManualReportedMatchPlayerInput[] = []

  for (let slot = 1; slot <= highestSlot; slot++) {
    const playerId = c.var[`player_${slot}`]?.trim() ?? ''
    const leaderInput = c.var[`leader_${slot}`]?.trim() ?? ''
    if (!playerId || !leaderInput) return { error: `Slot ${slot} needs both a player and a leader.` }

    if (playerIds.has(playerId)) return { error: `<@${playerId}> is listed more than once.` }
    playerIds.add(playerId)

    const leaderId = resolveLeaderInput(leaderInput)
    if (!leaderId) return { error: `Choose slot ${slot}'s leader from the autocomplete suggestions.` }
    if (leaderIds.has(leaderId)) return { error: `${formatLeaderLabel(leaderId)} is listed more than once.` }
    leaderIds.add(leaderId)

    const identity = getIdentityByUserId(c, playerId)
    players.push({
      playerId,
      displayName: identity?.displayName ?? playerId,
      avatarUrl: identity?.avatarUrl ?? null,
      civId: leaderId,
    })
  }

  return { ...parsedMode, players }
}

function findHighestManualReportSlot(vars: ModVar): number {
  let highestSlot = 0
  for (const slot of MANUAL_MATCH_SLOT_NUMBERS) {
    const hasPlayer = Boolean(vars[`player_${slot}`]?.trim())
    const hasLeader = Boolean(vars[`leader_${slot}`]?.trim())
    if (hasPlayer || hasLeader) highestSlot = slot
  }
  return highestSlot
}

function parseManualReportMode(value: string | null | undefined) {
  if (!value) return null
  const beta = hasBetaLeaderData && value.endsWith(BETA_MODE_SUFFIX)
  const base = beta ? value.slice(0, -BETA_MODE_SUFFIX.length) : value
  const mode = parseGameMode(base === 'ffa-classic' ? 'ffa' : base)
  if (!mode) return null
  const leaderDataVersion: LeaderDataVersion = beta ? 'beta' : 'live'
  return { mode, permanentAlly: mode === 'ffa' && base !== 'ffa-classic', leaderDataVersion }
}

function manualReportPlayerCountOptions(mode: GameMode, permanentAlly: boolean): readonly number[] {
  return mode === 'ffa'
    ? startPlayerCountOptions(mode, maxPlayerCount(mode), { permanentAlly })
    : playerCountOptions(mode)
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
      name: truncateAutocompleteName(formatLeaderAutocompleteName(leader)),
      value: leader.id,
    })
    if (choices.length >= 25) break
  }

  return choices
}

function resolveLeaderInput(input: string): string | null {
  const normalized = input.trim()
  if (LIVE_LEADER_ID_SET.has(normalized)) return normalized
  if (BETA_LEADER_ID_SET.has(normalized)) return normalized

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

function formatLeaderCorrections(
  corrections: Array<{ playerId: string; previousCivId: string | null; nextCivId: string | null }>,
  leaderDataVersion: LeaderDataVersion,
): string {
  return corrections
    .map(
      correction =>
        `<@${correction.playerId}>: ${formatLeaderLabel(correction.previousCivId, leaderDataVersion)} -> ${formatLeaderLabel(correction.nextCivId, leaderDataVersion)}`,
    )
    .join('\n')
}

function formatPlayerSubstitutions(
  substitutions: Array<{
    seatIndex: number
    previousPlayerId: string
    nextPlayerId: string
    civId: string | null
    placement: number | null
  }>,
  leaderDataVersion: LeaderDataVersion,
): string {
  return substitutions
    .map(substitution => {
      const leader = substitution.civId ? ` - ${formatLeaderLabel(substitution.civId, leaderDataVersion)}` : ''
      const placement = substitution.placement != null ? `, place ${substitution.placement}` : ''
      return `Seat ${substitution.seatIndex + 1}: <@${substitution.previousPlayerId}> -> <@${substitution.nextPlayerId}>${leader}${placement}`
    })
    .join('\n')
}

function formatLeaderLabel(leaderId: string | null, leaderDataVersion: LeaderDataVersion = 'live'): string {
  if (!leaderId) return 'No leader'
  try {
    const leader = getLeader(leaderId, leaderDataVersion)
    return `${leader.name} (${leader.civilization})`
  } catch {
    try {
      const leader = getLeader(leaderId, 'beta')
      return `${leader.name} (${leader.civilization})`
    } catch {
      return leaderId
    }
  }
}

function formatLeaderAutocompleteName(leader: Leader): string {
  return `${leader.name} - ${leader.civilization}`
}
