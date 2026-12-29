import type { LobbyState } from '../lobby/index.ts'
import type { SystemChannelType } from '../system/channels.ts'
import type { MatchReporterIdentity, ParticipantRow } from './types.ts'
import type { Database } from '@civup/db'
import type { GameMode } from '@civup/game'
import { and, eq } from 'drizzle-orm'
import { heldMatchReports } from '@civup/db'
import { lobbyResultEmbed } from '../../embeds/match.ts'
import {
  createChannelMessage,
  createChannelMessageWithFile,
  editChannelMessage,
  editChannelMessageWithFile,
  isDiscordApiError,
} from '../discord/index.ts'
import { setLobbyMessage, upsertLobbyMessage } from '../lobby/index.ts'
import { getSystemChannel } from '../system/channels.ts'
import { renderTournamentResultPng } from '../tournament/image.ts'
import { buildTournamentResultImageData, isMatchTournamentLinked } from '../tournament/index.ts'
import {
  getCivBlitzFromDraftData,
  getLeaderDataVersionFromDraftData,
  getMapVoteResultFromDraftData,
  getReporterIdentityFromDraftData,
  getStoredGameModeContext,
} from './draft-data.ts'
import { clearMatchMessageMapping, listMatchMessageIds, storeMatchMessageMapping } from './message.ts'
import { hydrateModeRatingSnapshotsFromEvents } from './rating-events.ts'

type ArchivePolicy = 'always' | 'if-missing'
type ReportArchiveChannelType = Extract<SystemChannelType, 'archive' | 'tournament-archive'>

interface SyncReportedMatchDiscordMessagesInput {
  db: Database
  kv: KVNamespace
  token: string
  matchId: string
  reportedMode: GameMode
  reportedRedDeath: boolean
  reportedCivBlitz?: boolean
  participants: ParticipantRow[]
  lobby?: LobbyState | null
  sessionNamespace?: DurableObjectNamespace | null
  matchDraftData?: string | null
  reporter?: MatchReporterIdentity | null
  pending?: boolean
  heldReport?: typeof heldMatchReports.$inferSelect
  archivePolicy?: ArchivePolicy
  archiveChannelType?: ReportArchiveChannelType
}

export interface ReportedMatchDiscordSyncResult {
  draftMessageUpdated: boolean
  archiveMessageCreated: boolean
  errors: string[]
}

export async function syncReportedMatchDiscordMessages({
  db,
  kv,
  token,
  matchId,
  reportedMode,
  reportedRedDeath,
  reportedCivBlitz,
  participants,
  lobby = null,
  sessionNamespace = null,
  matchDraftData = null,
  reporter = null,
  pending = false,
  heldReport,
  archivePolicy = 'always',
  archiveChannelType,
}: SyncReportedMatchDiscordMessagesInput): Promise<ReportedMatchDiscordSyncResult> {
  // A standalone session has no implied guild archive destination.
  if (lobby && !lobby.guildId && !lobby.channelId)
    return { draftMessageUpdated: false, archiveMessageCreated: false, errors: [] }
  const errors: string[] = []
  let messageIds: string[] = []
  try {
    messageIds = await listMatchMessageIds(db, matchId)
  } catch (error) {
    console.error(`Failed to list Discord message mappings for reported match ${matchId}:`, error)
    errors.push(`message mapping lookup failed: ${formatError(error)}`)
  }
  const archiveId = heldReport?.archiveId
  if (archiveId) messageIds = messageIds.filter(id => id !== archiveId)
  if (pending && lobby) messageIds = lobby.messageId ? [lobby.messageId] : []
  const draftMessageId = messageIds[0] ?? null
  const resolvedReporter = resolveMatchReporterIdentity(matchDraftData, reporter)
  const mapVoteResult = getMapVoteResultFromDraftData(matchDraftData)
  const leaderDataVersion = getLeaderDataVersionFromDraftData(
    matchDraftData,
    lobby?.draftConfig.leaderDataVersion ?? 'live',
  )
  const civBlitz = reportedCivBlitz ?? lobby?.draftConfig.civBlitz ?? getCivBlitzFromDraftData(matchDraftData)
  const gameContext = getStoredGameModeContext(reportedMode, matchDraftData)
  const unranked = civBlitz || (gameContext ? gameContext.leaderboardMode == null : false)
  const tournamentLinked = !pending && (await isMatchTournamentLinked(db, matchId))
  if (pending) participants = participants.map(row => ({ ...row, ratingPending: true }))
  else if (!tournamentLinked && !unranked)
    participants = await hydrateModeRatingSnapshotsFromEvents(
      db,
      participants.map(row => ({ ...row, gameMode: reportedMode, draftData: matchDraftData })),
    )
  let tournamentResultPng: Uint8Array | null = null
  let tournamentImageFailed = false
  if (tournamentLinked) {
    try {
      const tournamentResultData = await buildTournamentResultImageData(db, matchId, participants)
      if (!tournamentResultData) throw new Error('Tournament result data was not available')
      tournamentResultPng = await renderTournamentResultPng(tournamentResultData)
    } catch (error) {
      tournamentImageFailed = true
      console.error(`Failed to render tournament result image for match ${matchId}:`, error)
      errors.push(`tournament result image failed: ${formatError(error)}`)
    }
  }
  let draftMessageUpdated = false
  let archiveMessageCreated = false
  let draftUpdateError: unknown = null

  if (lobby?.channelId && !pending) {
    try {
      if (tournamentLinked && tournamentResultPng && lobby.messageId) {
        await editChannelMessageWithFile({
          token,
          channelId: lobby.channelId,
          messageId: lobby.messageId,
          filename: 'tournament-result.png',
          contentType: 'image/png',
          data: tournamentResultPng,
          components: [],
        })
        await storeMatchMessageMapping(db, lobby.messageId, matchId)
        draftMessageUpdated = true
      } else if (!tournamentLinked) {
        const updatedLobby = await upsertLobbyMessage(
          kv,
          token,
          lobby,
          {
            embeds: [
              lobbyResultEmbed(
                lobby.mode,
                participants,
                undefined,
                {
                  mapVoteResult,
                  reporter: resolvedReporter,
                  leaderDataVersion,
                  bbgBetaVersion: gameContext?.bbgBetaVersion,
                  civBlitz,
                  unranked,
                },
                lobby.draftConfig.redDeath,
              ),
            ],
            components: [],
          },
          { db, sessionNamespace },
        )
        await storeMatchMessageMapping(db, updatedLobby.messageId, matchId)
        draftMessageUpdated = true
      }
    } catch (error) {
      if (tournamentLinked && tournamentResultPng && isDiscordApiError(error, 404)) {
        try {
          const created = await createChannelMessageWithFile({
            token,
            channelId: lobby.channelId,
            filename: 'tournament-result.png',
            contentType: 'image/png',
            data: tournamentResultPng,
            components: [],
          })
          await setLobbyMessage(kv, lobby.id, lobby.channelId, created.id, { db, sessionNamespace })
          await storeMatchMessageMapping(db, created.id, matchId)
          draftMessageUpdated = true
        } catch (recreateError) {
          console.error(`Failed to recreate tournament result message for match ${matchId}:`, recreateError)
          draftUpdateError = recreateError
        }
      } else {
        console.error(
          `Failed to update lobby result ${tournamentLinked ? 'image' : 'embed'} for match ${matchId}:`,
          error,
        )
        draftUpdateError = error
      }
    }
  }

  if (!draftMessageUpdated && draftMessageId && !tournamentImageFailed) {
    const draftChannelType =
      tournamentLinked || archiveChannelType === 'tournament-archive' ? 'tournament-draft' : 'draft'
    const draftChannelId =
      (pending && lobby?.channelId) ||
      (await getSystemChannel(kv, draftChannelType).catch(error => {
        console.error(`Failed to read ${draftChannelType} channel for reported match ${matchId}:`, error)
        draftUpdateError = error
        return null
      }))
    if (draftChannelId) {
      let draftRepairError: unknown = null
      for (const messageId of messageIds) {
        try {
          if (tournamentLinked && tournamentResultPng) {
            await editChannelMessageWithFile({
              token,
              channelId: draftChannelId,
              messageId,
              filename: 'tournament-result.png',
              contentType: 'image/png',
              data: tournamentResultPng,
              components: [],
            })
          } else if (!tournamentLinked) {
            await editChannelMessage(token, draftChannelId, messageId, {
              content: null,
              embeds: [
                lobbyResultEmbed(
                  reportedMode,
                  participants,
                  undefined,
                  {
                    mapVoteResult,
                    reporter: resolvedReporter,
                    leaderDataVersion,
                    bbgBetaVersion: gameContext?.bbgBetaVersion,
                    civBlitz,
                    unranked,
                  },
                  reportedRedDeath,
                ),
              ],
              components: [],
              allowed_mentions: { parse: [] },
            })
          } else {
            throw new Error(`Tournament result image was not available for match ${matchId}`)
          }
          if (pending && lobby) await storeMatchMessageMapping(db, messageId, matchId)
          draftMessageUpdated = true
          draftRepairError = null
          break
        } catch (error) {
          draftRepairError = error
          if (!isDiscordApiError(error, 404)) break
        }
      }

      if (draftRepairError) {
        console.error(`Failed to repair draft result message for match ${matchId}:`, draftRepairError)
        draftUpdateError = draftRepairError
      }
    }
  }

  if (!draftMessageUpdated && draftUpdateError) {
    errors.push(`draft result update failed: ${formatError(draftUpdateError)}`)
  }

  if (tournamentImageFailed) return { draftMessageUpdated, archiveMessageCreated, errors }

  const resolvedArchiveChannelType = archiveChannelType ?? (await resolveReportedArchiveChannelType(db, matchId))
  const archiveChannelId =
    heldReport?.archiveChannelId ??
    (await getSystemChannel(kv, resolvedArchiveChannelType).catch(error => {
      console.error(`Failed to read ${resolvedArchiveChannelType} channel for reported match ${matchId}:`, error)
      errors.push(`archive channel lookup failed: ${formatError(error)}`)
      return null
    }))
  if (!archiveChannelId) return { draftMessageUpdated, archiveMessageCreated, errors }

  const shouldCreateArchive = heldReport || archivePolicy === 'always' || messageIds.length < 2
  if (!shouldCreateArchive) return { draftMessageUpdated, archiveMessageCreated, errors }

  try {
    if (tournamentLinked && !tournamentResultPng)
      throw new Error(`Tournament result image was not available for match ${matchId}`)
    const embed = lobbyResultEmbed(
      reportedMode,
      participants,
      undefined,
      {
        mapVoteResult,
        reporter: resolvedReporter,
        leaderDataVersion,
        bbgBetaVersion: gameContext?.bbgBetaVersion,
        civBlitz,
        unranked,
      },
      reportedRedDeath,
    )
    if (
      archiveId &&
      (await editPendingArchive(
        db,
        token,
        matchId,
        { channelId: archiveChannelId, messageId: archiveId },
        embed,
        tournamentResultPng,
      ))
    ) {
      return { draftMessageUpdated, archiveMessageCreated, errors }
    }
    const archiveMessage = tournamentLinked
      ? await createChannelMessageWithFile({
          token,
          channelId: archiveChannelId,
          filename: 'tournament-result.png',
          contentType: 'image/png',
          data: tournamentResultPng!,
        })
      : await createChannelMessage(token, archiveChannelId, {
          embeds: [embed],
          allowed_mentions: { parse: [] },
          ...(heldReport && { nonce: `held-${heldReport.id}`, enforce_nonce: true }),
        })
    if (heldReport) {
      await db
        .update(heldMatchReports)
        .set({ archiveId: archiveMessage.id, archiveChannelId })
        .where(and(eq(heldMatchReports.id, heldReport.id), eq(heldMatchReports.attempts, heldReport.attempts)))
      if (!pending && archiveMessage.embeds?.some(item => item.description?.includes('`Pending`'))) {
        await editChannelMessage(token, archiveChannelId, archiveMessage.id, {
          embeds: [embed],
          allowed_mentions: { parse: [] },
        })
      }
    }
    await storeMatchMessageMapping(db, archiveMessage.id, matchId)
    archiveMessageCreated = true
  } catch (error) {
    console.error(`Failed to post archive result for match ${matchId}:`, error)
    errors.push(`archive result post failed: ${formatError(error)}`)
  }

  return { draftMessageUpdated, archiveMessageCreated, errors }
}

async function resolveReportedArchiveChannelType(db: Database, matchId: string): Promise<ReportArchiveChannelType> {
  return (await isMatchTournamentLinked(db, matchId)) ? 'tournament-archive' : 'archive'
}

export async function editPendingArchive(
  db: Database,
  token: string,
  matchId: string,
  archive: { channelId: string; messageId: string },
  embed: unknown,
  tournamentResultPng: Uint8Array | null,
) {
  try {
    if (tournamentResultPng) {
      await editChannelMessageWithFile({
        token,
        ...archive,
        filename: 'tournament-result.png',
        contentType: 'image/png',
        data: tournamentResultPng,
      })
    } else {
      await editChannelMessage(token, archive.channelId, archive.messageId, {
        embeds: [embed],
        allowed_mentions: { parse: [] },
      })
    }
  } catch (error) {
    if (!isDiscordApiError(error, 404)) throw error
    await clearMatchMessageMapping(db, archive.messageId)
    return false
  }
  await storeMatchMessageMapping(db, archive.messageId, matchId)
  return true
}

function resolveMatchReporterIdentity(
  draftData: string | null,
  reporter?: MatchReporterIdentity | null,
): MatchReporterIdentity | null {
  const storedReporter = getReporterIdentityFromDraftData(draftData)
  if (!reporter?.userId) return storedReporter
  if (!storedReporter || storedReporter.userId !== reporter.userId) return reporter

  return {
    userId: reporter.userId,
    displayName: (reporter.displayName?.trim() || storedReporter.displayName) ?? null,
    avatarUrl: (reporter.avatarUrl?.trim() || storedReporter.avatarUrl) ?? null,
  }
}

function formatError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}
