import type {
  DraftCancelReason,
  DraftSeat,
  GameMode,
  LeaderDataVersion,
  QueueEntry,
  ResolvedMapVoteResult,
} from '@civup/game'
import type { PublicRatingSnapshot } from '@civup/rating'
import { Button, Components, Embed } from 'discord-hono'
import {
  formatMapVoteResultLabel,
  formatModeLabel,
  getLeader,
  betaLeaderDataVersionLabel,
  hasBetaLeaderData,
  liveLeaderDataVersionLabel,
  isTeamMode,
  teamSize as modeTeamSize,
} from '@civup/game'
import { displayRating } from '@civup/rating'
import { leaderEmojiMention } from '../constants/leader-emojis.ts'
import {
  formatDisplayRatingChange,
  formatPublicRatingSnapshotChange,
  formatUnrankedResultMarker,
} from './rating-change.ts'

interface LobbyParticipant extends PublicRatingSnapshot {
  ratingPending?: boolean
  provisional?: boolean
  playerId: string
  team: number | null
  civId: string | null
  placement?: number | null
  ratingBeforeMu?: number | null
  ratingBeforeSigma?: number | null
  ratingAfterMu?: number | null
  ratingAfterSigma?: number | null
}

interface ModerationContext {
  actorId?: string | null
  actorLabel?: string | null
  reason?: string | null
}

interface ReporterContext {
  userId: string
  displayName?: string | null
  avatarUrl?: string | null
}

export type LobbyStage =
  | 'open'
  | 'closed'
  | 'drafting'
  | 'draft-complete'
  | 'reported'
  | 'cancelled'
  | 'scrubbed'
  | 'timeout'

interface LobbyModeDisplayOptions {
  reporter?: ReporterContext | null
  bbgBetaVersion?: string | null
  redDeath?: boolean
  civBlitz?: boolean
  targetSize?: number
  /** Unranked games say so in the title. CivBlitz is always unranked and its name already says it. */
  unranked?: boolean
}

const STAGE_LABELS: Record<LobbyStage, string> = {
  'open': 'PUBLIC LOBBY',
  'closed': 'PRIVATE LOBBY',
  'drafting': 'DRAFTING',
  'draft-complete': 'DRAFT COMPLETE',
  'reported': 'RESULT REPORTED',
  'cancelled': 'DRAFT CANCELLED',
  'scrubbed': 'MATCH SCRUBBED',
  'timeout': 'LOBBY TIMEOUT',
}

const STAGE_COLORS: Record<LobbyStage, number> = {
  'open': 0x2563eb,
  'closed': 0x8b5cf6,
  'drafting': 0x0ea5a4,
  'draft-complete': 0xd97706,
  'reported': 0x475569,
  'cancelled': 0x6b7280,
  'scrubbed': 0xa8b1bd,
  'timeout': 0x6b7280,
}

export function lobbyOpenEmbed(
  mode: GameMode,
  entries: (QueueEntry | null)[],
  targetSize: number,
  minRoleId?: string | null,
  maxRoleId?: string | null,
  leaderDataVersion?: LeaderDataVersion | null,
  redDeath = false,
  options: { reservedSlotLabels?: (string | null)[]; closed?: boolean; civBlitz?: boolean; unranked?: boolean } = {},
): Embed {
  const reservedSlotLabels = options.reservedSlotLabels ?? []
  const embed = baseLobbyEmbed(mode, options.closed ? 'closed' : 'open', leaderDataVersion, {
    redDeath,
    civBlitz: options.civBlitz,
    targetSize,
    unranked: options.unranked,
  })
  const rankFields = [
    minRoleId ? { name: 'Min Rank', value: `<@&${minRoleId}>`, inline: true } : null,
    maxRoleId ? { name: 'Max Rank', value: `<@&${maxRoleId}>`, inline: true } : null,
  ].flatMap(field => (field ? [field] : []))

  while (rankFields.length > 0 && rankFields.length % 3 !== 0) rankFields.push(blankInlineField())
  const infoFields = rankFields

  if (mode === '1v1') {
    const p1 = entries[0]?.playerId
    const p2 = entries[1]?.playerId
    const fields = [
      {
        name: 'Team A',
        value: `1. ${formatOpenSlot(p1, reservedSlotLabels[0])}`,
        inline: true,
      },
      {
        name: 'Team B',
        value: `1. ${formatOpenSlot(p2, reservedSlotLabels[1])}`,
        inline: true,
      },
    ]
    return infoFields.length > 0 ? embed.fields(...infoFields, ...fields) : embed.fields(...fields)
  }

  if (isTeamMode(mode)) {
    const teamSize = modeTeamSize(mode, targetSize) ?? 1
    const totalTeams = Math.max(1, Math.floor(targetSize / teamSize))
    const fields = layoutTeamFields(
      Array.from({ length: totalTeams }, (_, teamIndex) => {
        const teamLines = Array.from({ length: teamSize }, (_, index) => {
          const slotIndex = teamIndex * teamSize + index
          const playerId = entries[slotIndex]?.playerId
          return `${index + 1}. ${formatOpenSlot(playerId, reservedSlotLabels[slotIndex])}`
        }).join('\n')

        return {
          name: `Team ${String.fromCharCode(65 + teamIndex)}`,
          value: teamLines,
          inline: true,
        }
      }),
    )
    return infoFields.length > 0 ? embed.fields(...infoFields, ...fields) : embed.fields(...fields)
  }

  const half = Math.ceil(targetSize / 2)
  const firstColumn = Array.from({ length: half }, (_, i) => {
    const playerId = entries[i]?.playerId
    return `${i + 1}. ${formatOpenSlot(playerId, reservedSlotLabels[i])}`
  }).join('\n')
  const secondColumn = Array.from({ length: targetSize - half }, (_, i) => {
    const seat = half + i
    const playerId = entries[seat]?.playerId
    return `${seat + 1}. ${formatOpenSlot(playerId, reservedSlotLabels[seat])}`
  }).join('\n')

  const fields = [
    { name: 'Slots', value: firstColumn, inline: true },
    { name: 'Slots', value: secondColumn || '\u200B', inline: true },
  ]
  return infoFields.length > 0 ? embed.fields(...infoFields, ...fields) : embed.fields(...fields)
}

function formatOpenSlot(playerId: string | null | undefined, reservedLabel?: string | null): string {
  if (playerId) return `<@${playerId}>`
  const label = reservedLabel?.trim()
  return label ? escapeDiscordFieldText(label) : '`[empty]`'
}

function escapeDiscordFieldText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/`/g, '\u02CB').slice(0, 80)
}

export function lobbyDraftingEmbed(
  mode: GameMode,
  seats: DraftSeat[],
  leaderDataVersion?: LeaderDataVersion | null,
  redDeath = false,
  civBlitz = false,
  unranked = false,
): Embed {
  const embed = baseLobbyEmbed(mode, 'drafting', leaderDataVersion, {
    redDeath,
    civBlitz,
    targetSize: seats.length,
    unranked,
  })
  const hasTeams = seats.some(seat => seat.team != null)

  if (hasTeams) {
    const teamIndexes = Array.from(new Set(seats.flatMap(seat => (seat.team == null ? [] : [seat.team])))).sort(
      (a, b) => a - b,
    )
    return embed.fields(
      ...layoutTeamFields(
        teamIndexes.map(teamIndex => ({
          name: `Team ${String.fromCharCode(65 + teamIndex)}`,
          value:
            seats
              .filter(seat => seat.team === teamIndex)
              .map((seat, i) => `${i + 1}. <@${seat.playerId}>`)
              .join('\n') || '`[empty]`',
          inline: true,
        })),
      ),
    )
  }

  const playerLines = seats.map((seat, i) => `${i + 1}. <@${seat.playerId}>`).join('\n')
  return embed.fields({ name: 'Slots', value: playerLines || '`[empty]`', inline: false })
}

export function lobbyDraftCompleteEmbed(
  mode: GameMode,
  participants: LobbyParticipant[],
  mapVoteResult?: ResolvedMapVoteResult | null,
  leaderDataVersion?: LeaderDataVersion | null,
  redDeath = false,
  civBlitz = false,
  unranked = false,
  bbgBetaVersion?: string | null,
): Embed {
  return lobbyDraftCompleteLeaderEmbed(
    mode,
    participants,
    'draft-complete',
    undefined,
    mapVoteResult,
    leaderDataVersion,
    redDeath,
    participants.length,
    undefined,
    civBlitz,
    unranked,
    bbgBetaVersion,
  )
}

export function lobbyCancelledEmbed(
  mode: GameMode,
  participants: LobbyParticipant[],
  reason: DraftCancelReason,
  moderation?: ModerationContext,
  leaderDataVersion?: LeaderDataVersion | null,
  redDeath = false,
  footerUser?: ReporterContext | null,
  civBlitz = false,
  bbgBetaVersion?: string | null,
): Embed {
  const stage: 'cancelled' | 'scrubbed' = reason === 'cancel' ? 'cancelled' : 'scrubbed'
  return lobbyDraftCompleteLeaderEmbed(
    mode,
    participants,
    stage,
    moderation,
    undefined,
    leaderDataVersion,
    redDeath,
    participants.length,
    footerUser,
    civBlitz,
    false,
    bbgBetaVersion,
  )
}

export function lobbyTimeoutEmbed(
  mode: GameMode,
  participants: LobbyParticipant[],
  leaderDataVersion?: LeaderDataVersion | null,
  redDeath = false,
  civBlitz = false,
): Embed {
  return lobbyDraftCompleteLeaderEmbed(
    mode,
    participants,
    'timeout',
    undefined,
    undefined,
    leaderDataVersion,
    redDeath,
    participants.length,
    undefined,
    civBlitz,
  )
}

export function lobbyResultEmbed(
  mode: GameMode,
  participants: LobbyParticipant[],
  moderation?: ModerationContext,
  options: {
    reporter?: ReporterContext | null
    mapVoteResult?: ResolvedMapVoteResult | null
    leaderDataVersion?: LeaderDataVersion | null
    bbgBetaVersion?: string | null
    civBlitz?: boolean
    unranked?: boolean
  } = {},
  redDeath = false,
): Embed {
  return lobbyReportedEmbed(
    mode,
    participants,
    moderation,
    options,
    redDeath,
    participants.length,
    options.civBlitz === true,
  )
}

export function lobbyComponents(mode: GameMode, lobbyId: string): Components {
  const label = 'Join'
  return new Components().row(
    new Button('match-join', label, 'Primary').custom_id(`${mode}:${lobbyId}`),
    new Button('match-browse', 'Browse', 'Secondary'),
  )
}

function baseLobbyEmbed(
  mode: GameMode,
  stage: LobbyStage,
  leaderDataVersion?: LeaderDataVersion | null,
  options: LobbyModeDisplayOptions = {},
): Embed {
  const modeLabel = formatModeLabel(mode, mode, {
    redDeath: options.redDeath,
    civBlitz: options.civBlitz,
    targetSize: options.targetSize,
  })
  const embed = new Embed()
    .title(`${STAGE_LABELS[stage]}  -  ${options.unranked && !options.civBlitz ? `${modeLabel} UNRANKED` : modeLabel}`)
    .color(STAGE_COLORS[stage])

  const reporter = buildReporterFooter(options.reporter)
  const { bbgBetaVersion = betaLeaderDataVersionLabel } = options
  let version: string | undefined
  if (!options.redDeath && !options.civBlitz) {
    if (leaderDataVersion === 'beta') version = bbgBetaVersion ? `BBG ${bbgBetaVersion} Beta` : 'BBG Beta'
    if (leaderDataVersion === 'live' && hasBetaLeaderData)
      version = liveLeaderDataVersionLabel ? `BBG ${liveLeaderDataVersionLabel} Live` : 'BBG Live'
  }
  const text = [reporter?.text, version].filter(Boolean).join(', ')
  return text ? embed.footer({ ...reporter, text }) : embed
}

function lobbyDraftCompleteLeaderEmbed(
  mode: GameMode,
  participants: LobbyParticipant[],
  stage: Extract<LobbyStage, 'draft-complete' | 'cancelled' | 'scrubbed' | 'timeout'> = 'draft-complete',
  moderation?: ModerationContext,
  mapVoteResult?: ResolvedMapVoteResult | null,
  leaderDataVersion?: LeaderDataVersion | null,
  redDeath = false,
  targetSize?: number,
  footerUser?: ReporterContext | null,
  civBlitz = false,
  unranked = false,
  bbgBetaVersion?: string | null,
): Embed {
  const embed = baseLobbyEmbed(mode, stage, leaderDataVersion, {
    redDeath,
    civBlitz,
    targetSize,
    unranked,
    bbgBetaVersion,
    reporter: footerUser,
  })
  const hasTeams = participants.some(participant => participant.team != null)
  const moderationField = buildModerationField(moderation)
  const mapField = buildMapField(mapVoteResult)

  if (hasTeams) {
    const teamIndexes = Array.from(
      new Set(participants.flatMap(participant => (participant.team == null ? [] : [participant.team]))),
    ).sort((a, b) => a - b)
    const teamFields = layoutTeamFields(
      teamIndexes.map(teamIndex => {
        const teamParticipants = participants.filter(participant => participant.team === teamIndex)
        return {
          name: `Team ${String.fromCharCode(65 + teamIndex)}`,
          value:
            teamParticipants
              .map(
                (participant, index) =>
                  `${index + 1}. <@${participant.playerId}> - ${formatLeaderName(participant.civId, leaderDataVersion)}`,
              )
              .join('\n') || '`[empty]`',
          inline: true,
        }
      }),
    )
    const fields = [mapField, moderationField, ...teamFields].filter(
      (field): field is Exclude<typeof field, null> => field !== null,
    )
    return embed.fields(...fields)
  }

  const lines = participants
    .map(
      (participant, index) =>
        `${index + 1}. <@${participant.playerId}> - ${formatLeaderName(participant.civId, leaderDataVersion)}`,
    )
    .join('\n')

  const playerField = { name: 'Players', value: lines || '`[empty]`', inline: false }
  const fields = [mapField, moderationField, playerField].filter(
    (field): field is Exclude<typeof field, null> => field !== null,
  )
  return embed.fields(...fields)
}

function buildMapField(
  mapVoteResult?: ResolvedMapVoteResult | null,
): { name: string; value: string; inline: false } | null {
  if (!mapVoteResult) return null
  return {
    name: 'Map',
    value: formatMapVoteResultLabel(mapVoteResult.mapType, mapVoteResult.mapScript) || '`[unknown]`',
    inline: false,
  }
}

function lobbyReportedEmbed(
  mode: GameMode,
  participants: LobbyParticipant[],
  moderation?: ModerationContext,
  options: {
    reporter?: ReporterContext | null
    mapVoteResult?: ResolvedMapVoteResult | null
    leaderDataVersion?: LeaderDataVersion | null
    bbgBetaVersion?: string | null
    unranked?: boolean
  } = {},
  redDeath = false,
  targetSize?: number,
  civBlitz = false,
): Embed {
  const embed = baseLobbyEmbed(mode, 'reported', options.leaderDataVersion, {
    redDeath,
    civBlitz,
    targetSize,
    unranked: options.unranked,
    bbgBetaVersion: options.bbgBetaVersion,
    reporter: options.reporter,
  })
  const usesTeamRows = isTeamMode(mode) || participants.some(participant => participant.team != null)
  const description = usesTeamRows
    ? formatReportedTeamRows(participants, options.leaderDataVersion, options.unranked === true)
    : formatReportedFlatRows(participants, options.leaderDataVersion, options.unranked === true)
  const moderationField = buildModerationField(moderation)
  const mapField = buildMapField(options.mapVoteResult)

  embed.description(description || '`[empty]`')

  const fields = [mapField, moderationField].filter(
    (field): field is { name: string; value: string; inline: false } => field !== null,
  )

  return fields.length > 0 ? embed.fields(...fields) : embed
}

function formatReportedTeamRows(
  participants: LobbyParticipant[],
  leaderDataVersion?: LeaderDataVersion | null,
  unranked = false,
): string {
  const byTeam = new Map<number, LobbyParticipant[]>()

  for (const participant of participants) {
    if (participant.team == null) continue
    const teamParticipants = byTeam.get(participant.team) ?? []
    teamParticipants.push(participant)
    byTeam.set(participant.team, teamParticipants)
  }

  if (byTeam.size === 0) return ''

  const teams = [...byTeam.entries()]
    .map(([team, teamParticipants]) => ({
      team,
      placement: getTeamPlacement(teamParticipants),
      participants: [...teamParticipants].sort((a, b) => a.playerId.localeCompare(b.playerId)),
    }))
    .sort((a, b) => {
      const placementOrder = (a.placement ?? 99) - (b.placement ?? 99)
      if (placementOrder !== 0) return placementOrder
      return a.team - b.team
    })

  const lines: string[] = []

  teams.forEach((teamEntry, index) => {
    lines.push(`${formatPlacementCode(teamEntry.placement)} **${formatTeamName(teamEntry.team)}**`)

    for (const participant of teamEntry.participants) {
      lines.push(`\u00A0\u00A0\u00A0${formatReportedPlayerDetails(participant, leaderDataVersion, unranked)}`)
    }

    if (index < teams.length - 1) lines.push('')
  })

  return lines.join('\n')
}

function formatReportedFlatRows(
  participants: LobbyParticipant[],
  leaderDataVersion?: LeaderDataVersion | null,
  unranked = false,
): string {
  const ordered = [...participants].sort((a, b) => {
    const placementOrder = (a.placement ?? 99) - (b.placement ?? 99)
    if (placementOrder !== 0) return placementOrder
    return a.playerId.localeCompare(b.playerId)
  })

  return ordered
    .map(participant => {
      return `${formatPlacementCode(participant.placement)} ${formatReportedPlayerDetails(participant, leaderDataVersion, unranked)}`
    })
    .join('\n')
}

function getTeamPlacement(participants: LobbyParticipant[]): number | null {
  let placement: number | null = null

  for (const participant of participants) {
    if (participant.placement == null) continue
    placement = placement == null ? participant.placement : Math.min(placement, participant.placement)
  }

  return placement
}

function formatTeamName(team: number): string {
  return `Team ${String.fromCharCode(65 + team)}`
}

function formatPlacementCode(placement: number | null | undefined): string {
  if (placement == null) return '`#? `'
  return `\`${`#${placement}`.padEnd(3, ' ')}\``
}

function formatReportedPlayerDetails(
  participant: LobbyParticipant,
  leaderDataVersion?: LeaderDataVersion | null,
  unranked = false,
): string {
  const rating = formatReportedRating(participant, unranked)
  return `${rating} <@${participant.playerId}> - ${formatLeaderName(participant.civId, leaderDataVersion)}`
}

function formatReportedRating(participant: LobbyParticipant, unranked = false): string {
  if (participant.ratingPending) return '`Pending`'
  if (unranked) return formatUnrankedResultMarker(participant.placement)
  const publicChange = formatPublicRatingSnapshotChange(participant)
  if (publicChange != null) return publicChange

  if (
    participant.ratingBeforeMu == null ||
    participant.ratingBeforeSigma == null ||
    participant.ratingAfterMu == null ||
    participant.ratingAfterSigma == null
  ) {
    return '`   ?` ❔ `(   ?)`'
  }

  const before = displayRating(participant.ratingBeforeMu, participant.ratingBeforeSigma)
  const after = displayRating(participant.ratingAfterMu, participant.ratingAfterSigma)

  return formatDisplayRatingChange(before, after)
}

function buildReporterFooter(reporter?: ReporterContext | null): { text: string; icon_url?: string } | null {
  if (!reporter?.userId) return null

  const displayName = reporter.displayName?.trim() || null
  if (!displayName) return null
  const avatarUrl = reporter.avatarUrl?.trim() || undefined

  return {
    text: displayName,
    icon_url: avatarUrl,
  }
}

function formatLeaderName(civId: string | null, leaderDataVersion?: LeaderDataVersion | null): string {
  if (!civId) return '`[empty]`'
  try {
    const name = getLeader(civId, leaderDataVersion ?? 'live').name
    const emoji = leaderEmojiMention(civId)
    return emoji ? `${emoji} ${name}` : name
  } catch {
    return civId
  }
}

function layoutTeamFields(fields: TeamField[]): TeamField[] {
  if (fields.length !== 4) return fields

  return [fields[0]!, fields[1]!, blankInlineField(), fields[2]!, fields[3]!, blankInlineField()]
}

function blankInlineField(): TeamField {
  return { name: '\u200B', value: '\u200B', inline: true }
}

function buildModerationField(moderation?: ModerationContext): { name: string; value: string; inline: false } | null {
  if (!moderation) return null
  const reason = moderation.reason?.trim() || 'No reason.'
  const actor = moderation.actorId?.trim() ? `<@${moderation.actorId}>` : moderation.actorLabel?.trim() || 'System'
  return {
    name: 'Note',
    value: `${actor} - ${reason}`,
    inline: false,
  }
}

interface TeamField {
  name: string
  value: string
  inline: true
}
