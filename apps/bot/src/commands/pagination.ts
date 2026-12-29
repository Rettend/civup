import { Button } from 'discord-hono'
import { createDb } from '@civup/db'
import { parseCivLeaderboardBoard } from '../embeds/civ-leaderboard.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { PAGINATION_COMPONENT_ID, parsePaginationCustomId } from '../services/response/pagination.ts'
import { factory } from '../setup.ts'
import {
  buildCivLeaderboardCommandPayload,
  isCivLeaderboardPaginationNamespace,
  parseCivLeaderboardModeScope,
} from './civ-leaderboard.ts'
import {
  buildPlayerHistoryCommandPayload,
  isPlayerHistoryPaginationNamespace,
  parsePlayerHistoryPaginationArgs,
} from './history.ts'

export const component_pagination = factory.component(
  new Button(PAGINATION_COMPONENT_ID, 'Page', 'Secondary'),
  async c => {
    const request = parsePaginationCustomId(c.var.custom_id)
    if (!request) return c.flags('EPHEMERAL').res('This pagination control is invalid or expired.')

    if (isCivLeaderboardPaginationNamespace(request.namespace)) {
      const board = parseCivLeaderboardBoard(request.args[0])
      if (!board) return c.flags('EPHEMERAL').res('This civ leaderboard page is invalid or expired.')
      const modeScope = parseCivLeaderboardModeScope(request.args[1]) ?? 'all'

      const db = createDb(c.env.DB)
      const kv = getKvStore(c.env)
      const payload = await buildCivLeaderboardCommandPayload(db, kv, board, {
        pageIndex: request.pageIndex,
        modeScope,
        source: request.args[2] === 'beta' ? 'beta' : 'live',
      })
      return c.update().res({
        content: payload.content ?? undefined,
        embeds: payload.embeds,
        components: payload.components,
        allowed_mentions: payload.allowed_mentions,
      } as NonNullable<Parameters<typeof c.res>[0]>)
    }

    if (isPlayerHistoryPaginationNamespace(request.namespace)) {
      const state = parsePlayerHistoryPaginationArgs(request.args)
      if (!state) return c.flags('EPHEMERAL').res('This history page is invalid or expired.')

      const db = createDb(c.env.DB)
      const payload = await buildPlayerHistoryCommandPayload(db, state.playerId, state.mode, {
        pageIndex: request.pageIndex,
        season: state.season,
        teammateId: state.teammateId,
        opponentId: state.opponentId,
      })
      return c.update().res({
        content: payload.content ?? undefined,
        embeds: payload.embeds,
        components: payload.components,
        allowed_mentions: payload.allowed_mentions,
      } as NonNullable<Parameters<typeof c.res>[0]>)
    }

    return c.flags('EPHEMERAL').res('This pagination control is no longer supported.')
  },
)
