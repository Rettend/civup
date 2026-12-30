import type { Env } from '../env.ts'
import type { Hono } from 'hono'
import { getSessionTokenFromRequest } from '@rttnd/gau/core'
import { desc, eq } from 'drizzle-orm'
import { bodyLimit } from 'hono/body-limit'
import { createDb, matchChangeAudit, matches, matchParticipants, sessionDirectory } from '@civup/db'
import { isTeamMode, parseGameMode, teamCount, teamSize } from '@civup/game'
import { isManualReportDraftData } from '../services/match/draft-data.ts'
import { matchResultToken } from '../session-runtime/match-changes.ts'

const windowMs = 48 * 60 * 60 * 1000
const path = '/api/match/:matchId/votes'

function isPick(value: unknown): value is { team: number; playerId: string | null } {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.keys(value).length === 2 &&
    'team' in value &&
    Number.isSafeInteger(value.team) &&
    'playerId' in value &&
    (typeof value.playerId === 'string' || value.playerId === null)
  )
}

export function registerMatchVoteRoutes(app: Hono<Env>) {
  app.on(
    ['GET', 'POST'],
    path,
    bodyLimit({ maxSize: 1024, onError: c => c.json({ error: 'Choose one player at a time.' }, 413) }),
    async c => {
      c.header('Cache-Control', 'private, no-store')
      const voterId = c.get('accountIdentity')?.userId
      const request = c.req.raw
      if (
        !voterId ||
        getSessionTokenFromRequest(request).source !== 'bearer' ||
        request.headers.has('Origin') ||
        request.headers.has('X-CivUp-Activity-Session')
      )
        return c.json({ error: 'Sign in to the CivUp app to vote.' }, 401)

      const bucket = c.env.AUTOSAVE_UPLOADS
      const matchId = c.req.param('matchId')
      if (!bucket) return c.json({ error: 'Voting is unavailable.' }, 404)
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(matchId)) return c.json({ error: 'This match is unavailable.' }, 403)

      const saving = c.req.method === 'POST'
      const pick: unknown = saving ? await c.req.json().catch(() => null) : null
      if (saving && !isPick(pick)) return c.json({ error: 'Choose a team and a player, or skip that team.' }, 400)

      try {
        const db = createDb(c.env.DB)
        const [[match], players, [change], [session]] = await db.batch([
          db.select().from(matches).where(eq(matches.id, matchId)),
          db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId)),
          db
            .select({ revision: matchChangeAudit.revision, appliedAt: matchChangeAudit.appliedAt })
            .from(matchChangeAudit)
            .where(eq(matchChangeAudit.matchId, matchId))
            .orderBy(desc(matchChangeAudit.revision))
            .limit(1),
          db
            .select({ guildId: sessionDirectory.guildId, phase: sessionDirectory.phase })
            .from(sessionDirectory)
            .where(eq(sessionDirectory.matchId, matchId))
            .limit(1),
        ])
        if (
          !match ||
          match.isOld ||
          (session?.guildId && session.guildId !== c.env.ALLOWED_DISCORD_GUILD_ID) ||
          (!session && !isManualReportDraftData(match.draftData))
        )
          return c.json({ error: 'This match is unavailable.' }, 403)
        const voter = players.find(p => p.playerId === voterId)
        if (!voter) return c.json({ error: 'Only players in this match can vote.' }, 403)
        if (match.status === 'cancelled' || session?.phase === 'cancelled')
          return c.json({ error: 'This match was cancelled.' }, 409)
        const mode = parseGameMode(match.gameMode)
        if (!mode || !isTeamMode(mode)) return c.json({ error: 'Voting is only available for team matches.' }, 409)
        const teams = [...new Set(players.map(p => p.team).filter(t => t !== null))]
        if (
          match.status !== 'completed' ||
          !match.completedAt ||
          (session && session.phase !== 'reported') ||
          (change && change.appliedAt == null) ||
          players.some(p => p.placement == null || p.team == null) ||
          teams.length !== teamCount(mode, players.length) ||
          new Set(players.map(p => p.playerId)).size !== players.length ||
          teams.some(team => players.filter(p => p.team === team).length !== teamSize(mode))
        )
          return c.json({ error: 'Voting is unavailable until the match result is confirmed.' }, 409)

        const eligible = teams.filter(team => mode !== '2v2' || team !== voter.team)
        const result = await matchResultToken(match, players)
        const revision = change?.revision ?? 0
        // Never update another team's pick or carry an earlier result's votes into a correction.
        const prefix = `match-votes/v1/${matchId}/${revision}-${result}/${voterId}/`
        const now = Date.now()
        const open = now >= match.completedAt && now < match.completedAt + windowMs

        if (isPick(pick)) {
          if (!open) return c.json({ error: 'Voting has closed for this match.' }, 409)
          const { team, playerId } = pick
          if (playerId === voterId) return c.json({ error: 'You cannot vote for yourself.' }, 400)
          if (!eligible.includes(team)) return c.json({ error: 'You cannot vote for this team.' }, 400)
          if (playerId !== null && !players.some(p => p.team === team && p.playerId === playerId))
            return c.json({ error: 'Choose a player on that team.' }, 400)
          if (playerId === null) {
            await bucket.delete(prefix + team)
          } else {
            const vote = JSON.stringify({
              matchId,
              revision,
              result,
              reportedAt: match.completedAt,
              voterId,
              team,
              playerId,
              votedAt: now,
            })
            await bucket.put(prefix + team, vote, { customMetadata: { vote } })
          }
          return c.body(null, 204)
        }

        const picks = await Promise.all(
          eligible.map(async team => {
            const object = await bucket.get(prefix + team)
            const playerId = object ? (await object.json<{ playerId: string }>()).playerId : null
            return [team, players.find(p => p.team === team && p.playerId === playerId)?.playerId ?? null]
          }),
        )
        return c.json({ open, picks: Object.fromEntries(picks) })
      } catch {
        console.error('[match-votes]', c.req.method, matchId)
        return c.json({ error: saving ? 'Could not save your vote.' : 'Could not load your votes.' }, 503)
      }
    },
  )
}
