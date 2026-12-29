import type { Env } from '../env.ts'
import type { AutomaticResultCommand } from '../session-runtime/automatic-results.ts'
import type { Hono } from 'hono'
import { CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { ArchiveError } from '../services/game-archive.ts'
import { parseAutomaticMatchResult } from '../session-runtime/automatic-result-normalization.ts'
import { readArchiveJson } from './game-archive.ts'
import { keepMatchMutationAlive } from './match.ts'

export function registerAutomaticResultRoutes(app: Hono<Env>) {
  const path = '/api/games/:sessionId/attempts/:attemptId/report'
  app.use(path, keepMatchMutationAlive)
  app.post(path, async c => {
    c.header('Cache-Control', 'private, no-store')
    // Native automatic reports require a verified Gau owner. Activity forwarding alone is not native pairing.
    const identity = c.get('accountIdentity')
    if (!identity?.accountId) return c.json({ error: 'Sign in to report this result automatically.' }, 401)
    if (!c.env.SessionDO || !c.env.CIVUP_SECRET?.trim())
      return c.json({ error: 'Automatic reporting is unavailable right now. Report the result manually.' }, 503)
    const sessionId = c.req.param('sessionId')
    const attemptId = c.req.param('attemptId')
    if (![sessionId, attemptId].every(id => id.length > 0 && id.length <= 128))
      return c.json({ error: 'Choose the current match before reporting its result.' }, 400)
    let value: unknown
    try {
      value = await readArchiveJson(c.req.raw)
    } catch (error) {
      const tooLarge = error instanceof ArchiveError && error.status === 413
      return c.json(
        {
          error: tooLarge
            ? 'This automatic result is too large. Report it manually.'
            : 'Could not read this automatic result. Check the result and report it manually.',
        },
        tooLarge ? 413 : 400,
      )
    }
    const result = parseAutomaticMatchResult(value)
    if (!result)
      return c.json({ error: 'Could not read this automatic result. Check the result and report it manually.' }, 400)
    const command: AutomaticResultCommand = {
      sessionId,
      attemptId,
      actorId: identity.userId,
      accountId: identity.accountId,
      result,
    }
    try {
      // No host/phase/attempt preflight: exact accepted retries must reach the receipt before current-state fences.
      const response = await c.env.SessionDO.get(c.env.SessionDO.idFromName(sessionId)).fetch(
        new Request('https://session/commands/automatic-result', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [CIVUP_INTERNAL_SECRET_HEADER]: c.env.CIVUP_SECRET },
          body: JSON.stringify(command),
        }),
      )
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', 'private, no-store')
      return new Response(response.body, { status: response.status, headers })
    } catch (error) {
      console.error(
        '[automatic-result] command delivery failed',
        { sessionId, attemptId, actorId: identity.userId },
        error,
      )
      return c.json({ error: 'Could not confirm this result. Check the match before trying again.' }, 503)
    }
  })
}
