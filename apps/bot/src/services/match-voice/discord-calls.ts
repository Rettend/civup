import {
  createChannelMessage as rawCreateChannelMessage,
  discordApi as rawDiscordApi,
  DiscordApiError,
  editChannelMessage as rawEditChannelMessage,
} from '../discord/index.ts'

export const AUDIT_REASON = 'CivUp match voice'

/** Swappable in tests. */
export const matchVoiceDeps = { discordTimeoutMs: 10_000 }

/** What match voice Discord calls need. `signal` stops writes once the coordinator gave up on the operation. */
export interface DiscordCallEnv {
  DISCORD_TOKEN: string
  signal?: AbortSignal
}

export class MatchVoiceAbandonedError extends Error {
  constructor() {
    super('This voice work took too long and was stopped')
  }
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} took longer than ${matchVoiceDeps.discordTimeoutMs} ms`)),
      matchVoiceDeps.discordTimeoutMs,
    )
  })
  promise.catch(() => {})
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Discord reads give up after a while, including reading the answer, so one stuck request never holds up the
 * server's other voice work.
 */
export function discordApi<T = unknown>(...args: Parameters<typeof rawDiscordApi>): Promise<T | null> {
  return withTimeout(rawDiscordApi<T>(...args), `Discord ${args[1]}`)
}

export function createChannelMessage(...args: Parameters<typeof rawCreateChannelMessage>) {
  return withTimeout(rawCreateChannelMessage(...args), 'Discord post message')
}

export function editChannelMessage(...args: Parameters<typeof rawEditChannelMessage>) {
  return withTimeout(rawEditChannelMessage(...args), 'Discord edit message')
}

export type WriteOutcome = 'applied' | 'uncertain'

/** A 429 means Discord did not apply the change, so a short wait may be followed by a resend. */
const MAX_RATE_LIMIT_WAIT_MS = 5_000
const MAX_RATE_LIMIT_RETRIES = 3

function retryAfterMs(answer: { headers: Headers; text: string }): number | null {
  const header = Number(answer.headers.get('retry-after'))
  if (answer.headers.get('retry-after') != null && Number.isFinite(header)) return header * 1000
  try {
    const seconds = (JSON.parse(answer.text) as { retry_after?: unknown }).retry_after
    return typeof seconds === 'number' && Number.isFinite(seconds) ? seconds * 1000 : null
  } catch {
    return null
  }
}

/**
 * Sends one Discord change and gives up after a while, including reading the answer. A short rate limit is waited
 * out and the change sent again. Another 4xx answer throws, since Discord did not apply it. No answer in time, a
 * network error or a 5xx is uncertain: the change may still land later.
 */
export async function discordWrite(
  env: DiscordCallEnv,
  action: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  reason = AUDIT_REASON,
): Promise<{ outcome: WriteOutcome; data?: unknown }> {
  for (let retries = 0; ; retries++) {
    if (env.signal?.aborted) throw new MatchVoiceAbandonedError()
    const answer = await sendWrite(env, action, method, path, body, reason)
    if ('outcome' in answer) return answer
    if (answer.status === 429 && retries < MAX_RATE_LIMIT_RETRIES && !env.signal?.aborted) {
      const wait = retryAfterMs(answer)
      if (wait != null && wait >= 0 && wait <= MAX_RATE_LIMIT_WAIT_MS) {
        await new Promise(resolve => setTimeout(resolve, wait))
        continue
      }
    }
    throw new DiscordApiError(action, answer.status, answer.text)
  }
}

async function sendWrite(
  env: DiscordCallEnv,
  action: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown,
  reason: string,
): Promise<{ outcome: WriteOutcome; data?: unknown } | { status: number; headers: Headers; text: string }> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<null>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(null)
    }, matchVoiceDeps.discordTimeoutMs)
  })
  const send = async () => {
    const response = await fetch(`https://discord.com/api/v10${path}`, {
      method,
      headers: {
        'Authorization': `Bot ${env.DISCORD_TOKEN}`,
        'X-Audit-Log-Reason': encodeURIComponent(reason),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    })
    return { status: response.status, ok: response.ok, headers: response.headers, text: await response.text() }
  }
  let answer: { status: number; ok: boolean; headers: Headers; text: string } | null
  try {
    answer = await Promise.race([send(), timedOut])
  } catch (error) {
    console.warn(`[match-voice] no answer from Discord to ${action}; it may still apply`, error)
    return { outcome: 'uncertain' }
  } finally {
    clearTimeout(timer)
  }
  if (!answer) {
    console.warn(`[match-voice] Discord did not answer ${action} in time; it may still apply`)
    return { outcome: 'uncertain' }
  }
  if (answer.ok) {
    let data: unknown
    try {
      data = answer.text ? JSON.parse(answer.text) : undefined
    } catch {
      data = undefined
    }
    return { outcome: 'applied', data }
  }
  if (answer.status >= 500) {
    console.warn(`[match-voice] Discord failed to ${action} (${answer.status}); it may still apply`)
    return { outcome: 'uncertain' }
  }
  return { status: answer.status, headers: answer.headers, text: answer.text }
}
