import type { CivLeaderboardBoard } from '../embeds/civ-leaderboard.ts'
import type { DiscordMessagePayload } from '../services/discord/index.ts'
import type { CivLeaderboardModeScope, CivLeaderboardSource } from '../services/leaderboard/civ-snapshot.ts'
import type { Database } from '@civup/db'
import { Command, Option } from 'discord-hono'
import { createDb } from '@civup/db'
import { hasBetaLeaderData } from '@civup/game'
import * as m from '@civup/i18n/messages'
import { civLeaderboardPageEmbed, parseCivLeaderboardBoard } from '../embeds/civ-leaderboard.ts'
import { getKvStore } from '../services/kv/batch.ts'
import {
  CIV_LEADERBOARD_MODE_SCOPES,
  getStoredCivLeaderboardSnapshot,
  isCivLeaderboardStatsInitialized,
  rebuildCivLeaderboardSnapshot,
} from '../services/leaderboard/civ-snapshot.ts'
import { resDeferGeneralCommandResponse } from '../services/response/general.ts'
import { paginationComponents } from '../services/response/pagination.ts'
import { factory } from '../setup.ts'

const CIV_LEADERBOARD_UNAVAILABLE_MESSAGE = 'Civ leaderboard snapshot is not available yet.'
const CIV_LEADERBOARD_UNINITIALIZED_MESSAGE = 'Civ leaderboard history is not initialized yet.'
const CIV_LEADERBOARD_PAGINATION_NAMESPACE = 'civleaderboard'

const CIV_LEADERBOARD_MODE_CHOICES = [
  { name: 'Picked', value: 'picked' },
  { name: 'Win Rate', value: 'winrate' },
  { name: 'Banned', value: 'banned' },
] as const

const CIV_LEADERBOARD_SCOPE_CHOICES = [
  { name: 'All', value: 'all' },
  { name: 'Duel', value: 'duel' },
  { name: 'Duo', value: 'duo' },
  { name: 'Squad', value: 'squad' },
] as const

interface Var {
  mode?: string
  scope?: string
  version?: CivLeaderboardSource
}

export const command_civleaderboard = factory.command<Var>(
  new Command('civleaderboard', 'Show leader pick, win rate, and ban stats').options(
    new Option('mode', 'Civ leaderboard view').required().choices(...CIV_LEADERBOARD_MODE_CHOICES),
    new Option('scope', 'Civ leaderboard scope').choices(...CIV_LEADERBOARD_SCOPE_CHOICES),
    ...(hasBetaLeaderData
      ? [
          new Option('version', `${m.draft_setup_live()} / ${m.draft_setup_bbg_beta()}`).choices(
            { name: m.draft_setup_live(), value: 'live' },
            { name: m.draft_setup_beta(), value: 'beta' },
          ),
        ]
      : []),
  ),
  c => {
    const board = parseCivLeaderboardBoard(c.var.mode)
    if (!board) return c.res('Pick a civ leaderboard mode.')
    const modeScope = parseCivLeaderboardModeScope(c.var.scope) ?? 'all'

    const source = c.var.version === 'beta' ? 'beta' : 'live'
    return resDeferGeneralCommandResponse(c, async c => {
      const db = createDb(c.env.DB)
      const kv = getKvStore(c.env)
      return buildCivLeaderboardCommandPayload(db, kv, board, { modeScope, source })
    })
  },
)

export async function buildCivLeaderboardCommandPayload(
  db: Database,
  kv: KVNamespace,
  board: CivLeaderboardBoard | null,
  options: {
    source?: CivLeaderboardSource
    pageIndex?: number
    modeScope?: CivLeaderboardModeScope
  } = {},
): Promise<DiscordMessagePayload> {
  const modeScope = options.modeScope ?? 'all'
  const source = options.source ?? 'live'
  if (source === 'beta' && !hasBetaLeaderData) return unavailablePayload()
  const snapshot = await getOrRebuildCivLeaderboardSnapshot(db, kv, modeScope, source)
  if (!snapshot?.historyInitialized) return unavailablePayload(CIV_LEADERBOARD_UNINITIALIZED_MESSAGE)
  if (!board) return unavailablePayload('Pick a civ leaderboard mode.')

  const page = civLeaderboardPageEmbed(board, snapshot, {
    pageIndex: options.pageIndex,
    source,
  })
  return {
    embeds: [page.embed],
    components: paginationComponents({
      namespace: CIV_LEADERBOARD_PAGINATION_NAMESPACE,
      pageIndex: page.pageIndex,
      pageCount: page.pageCount,
      args: source === 'beta' ? [board, modeScope, source] : modeScope === 'all' ? [board] : [board, modeScope],
    }),
    allowed_mentions: { parse: [] },
  }
}

export function parseCivLeaderboardModeScope(value: string | undefined): CivLeaderboardModeScope | null {
  return CIV_LEADERBOARD_MODE_SCOPES.includes(value as CivLeaderboardModeScope)
    ? (value as CivLeaderboardModeScope)
    : null
}

export function isCivLeaderboardPaginationNamespace(value: string): boolean {
  return value === CIV_LEADERBOARD_PAGINATION_NAMESPACE
}

function unavailablePayload(content = CIV_LEADERBOARD_UNAVAILABLE_MESSAGE): DiscordMessagePayload {
  return {
    content,
    embeds: [],
    components: [],
    allowed_mentions: { parse: [] },
  }
}

async function getOrRebuildCivLeaderboardSnapshot(
  db: Database,
  kv: KVNamespace,
  modeScope: CivLeaderboardModeScope,
  source: CivLeaderboardSource,
) {
  const snapshot = await getStoredCivLeaderboardSnapshot(kv, modeScope, source)
  if (snapshot?.historyInitialized) return snapshot
  if (!(await isCivLeaderboardStatsInitialized(db))) return snapshot
  return rebuildCivLeaderboardSnapshot(db, kv, Date.now(), modeScope, source)
}
