import type { SeasonSelection } from '../services/season/selection.ts'
import type { Database } from '@civup/db'
import type { GameMode } from '@civup/game'
import type { PublicMatch, PublicMatchSummary } from '@civup/session/public-statistics'
import { Embed } from 'discord-hono'
import { inArray } from 'drizzle-orm'
import { players } from '@civup/db'
import { formatModeLabel, getLeader } from '@civup/game'
import { leaderEmojiMention } from '../constants/leader-emojis.ts'
import { listPublicMatches } from '../services/public-statistics/matches.ts'
import { summarizePlayerMatches } from '../services/public-statistics/summary.ts'
import { escapeMarkdown } from './format.ts'

const RECENT_MATCH_LIMIT = 5
const DISCORD_FIELD_LIMIT = 1024
const DISCORD_TITLE_LIMIT = 256

export interface HeadToHeadOptions {
  playerId: string
  withIds: string[]
  againstIds: string[]
  mode: GameMode | 'all'
  season: SeasonSelection
  leaderId?: string
}

export async function headToHeadEmbed(db: Database, options: HeadToHeadOptions): Promise<Embed> {
  const query = {
    season: options.season,
    mode: options.mode,
    playType: 'all' as const,
    playerId: options.playerId,
    leaderId: options.leaderId,
    withIds: options.withIds,
    againstIds: options.againstIds,
    limit: RECENT_MATCH_LIMIT,
  }
  const summary = await summarizePlayerMatches(db, query)
  const recent = summary.games > 0 ? (await listPublicMatches(db, query)).items : []
  const names = await loadPlayerNames(db, [options.playerId, ...options.withIds, ...options.againstIds])
  const nameOf = (playerId: string) => escapeMarkdown(names.get(playerId) ?? playerId)

  const embed = new Embed().title(formatTitle(options, nameOf)).color(0xc8aa6e)

  if (summary.games === 0) {
    const filtered = options.mode !== 'all' || options.season !== 'current' || options.leaderId != null
    embed.description(
      filtered
        ? 'No matches found between these players with these filters.'
        : 'No matches found between these players.',
    )
    return embed
  }

  embed.description(
    [`**${formatRecord(summary.wins, summary.losses, summary.winRate)}**`, formatFilterLine(options, summary)].join(
      '\n',
    ),
  )

  const fields: Array<{ name: string; value: string; inline?: boolean }> = []
  if (options.mode === 'all' && summary.byMode.length > 0) {
    fields.push({
      name: 'Modes',
      value: summary.byMode.map(mode => `${mode.modeLabel}: ${formatRecord(mode.wins, mode.losses)}`).join('\n'),
      inline: false,
    })
  }
  if (summary.leaders.length > 0) {
    fields.push({
      name: `${nameOf(options.playerId)}'s Leaders`.slice(0, DISCORD_TITLE_LIMIT),
      value: summary.leaders.map(formatLeaderLine).join('\n'),
      inline: false,
    })
  }
  const recentValue = formatRecentMatches(recent, options)
  if (recentValue) fields.push({ name: 'Recent Matches', value: recentValue, inline: false })
  if (fields.length > 0) embed.fields(...fields)
  if (summary.truncated) embed.footer({ text: 'Counts cover the latest 2,000 matches.' })
  return embed
}

export function formatRecord(wins: number, losses: number, winRate?: number | null): string {
  const record = `${wins} W, ${losses} L`
  return winRate == null ? record : `${record}, ${Math.round(winRate)}%`
}

export function formatNameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

async function loadPlayerNames(db: Database, playerIds: string[]): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: players.id, displayName: players.displayName })
    .from(players)
    .where(inArray(players.id, playerIds))
  return new Map(
    rows.flatMap(row => {
      const name = row.displayName?.replace(/\s+/g, ' ').trim()
      return name ? [[row.id, name] as const] : []
    }),
  )
}

function formatTitle(options: HeadToHeadOptions, nameOf: (playerId: string) => string): string {
  const side = formatNameList([nameOf(options.playerId), ...options.withIds.map(nameOf)])
  const title = `${side} vs ${formatNameList(options.againstIds.map(nameOf))}`
  return title.length <= DISCORD_TITLE_LIMIT ? title : `${title.slice(0, DISCORD_TITLE_LIMIT - 3)}...`
}

function formatFilterLine(options: HeadToHeadOptions, summary: PublicMatchSummary): string {
  const parts = [summary.season.label]
  if (options.mode !== 'all') parts.push(formatModeLabel(options.mode, options.mode))
  if (options.leaderId) parts.push(formatLeaderName(options.leaderId))
  return parts.join(', ')
}

function formatLeaderLine(leader: { leaderId: string; games: number; wins: number }): string {
  const games = leader.games === 1 ? '1 game' : `${leader.games} games`
  return `${formatLeaderName(leader.leaderId)}, ${games}, ${leader.wins} W`
}

function formatRecentMatches(matches: readonly PublicMatch[], options: HeadToHeadOptions): string {
  const lines: string[] = []
  for (const match of matches) {
    const line = formatRecentMatch(match, options)
    if ([...lines, line].join('\n').length > DISCORD_FIELD_LIMIT) break
    lines.push(line)
  }
  return lines.join('\n')
}

function formatRecentMatch(match: PublicMatch, options: HeadToHeadOptions): string {
  const self = match.participants.find(participant => participant.playerId === options.playerId)
  const opponents = options.againstIds.flatMap(
    id => match.participants.find(participant => participant.playerId === id) ?? [],
  )
  const compact = opponents.length > 1
  const leaders = `${formatLeaderLabel(self?.leaderId ?? null, false)} vs ${opponents
    .map(opponent => formatLeaderLabel(opponent.leaderId, compact))
    .join(' ')}`
  const timestamp = Math.floor((match.completedAt ?? match.createdAt) / 1000)
  const result = formatMatchResult(self?.team ?? null, self?.placement ?? null, opponents)
  return [`<t:${timestamp}:d>`, match.modeLabel, `**${result}**`, leaders, `\`${match.id}\``].join(' ')
}

function formatMatchResult(
  team: number | null,
  placement: number | null,
  opponents: ReadonlyArray<{ placement: number | null }>,
): string {
  if (placement == null) return '?'
  if (team == null && opponents.length > 0) {
    const placements = opponents.flatMap(opponent => (opponent.placement == null ? [] : [opponent.placement]))
    const best = placements.length > 0 ? Math.min(...placements) : null
    if (best == null) return '?'
    return placement < best ? 'W' : 'L'
  }
  return placement === 1 ? 'W' : 'L'
}

function formatLeaderLabel(leaderId: string | null, compact: boolean): string {
  if (!leaderId) return '▫️'
  const emoji = leaderEmojiMention(leaderId)
  if (compact && emoji) return emoji
  return formatLeaderName(leaderId)
}

function formatLeaderName(leaderId: string): string {
  const emoji = leaderEmojiMention(leaderId)
  const name = leaderDisplayName(leaderId)
  return emoji ? `${emoji} ${name}` : name
}

function leaderDisplayName(leaderId: string): string {
  try {
    return getLeader(leaderId).name
  } catch {
    try {
      return getLeader(leaderId, 'beta').name
    } catch {
      return leaderId
    }
  }
}
