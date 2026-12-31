import type { VoiceErrorCode } from '@civup/session'

interface AccountProxyEnv {
  ACTIVITY_PUBLIC_ORIGIN?: string
  BOT?: Fetcher
}

export const ACCOUNT_SESSION_COOKIES = ['__Host-gau-session', '__gau-session-token']
/** Set by the Activity worker's own browser sign-in; see browser-auth.ts. */
export const BROWSER_SESSION_COOKIE = '__Host-civup-session'
const segment = '[A-Za-z0-9_-]{1,160}'
const reads = new RegExp(
  `^/api/(?:sessions(?:/${segment})?|activity/(?:session/${segment}|channel/${segment}|launch/${segment}/${segment}|admin/(?:capabilities|rating-maintenance|player-data-export|player-data-export-estimate))|match/(?:state/${segment}|user/${segment}|${segment}(?:/civblitz/download)?)|lobby/(?:user/${segment}|${segment})|lobby-ranks/${segment}/${segment}|uploads/(?:autosaves(?:/${segment}/download)?|player-data-export/download))$`,
)
const writes = new RegExp(
  `^/api/(?:sessions(?:/${segment}/join)?|activity/(?:target|admin/(?:rating-maintenance|division-roles))|match/${segment}/(?:report|scrub)|lobby/${segment}/(?:config|mode|place|remove|transfer-host|arrange|start|repeat-draft|cancel)|uploads/(?:player-data-export|autosaves/(?:init|${segment}/(?:complete|abort|reparse))))$`,
)
const parts = new RegExp(`^/api/uploads/autosaves/${segment}/parts/\\d+$`)
const removals = new RegExp(`^/api/uploads/autosaves/${segment}$`)
const gameReads = new RegExp(
  `^/api/(?:games/(?:current-capture-context|save-requests|${segment}/(?:capture-context|lobby-context|analysis-review))|game-artifacts/${segment})$`,
)
const gameWrites = new RegExp(
  `^/api/(?:games/${segment}/(?:attempts(?:/${segment}/(?:uploads|report|analysis))?|automatic-attempt|civ-lobby|save-requests/\\d{1,5})|games/save-requests/${segment}|game-artifacts/${segment}/analyze|external-games(?:/${segment}/uploads)?)$`,
)
const socialReads = new RegExp(
  `^/api/social/(?:me|players|friends|controls|presence|preferences|inbox(?:/counts)?|invites/${segment}|sessions/${segment}/chat(?:/audit)?)$`,
)
const socialWrites = new RegExp(
  `^/api/social/(?:friends/requests(?:/${segment}/accept)?|presence|inbox/read|invites(?:/${segment}/respond)?|sessions/${segment}/chat(?:/moderation)?)$`,
)
const socialUpdates = new RegExp(`^/api/social/(?:privacy|preferences|controls/${segment})$`)
const socialRemovals = new RegExp(`^/api/social/(?:friends/(?:requests/)?${segment}|invites/${segment})$`)
const matchVotes = new RegExp(`^/api/match/${segment}/votes$`)
const changeReads = new RegExp(
  `^/api/(?:match/${segment}/changes(?:/history)?|match-notifications|moderation/(?:activity-features|matches(?:/${segment})?/audit|accounts(?:/audit)?))$`,
)
const changeWrites = new RegExp(
  `^/api/(?:match/${segment}/changes|match-notifications/${segment}/\\d+/read|moderation/(?:activity-features|accounts/${segment}/role|players/${segment}/trophies))$`,
)
const trophyRemovals = new RegExp(`^/api/moderation/players/${segment}/trophies/${segment}$`)
const voiceReads = new RegExp(`^/api/sessions/${segment}/voice$`)
const voiceWrites = new RegExp(`^/api/sessions/${segment}/voice/(?:venue|moderation)$`)
const lobbyFill = /^\/api\/lobby\/(?:ffa|1v1|2v2|3v3|4v4|5v5|6v6)\/fill-test$/

export function isNativeVoiceRequest(method: string, path: string): boolean {
  return (
    (method === 'GET' &&
      (path === '/api/discord-sdk/config' || new RegExp(`^/api/sessions/${segment}/voice/descriptor$`).test(path))) ||
    (method === 'POST' &&
      (['/api/discord-sdk/token', '/api/discord-sdk/token/refresh'].includes(path) ||
        new RegExp(`^/api/sessions/${segment}/voice/admission$`).test(path))) ||
    (method === 'DELETE' && new RegExp(`^/api/sessions/${segment}/voice/admission$`).test(path))
  )
}

export function isClientApiRequest(method: string, path: string): boolean {
  return (
    ((method === 'GET' || method === 'POST') && lobbyFill.test(path)) ||
    (method === 'GET' &&
      (reads.test(path) ||
        gameReads.test(path) ||
        socialReads.test(path) ||
        changeReads.test(path) ||
        voiceReads.test(path))) ||
    (method === 'POST' &&
      (writes.test(path) ||
        gameWrites.test(path) ||
        socialWrites.test(path) ||
        changeWrites.test(path) ||
        voiceWrites.test(path))) ||
    (method === 'PUT' && (parts.test(path) || socialUpdates.test(path))) ||
    (method === 'DELETE' && (removals.test(path) || socialRemovals.test(path) || trophyRemovals.test(path)))
  )
}

export function hasAccountCredentials(request: Request): boolean {
  return (
    request.headers.get('Authorization')?.startsWith('Bearer ') === true ||
    (request.headers.get('Cookie') ?? '')
      .split(';')
      .some(cookie => ACCOUNT_SESSION_COOKIES.some(name => cookie.trim().startsWith(`${name}=`)))
  )
}

function failure(message: string, status: number) {
  return Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } })
}
function voiceFailure(message: string, status: number, code: VoiceErrorCode) {
  return Response.json({ error: message, code }, { status, headers: { 'Cache-Control': 'no-store' } })
}

/** Account credentials are verified by BOT, never converted into trusted headers by this proxy. */
export async function proxyAccountTransport(request: Request, env: AccountProxyEnv): Promise<Response | null> {
  const url = new URL(request.url)
  const nativeVoice =
    url.pathname.startsWith('/api/discord-sdk/') || /\/voice\/(descriptor|admission)$/.test(url.pathname)
  if (nativeVoice) {
    if (!isNativeVoiceRequest(request.method, url.pathname))
      return voiceFailure('This voice action is not available.', 404, 'invalid_voice_request')
    if (
      !/^Bearer [^\s]+$/.test(request.headers.get('Authorization') ?? '') ||
      request.headers.has('Origin') ||
      url.search
    )
      return voiceFailure('Open Discord voice and friends from the desktop app.', 403, 'voice_forbidden')
    if (!env.BOT) return voiceFailure('Could not reach match voice right now.', 503, 'voice_unavailable')
    let body: ArrayBuffer | undefined
    try {
      body = ['POST', 'DELETE'].includes(request.method) ? await boundedNativeBody(request.body, 16 * 1024) : undefined
    } catch {
      return voiceFailure(
        'This voice action could not be read. Try it again from the app.',
        400,
        'invalid_voice_request',
      )
    }
    let stage = 'request'
    try {
      const forwarded = new Request(`https://bot.internal${url.pathname}`, {
        method: request.method,
        headers: {
          'Authorization': request.headers.get('Authorization')!,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body,
        // Workers support manual/follow only. Refuse redirects below rather than following credentials.
        redirect: 'manual',
      })
      stage = 'fetch'
      const upstream = await env.BOT.fetch(forwarded)
      stage = 'response'
      if (upstream.status >= 300 && upstream.status < 400)
        return voiceFailure('Could not reach match voice right now.', 503, 'voice_unavailable')
      const headers = new Headers({
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      })
      const retryAfter = upstream.headers.get('Retry-After')
      if (retryAfter) headers.set('Retry-After', retryAfter)
      return new Response(await boundedNativeBody(upstream.body, 128 * 1024), {
        status: upstream.status,
        headers,
      })
    } catch {
      // Exceptions may contain provider tokens or request details. Log only this fixed diagnostic context.
      console.error('[account:voice-proxy]', { method: request.method, stage })
      return voiceFailure('Could not reach match voice right now.', 503, 'voice_unavailable')
    }
  }
  const accountRoute = url.pathname.startsWith('/api/account/')
  const embedded = request.headers.has('X-CivUp-Activity-Session') || url.searchParams.has('activitySession')
  // Browser players signed in through the Activity worker carry its own session cookie instead.
  const browserSession = (request.headers.get('Cookie') ?? '')
    .split(';')
    .some(cookie => cookie.trim().startsWith(`${BROWSER_SESSION_COOKIE}=`))
  if (
    !accountRoute &&
    !embedded &&
    !browserSession &&
    !hasAccountCredentials(request) &&
    /^\/api\/browser\/(session|channel)\/[^/]+$/.test(url.pathname)
  )
    return failure('Sign in with Discord to continue.', 401)
  if (!accountRoute && (embedded || !hasAccountCredentials(request))) return null
  const socket = /^\/api\/parties\/(session|activity|main)\/[A-Za-z0-9_-]{1,160}\/?$/.test(url.pathname)
  const bootstrap = /^\/api\/browser\/(session|channel)\/[A-Za-z0-9_-]{1,160}$/.test(url.pathname)
  let allowed = false
  if (accountRoute) {
    allowed =
      (request.method === 'GET' &&
        /^\/api\/account\/(discord|session|link\/steam|callback\/(discord|steam))$/.test(url.pathname)) ||
      (request.method === 'POST' &&
        /^\/api\/account\/(token|signout|link\/steam|unlink\/(discord|steam))$/.test(url.pathname))
  } else if (socket) {
    allowed = request.method === 'GET' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
  } else if (matchVotes.test(url.pathname)) {
    allowed =
      (request.method === 'GET' || request.method === 'POST') &&
      !url.search &&
      !request.headers.has('Origin') &&
      /^Bearer [^\s]+$/.test(request.headers.get('Authorization') ?? '')
  } else if (bootstrap) {
    allowed = request.method === 'GET'
  } else {
    allowed = isClientApiRequest(request.method, url.pathname)
  }
  if (!allowed)
    return accountRoute || url.pathname.startsWith('/api/') ? failure('This action is not available.', 404) : null
  if (!env.BOT || !env.ACTIVITY_PUBLIC_ORIGIN) return failure('Could not reach CivUp right now.', 503)
  const origin = request.headers.get('Origin')
  if (origin && origin !== env.ACTIVITY_PUBLIC_ORIGIN) return failure('This request is not allowed.', 403)
  const unsafe = !['GET', 'HEAD'].includes(request.method) || socket || url.pathname === '/api/account/link/steam'
  const bearer = request.headers.get('Authorization')?.startsWith('Bearer ')
  let sameOriginLink = false
  try {
    sameOriginLink =
      request.method === 'GET' &&
      url.pathname === '/api/account/link/steam' &&
      !origin &&
      request.headers.get('Sec-Fetch-Site') === 'same-origin' &&
      new URL(request.headers.get('Referer') ?? '').origin === env.ACTIVITY_PUBLIC_ORIGIN
  } catch {}
  if (
    unsafe &&
    hasAccountCredentials(request) &&
    !bearer &&
    origin !== env.ACTIVITY_PUBLIC_ORIGIN &&
    !sameOriginLink &&
    !accountRouteHasHandoff(url)
  )
    return failure('This request is not allowed.', 403)
  const headers = new Headers()
  for (const name of [
    'accept',
    'content-type',
    'authorization',
    'origin',
    'referer',
    'sec-fetch-site',
    'upgrade',
    'connection',
    'sec-websocket-key',
    'sec-websocket-version',
    'sec-websocket-protocol',
    'sec-websocket-extensions',
  ]) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }
  const cookies = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map(cookie => cookie.trim())
    .filter(cookie => /^__(?:Host-)?gau-[A-Za-z0-9_-]+=/.test(cookie))
    .join('; ')
  if (cookies) headers.set('Cookie', cookies)
  const forward = async (path: string) =>
    env.BOT!.fetch(
      new Request(`https://bot.internal${path}`, {
        method: request.method,
        headers,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
        redirect: 'manual',
      }),
    )
  try {
    if (bootstrap) {
      const session = await forward('/api/account/session')
      if (!session.ok) return safeResponse(session)
      const data = await session.json<{
        user?: { playerId: string; displayName: string | null; avatarUrl: string | null } | null
      }>()
      if (!data.user) return failure('Sign in with Discord to continue.', 401)
      const context = await forward(`${url.pathname.replace('/api/browser/', '/api/activity/')}${url.search}`)
      if (!context.ok) return safeResponse(context)
      return Response.json(
        {
          identity: { userId: data.user.playerId, displayName: data.user.displayName, avatarUrl: data.user.avatarUrl },
          context: await context.json(),
        },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }
    let path = url.pathname
    if (socket) {
      path = path.replace('/api/parties/', '/parties/')
      if (path.startsWith('/parties/main/')) {
        path = path.replace(
          '/parties/main/',
          url.searchParams.has('accessToken') || !/^\d{17,20}$/.test(path.split('/').at(-1)!)
            ? '/parties/session/'
            : '/parties/activity/',
        )
      }
    }
    return safeResponse(await forward(`${path}${url.search}`), accountRoute)
  } catch (cause) {
    console.error('[account:proxy]', cause)
    return failure('Could not reach CivUp right now.', 503)
  }
}

async function boundedNativeBody(body: ReadableStream<Uint8Array> | null, maximum: number): Promise<ArrayBuffer> {
  if (!body) return new ArrayBuffer(0)
  const reader = body.getReader(),
    chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) break
      size += item.value.length
      if (size > maximum) throw new Error('Voice response too large')
      chunks.push(item.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes.buffer
}

function accountRouteHasHandoff(url: URL) {
  return url.pathname === '/api/account/link/steam' && url.searchParams.has('link_code')
}

function safeResponse(upstream: Response, allowRedirect = false): Response {
  if (!allowRedirect && upstream.status >= 300 && upstream.status < 400)
    return failure('Could not reach CivUp right now.', 503)
  const headers = new Headers({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
  for (const name of [
    'content-type',
    'content-security-policy',
    'content-disposition',
    'content-length',
    'location',
    'retry-after',
    'etag',
  ]) {
    const value = upstream.headers.get(name)
    if (value) headers.set(name, value)
  }
  for (const cookie of upstream.headers.getSetCookie()) headers.append('Set-Cookie', cookie)
  return new Response(upstream.body, {
    status: upstream.status,
    headers,
    ...(upstream.webSocket ? { webSocket: upstream.webSocket } : {}),
  })
}
