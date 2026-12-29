import type { Env } from '../env.ts'
import type { CivLeaderboardModeScope } from '../services/leaderboard/civ-snapshot.ts'
import type { PublicLeaderScope } from '@civup/session/public-statistics'
import { Hono } from 'hono'
import { createDb } from '@civup/db'
import { getLeaders, hasBetaLeaderData, isLeaderDataVersion, parseLeaderboardMode } from '@civup/game'
import { readBenchmarks } from '../services/benchmarks.ts'
import { CIV_LEADERBOARD_MODE_SCOPES } from '../services/leaderboard/civ-snapshot.ts'
import {
  getPublicLeaderboard,
  getPublicOverallLeaderboard,
  LEADERBOARD_PAGE_DEFAULT_LIMIT,
  LEADERBOARD_PAGE_MAX_LIMIT,
} from '../services/public-statistics/leaderboard.ts'
import {
  getPublicLeaderDetail,
  getPublicPlayerLeader,
  listPublicLeaders,
} from '../services/public-statistics/leaders.ts'
import { getPublicMatch, listPublicMatches } from '../services/public-statistics/matches.ts'
import { getPublicPlayerMatchups } from '../services/public-statistics/matchups.ts'
import {
  getPublicPlayerProfile,
  getPublicPlayerSummaries,
  PLAYER_SUMMARY_PAGE_MAX_PLAYERS,
} from '../services/public-statistics/players.ts'
import {
  boundedInteger,
  matchQuery,
  publicId,
  PublicStatisticsError,
  statisticsFilter,
  validateQuery,
} from '../services/public-statistics/query.ts'
import { getPublicRatingHistory, RATING_HISTORY_MAX_GAMES } from '../services/public-statistics/rating-history.ts'
import { searchPublicPlayers } from '../services/public-statistics/search.ts'
import { summarizePlayerMatches } from '../services/public-statistics/summary.ts'
import { SeasonSelectionError } from '../services/season/selection.ts'

const prefix = '/api/public/statistics'
const leaderIds = new Set([...getLeaders('live'), ...getLeaders('beta')].map(leader => leader.id))

export function registerPublicStatisticsRoutes(app: Hono<Env>) {
  const routes = new Hono<Env>()
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('Access-Control-Allow-Origin', '*')
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.json({ error: 'This page is read-only.' }, 405)
    await next()
    if (c.res.ok) c.header('Cache-Control', 'public, max-age=30, stale-while-revalidate=60')
  })
  routes.onError((error, c) => {
    if (error instanceof PublicStatisticsError) return c.json({ error: error.message }, error.status)
    if (error instanceof SeasonSelectionError) return c.json({ error: 'Season not found.' }, 404)
    console.error('[public-statistics]', c.req.path, error)
    return c.json({ error: 'Could not load these statistics.' }, 503)
  })
  routes.get('/benchmarks/:leader', async c => {
    validateQuery(c.req.queries(), ['mode', 'rankBand', 'speed'])
    const leader = c.req.param('leader')
    const query = c.req.query()
    if (!/^LEADER_[A-Z0-9_]{1,120}$/.test(leader)) throw new PublicStatisticsError('Choose a valid leader.')
    if (query.mode !== undefined && !['duel', 'duo', 'squad', 'ffa'].includes(query.mode))
      throw new PublicStatisticsError('Choose a supported match mode.')
    if (
      query.rankBand !== undefined &&
      (!query.mode || !['squire', 'gladiator', 'legion', 'elite'].includes(query.rankBand))
    )
      throw new PublicStatisticsError('Choose a match mode and rank.')
    if (query.speed !== undefined && !/^[a-z0-9_]{1,64}$/i.test(query.speed))
      throw new PublicStatisticsError('Choose a valid game speed.')
    return c.json(await readBenchmarks(c.env.KV, leader, query))
  })
  routes.get('/matches', async c => {
    validateQuery(c.req.queries(), [
      'season',
      'mode',
      'playType',
      'playerId',
      'leaderId',
      'from',
      'to',
      'with',
      'against',
      'limit',
      'cursor',
    ])
    return c.json(await listPublicMatches(createDb(c.env.DB), matchQuery(c.req.query())))
  })
  routes.get('/matches/summary', async c => {
    validateQuery(c.req.queries(), [
      'season',
      'mode',
      'playType',
      'playerId',
      'leaderId',
      'from',
      'to',
      'with',
      'against',
    ])
    return c.json(await summarizePlayerMatches(createDb(c.env.DB), matchQuery(c.req.query())))
  })
  routes.get('/matches/:matchId', async c => {
    validateQuery(c.req.queries(), [])
    return c.json(await getPublicMatch(createDb(c.env.DB), publicId(c.req.param('matchId'), 'match')))
  })
  routes.get('/players', async c => {
    validateQuery(c.req.queries(), ['ids', 'season', 'mode'])
    const { ids = '', season, mode } = c.req.query()
    const leaderboardMode = parseLeaderboardMode(mode)
    if (!leaderboardMode) throw new PublicStatisticsError('Choose Duel, Duo, Squad, FFA, or Red Death.')
    const playerIds = ids.split(',')
    if (!ids || playerIds.length > PLAYER_SUMMARY_PAGE_MAX_PLAYERS)
      throw new PublicStatisticsError(`Choose from 1 to ${PLAYER_SUMMARY_PAGE_MAX_PLAYERS} players.`)
    return c.json(
      await getPublicPlayerSummaries(
        createDb(c.env.DB),
        c.env.KV,
        c.env.ALLOWED_DISCORD_GUILD_ID,
        playerIds.map(id => publicId(id, 'player')),
        {
          season: statisticsFilter(season === undefined ? {} : { season }).season,
          mode: leaderboardMode,
        },
      ),
    )
  })
  routes.get('/search/players', async c => {
    validateQuery(c.req.queries(), ['q'])
    return c.json(await searchPublicPlayers(createDb(c.env.DB), c.req.query('q') ?? ''))
  })
  routes.get('/leaderboards/:mode', async c => {
    validateQuery(c.req.queries(), ['season', 'offset', 'limit', 'player'])
    const overall = c.req.param('mode') === 'overall'
    const mode = overall ? null : parseLeaderboardMode(c.req.param('mode'))
    if (!overall && !mode) throw new PublicStatisticsError('Choose Overall, Duel, Duo, Squad, FFA, or Red Death.')
    const { season, offset, limit, player } = c.req.query()
    const selection = statisticsFilter(season === undefined ? {} : { season }).season
    if (selection === 'all') throw new PublicStatisticsError('Choose Current or a season number.')
    const query = {
      season: selection,
      offset: boundedInteger(offset, 0, 0, 100_000),
      limit: boundedInteger(limit, LEADERBOARD_PAGE_DEFAULT_LIMIT, 1, LEADERBOARD_PAGE_MAX_LIMIT),
      playerId: player === undefined ? undefined : publicId(player, 'player'),
    }
    const db = createDb(c.env.DB)
    return c.json(
      mode
        ? await getPublicLeaderboard(db, c.env.KV, c.env.ALLOWED_DISCORD_GUILD_ID, mode, query)
        : await getPublicOverallLeaderboard(db, c.env.KV, c.env.ALLOWED_DISCORD_GUILD_ID, query),
    )
  })
  routes.get('/players/:playerId', async c => {
    validateQuery(c.req.queries(), ['season', 'mode', 'playType'])
    return c.json(
      await getPublicPlayerProfile(
        createDb(c.env.DB),
        c.env.KV,
        c.env.ALLOWED_DISCORD_GUILD_ID,
        publicId(c.req.param('playerId'), 'player'),
        statisticsFilter(c.req.query()),
      ),
    )
  })
  routes.get('/players/:playerId/matchups', async c => {
    validateQuery(c.req.queries(), ['season', 'mode', 'playType'])
    return c.json(
      await getPublicPlayerMatchups(
        createDb(c.env.DB),
        publicId(c.req.param('playerId'), 'player'),
        statisticsFilter(c.req.query()),
      ),
    )
  })
  routes.get('/players/:playerId/rating-history', async c => {
    validateQuery(c.req.queries(), ['season', 'mode', 'games'])
    const { season, mode, games = '20' } = c.req.query()
    const leaderboardMode = parseLeaderboardMode(mode)
    if (!leaderboardMode) throw new PublicStatisticsError('Choose Duel, Duo, Squad, FFA, or Red Death.')
    if (games !== '20' && games !== '50' && games !== '100' && games !== 'all')
      throw new PublicStatisticsError('Choose the last 20, 50, or 100 games, or all games.')
    return c.json(
      await getPublicRatingHistory(
        createDb(c.env.DB),
        c.env.KV,
        c.env.ALLOWED_DISCORD_GUILD_ID,
        publicId(c.req.param('playerId'), 'player'),
        {
          season: statisticsFilter(season === undefined ? {} : { season }).season,
          mode: leaderboardMode,
          games: games === 'all' ? RATING_HISTORY_MAX_GAMES : Number(games),
        },
      ),
    )
  })
  routes.get('/players/:playerId/leaders/:leaderId', async c => {
    validateQuery(c.req.queries(), ['season', 'mode', 'playType'])
    const leaderId = publicId(c.req.param('leaderId'), 'leader')
    if (!leaderIds.has(leaderId)) throw new PublicStatisticsError('Leader not found.', 404)
    return c.json(
      await getPublicPlayerLeader(
        createDb(c.env.DB),
        publicId(c.req.param('playerId'), 'player'),
        leaderId,
        statisticsFilter(c.req.query()),
      ),
    )
  })
  routes.get('/leaders', async c => {
    validateQuery(c.req.queries(), ['scope', 'sort', 'offset', 'limit', 'version'])
    const { scope = 'all', sort = 'picks', offset, limit, version = 'live' } = c.req.query()
    if (!isLeaderDataVersion(version)) throw new PublicStatisticsError('Choose Live or Beta.')
    if (version === 'beta' && !hasBetaLeaderData) throw new PublicStatisticsError('BBG Beta is unavailable.')
    if (!CIV_LEADERBOARD_MODE_SCOPES.includes(scope as CivLeaderboardModeScope))
      throw new PublicStatisticsError('Choose All, Duel, Duo, or Squad.')
    if (sort !== 'tier' && sort !== 'picks' && sort !== 'bans' && sort !== 'winRate')
      throw new PublicStatisticsError('Sort by tier, picks, bans, or win rate.')
    return c.json(
      await listPublicLeaders(
        c.env.KV,
        scope as CivLeaderboardModeScope,
        sort,
        boundedInteger(offset, 0, 0, 1000),
        boundedInteger(limit, 20, 1, 200),
        version,
      ),
    )
  })
  routes.get('/leaders/:leaderId', async c => {
    validateQuery(c.req.queries(), ['season', 'scope'])
    const leaderId = publicId(c.req.param('leaderId'), 'leader')
    if (!leaderIds.has(leaderId)) throw new PublicStatisticsError('Leader not found.', 404)
    const { season, scope = 'all' } = c.req.query()
    if (!['all', 'duel', 'duo', 'squad', 'ffa'].includes(scope))
      throw new PublicStatisticsError('Choose All, Duel, Duo, Squad, or FFA.')
    return c.json(
      await getPublicLeaderDetail(
        createDb(c.env.DB),
        leaderId,
        statisticsFilter(season === undefined ? {} : { season }).season,
        scope as PublicLeaderScope,
      ),
    )
  })
  app.route(prefix, routes)
}
