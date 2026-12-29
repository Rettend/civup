import {
  CIVUP_ACTIVITY_AVATAR_URL_HEADER,
  CIVUP_ACTIVITY_DISPLAY_NAME_HEADER,
  CIVUP_ACTIVITY_GUILD_ID_HEADER,
  CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER,
  CIVUP_ACTIVITY_SESSION_HEADER,
  CIVUP_ACTIVITY_SESSION_QUERY_PARAM,
  CIVUP_ACTIVITY_USER_ID_HEADER,
  CIVUP_CIVBLITZ_DOWNLOAD_TICKET_QUERY_PARAM,
  CIVUP_INTERNAL_SECRET_HEADER,
  createActivitySession,
  createCivBlitzDownloadTicket,
  isDev,
  publicReadRoute,
  verifyActivitySession,
  verifyCivBlitzDownloadTicket,
} from '@civup/utils'
import { isClientApiRequest, proxyAccountTransport } from './account-proxy.ts'
import {
  BROWSER_SESSION_COOKIE,
  clearBrowserSessionCookie,
  handleBrowserOAuthRequest,
  hasExactBrowserOrigin,
  readCookie,
  resolveBrowserAccessConfiguration,
} from './browser-auth.ts'
import { exchangeDiscordAuthorizationCode, loadDiscordIdentity } from './discord-auth.ts'

interface Env {
  ACTIVITY_PUBLIC_ORIGIN?: string
  ALLOWED_DISCORD_GUILD_ID?: string
  CIVUP_SECRET?: string
  DISCORD_CLIENT_ID: string
  DISCORD_CLIENT_SECRET: string
  ASSETS?: Fetcher
  BOT?: Fetcher
}

interface DevLogPayload {
  timestamp?: string
  level?: 'debug' | 'info' | 'warn' | 'error'
  message?: string
  href?: string
  userAgent?: string
  meta?: unknown
}

interface ActivityProxySession {
  userId: string
  displayName: string | null
  avatarUrl: string | null
  guildId: string | null
  guildPermissions: string | null
  source: 'header' | 'query' | 'cookie' | 'download-ticket'
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    try {
      if (url.pathname.startsWith('/api/public/')) return await handlePublicReadProxy(request, url, env)
      // Older Embedded clients probe this path after a failed WebSocket upgrade.
      const legacyProbe = url.pathname === '/api/auth/me' && request.headers.has(CIVUP_ACTIVITY_SESSION_HEADER)
      if (request.method === 'GET' && (url.pathname === '/api/activity/identity' || legacyProbe))
        return await handleActivityIdentity(request, env)
      const browserOAuthResponse = await handleBrowserOAuthRequest(request, env)
      if (browserOAuthResponse) return browserOAuthResponse
      if (url.pathname === '/api/auth/logout' && request.method === 'POST') return handleAuthLogout(request, env)
      const accountResponse = await proxyAccountTransport(request, env)
      if (accountResponse) return accountResponse
      if (url.pathname.startsWith('/api/browser/')) return await handleBrowserBootstrap(request, url, env)
      // POST /api/token — Discord OAuth code → access_token exchange
      if (url.pathname === '/api/token' && request.method === 'POST') {
        return await handleTokenExchange(request, env)
      }
      if (url.pathname === '/api/dev-log' && request.method === 'POST') {
        if (getImportMetaDev() !== true) return new Response(null, { status: 204 })
        return await handleDevLog(request)
      }
      if (url.pathname.startsWith('/api/parties/')) {
        return await handlePartyProxy(request, url, env)
      }
      if (request.method === 'POST' && getCivBlitzDownloadTicketMatchId(url.pathname)) {
        return await handleCivBlitzDownloadTicket(request, url, env)
      }
      if (
        isClientApiRequest(request.method, url.pathname) ||
        url.pathname.startsWith('/api/activity/') ||
        url.pathname.startsWith('/api/match/') ||
        url.pathname.startsWith('/api/lobby/') ||
        url.pathname.startsWith('/api/lobby-ranks/') ||
        url.pathname.startsWith('/api/uploads/')
      ) {
        return await handleMatchProxy(request, url, env)
      }
      return await serveSpaNavigation(request, url, env)
    } catch (error) {
      console.error('[activity:req:error]', request.method, url.pathname, error)
      throw error
    }
  },
} satisfies ExportedHandler<Env>

async function handlePublicReadProxy(request: Request, url: URL, env: Env): Promise<Response> {
  const failure = (error: string, status: number) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
    })
  const path = url.pathname
  const route = publicReadRoute(path)
  if (!route)
    return new Response(null, {
      status: 404,
      headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
    })
  if (request.method !== 'GET' && request.method !== 'HEAD') return failure('This page is read-only.', 405)
  const queries =
    route === 'files'
      ? ['after']
      : route !== 'statistics'
        ? []
        : path.includes('/benchmarks/')
          ? ['mode', 'rankBand', 'speed']
          : path.endsWith('/matches')
            ? ['season', 'mode', 'playType', 'playerId', 'leaderId', 'from', 'to', 'with', 'against', 'limit', 'cursor']
            : path.endsWith('/matches/summary')
              ? ['season', 'mode', 'playType', 'playerId', 'leaderId', 'from', 'to', 'with', 'against']
              : path.endsWith('/leaders')
                ? ['scope', 'sort', 'offset', 'limit', 'version']
                : path.endsWith('/rating-history')
                  ? ['season', 'mode', 'games']
                  : path.endsWith('/search/players')
                    ? ['q']
                    : path.includes('/leaderboards/')
                      ? ['season', 'offset', 'limit', 'player']
                      : path.endsWith('/players')
                        ? ['ids', 'season', 'mode']
                        : path.includes('/players/')
                          ? ['season', 'mode', 'playType']
                          : path.includes('/leaders/')
                            ? ['season', 'scope']
                            : []
  if ([...url.searchParams.keys()].some(key => !queries.includes(key) || url.searchParams.getAll(key).length !== 1))
    return failure('Choose supported filters once each.', 400)
  const unavailable = {
    'statistics': 'Could not load these statistics.',
    'activity-features': 'Could not load these settings.',
    'analysis': 'Could not load this game analysis.',
    'files': 'Could not load these recordings.',
    'download': 'Could not download this recording.',
  }[route]
  if (!env.BOT) return failure(unavailable, 503)
  // Public reads never forward browser cookies, access tokens, internal secrets, or identity headers.
  let upstream: Response
  try {
    upstream = await env.BOT.fetch(
      new Request(new URL(`${path}${url.search}`, 'https://bot.internal'), {
        method: request.method,
        headers: { Accept: route === 'download' ? 'application/zip' : 'application/json' },
        redirect: 'manual',
      }),
    )
  } catch (error) {
    console.error('[public-read:proxy]', path, error)
    return failure(unavailable, 503)
  }
  if (upstream.status >= 300 && upstream.status < 400) return failure(unavailable, 503)
  const headers = new Headers({
    'Content-Type': route === 'download' && upstream.ok ? 'application/zip' : 'application/json',
    'Cache-Control': route === 'statistics' ? (upstream.headers.get('Cache-Control') ?? 'no-store') : 'no-store',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
  })
  if (route !== 'statistics') headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, ETag')
  if (route === 'download' && upstream.ok) {
    for (const name of ['Content-Disposition', 'Content-Length', 'ETag']) {
      const value = upstream.headers.get(name)
      if (value) headers.set(name, value)
    }
  }
  if (request.method === 'HEAD') await upstream.body?.cancel()
  return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers })
}

async function serveSpaNavigation(request: Request, url: URL, env: Env): Promise<Response> {
  const { pathname } = url
  if (
    (request.method !== 'GET' && request.method !== 'HEAD') ||
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    !env.ASSETS
  ) {
    return new Response(null, { status: 404 })
  }

  const asset = await env.ASSETS.fetch(request)
  // The /assets/* cache rule also covers misses, which would keep a file missing during a deploy for a year.
  if (asset.status === 404 && pathname.startsWith('/assets/')) {
    const missing = new Response(asset.body, asset)
    missing.headers.set('Cache-Control', 'no-store')
    return missing
  }
  if (asset.status !== 404 || pathname === '/assets' || /\.[^/]+\/?$/.test(pathname)) return asset

  const acceptsHtml = request.headers
    .get('Accept')
    ?.toLowerCase()
    .split(',')
    .some(range => {
      const [type, ...parameters] = range.split(';')
      return (
        type?.trim() === 'text/html' && !parameters.some(parameter => /^q\s*=\s*0(?:\.0*)?$/.test(parameter.trim()))
      )
    })
  // Keep old /web/ links working for clients that omit Accept.
  if (!acceptsHtml && !pathname.startsWith('/web/')) return asset

  await asset.body?.cancel()
  const shell = await env.ASSETS.fetch(new Request(new URL('/', url), request))
  const response = new Response(shell.body, shell)
  response.headers.append('Vary', 'Accept')
  return response
}

async function handleDevLog(request: Request): Promise<Response> {
  try {
    const payload = await request.json<DevLogPayload>()
    const level = payload.level ?? 'info'
    const message = payload.message ?? 'No message'
    const context = {
      timestamp: payload.timestamp ?? new Date().toISOString(),
      href: payload.href ?? '-',
      userAgent: payload.userAgent ?? request.headers.get('User-Agent') ?? '-',
      meta: payload.meta ?? null,
    }

    const prefix = '[activity-dev-log]'
    if (level === 'error') console.error(prefix, message, context)
    else if (level === 'warn') console.warn(prefix, message, context)
    // eslint-disable-next-line no-console
    else console.log(prefix, `[${level}]`, message, context)

    return new Response(null, {
      status: 204,
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (err) {
    console.warn('[activity-dev-log] Invalid payload', err)
    return json({ error: 'Invalid dev log payload' }, 400)
  }
}

async function handleActivityIdentity(request: Request, env: Env): Promise<Response> {
  const session = await requireActivitySession(request, env)
  if (session instanceof Response) return session
  const response = json({ userId: session.userId, displayName: session.displayName, avatarUrl: session.avatarUrl })
  response.headers.set('Cache-Control', 'no-store')
  return response
}

function handleAuthLogout(request: Request, env: Env): Response {
  const config = resolveBrowserAccessConfiguration(env)
  if (!config) return json({ error: 'Signing in from a web browser is not available right now.' }, 503)
  if (!hasExactBrowserOrigin(request, config)) return json({ error: 'This request is not allowed.' }, 403)
  return new Response(null, {
    status: 204,
    headers: { 'Set-Cookie': clearBrowserSessionCookie(), 'Cache-Control': 'no-store' },
  })
}

async function handleBrowserBootstrap(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method !== 'GET' || !/^\/api\/browser\/(session|channel)\/[^/]+$/.test(url.pathname))
    return json({ error: 'This action is not available.' }, 404)
  const session = await requireActivitySession(request, env)
  if (session instanceof Response) return session
  if (!resolveBrowserAccessConfiguration(env))
    return json({ error: 'Playing in a web browser is not set up on this server.' }, 503)

  const targetPath = buildTargetPath(url, url.pathname.replace(/^\/api\/browser/, '/api/activity'))
  const proxy = await fetchBotUpstream(request, targetPath, env, session)
  if ('error' in proxy) return proxy.error
  const upstream = proxy.response
  const payload = await upstream.json<unknown>().catch(() => null)
  if (!upstream.ok) {
    const response = json(payload ?? { error: 'Could not open this lobby. Try again.' }, upstream.status)
    response.headers.set('Cache-Control', 'no-store')
    return response
  }
  const response = json({
    identity: { userId: session.userId, displayName: session.displayName, avatarUrl: session.avatarUrl },
    context: payload,
  })
  response.headers.set('Cache-Control', 'no-store')
  return response
}

async function handleMatchProxy(request: Request, url: URL, env: Env): Promise<Response> {
  let targetUrl = ''
  try {
    const session = await resolveMatchProxySession(request, url, env)
    if (session instanceof Response) return session
    const originError = validateCookieAuthenticatedRequest(request, session, env)
    if (originError) return originError

    const targetPath = buildTargetPath(url)
    const proxy = await fetchBotUpstream(request, targetPath, env, session)
    if ('error' in proxy) return proxy.error
    targetUrl = proxy.targetUrl
    const response = proxy.response

    if (shouldStreamProxyResponse(request, url, response)) {
      return streamProxyResponse(response)
    }

    let body: BodyInit | null = isNullBodyStatus(response.status) ? null : response.body
    if (!response.ok && shouldWarnForMatchProxy(request.method, url.pathname, response.status)) {
      // Only a logged error is read here. Everything else is passed through as it arrives.
      body = body && (await response.text())
      console.warn('[activity] Match proxy upstream non-OK', {
        targetUrl,
        status: response.status,
        bodyPreview: body?.slice(0, 200) ?? '',
      })
    }

    return new Response(body, {
      status: response.status,
      headers: {
        'Content-Type': response.headers.get('Content-Type') ?? 'application/json',
        'Cache-Control': 'no-store',
      },
    })
  } catch (err) {
    console.error('Match lookup proxy error:', { targetUrl, err })
    return json({ error: 'Match lookup proxy failed' }, 502)
  }
}

async function handleCivBlitzDownloadTicket(request: Request, url: URL, env: Env): Promise<Response> {
  const matchId = getCivBlitzDownloadTicketMatchId(url.pathname)
  if (!matchId) return json({ error: 'Invalid CivBlitz download ticket request' }, 400)

  const session = await requireActivitySession(request, env)
  if (session instanceof Response) return session
  const originError = validateCookieAuthenticatedRequest(request, session, env)
  if (originError) return originError

  const secret = env.CIVUP_SECRET?.trim() ?? ''
  if (!secret) return json({ error: 'Activity auth is not configured' }, 503)

  const ticket = await createCivBlitzDownloadTicket(secret, { userId: session.userId, matchId })
  const response = json({ ticket, expiresIn: 2 * 60 })
  response.headers.set('Cache-Control', 'no-store')
  return response
}

async function resolveMatchProxySession(
  request: Request,
  url: URL,
  env: Env,
): Promise<ActivityProxySession | Response> {
  const matchId = request.method === 'GET' ? getCivBlitzDownloadMatchId(url.pathname) : null
  const ticket = matchId ? url.searchParams.get(CIVUP_CIVBLITZ_DOWNLOAD_TICKET_QUERY_PARAM) : null
  if (!matchId) return requireActivitySession(request, env)
  if (!ticket) {
    if (!url.searchParams.has(CIVUP_ACTIVITY_SESSION_QUERY_PARAM)) return requireActivitySession(request, env)
    const response = json({ error: 'A scoped download ticket is required' }, 401)
    response.headers.set('Cache-Control', 'no-store')
    return response
  }

  const claims = await verifyCivBlitzDownloadTicket(env.CIVUP_SECRET, ticket, { matchId })
  if (!claims) {
    const response = json({ error: 'Invalid or expired download ticket' }, 401)
    response.headers.set('Cache-Control', 'no-store')
    return response
  }

  return {
    userId: claims.sub,
    displayName: null,
    avatarUrl: null,
    guildId: null,
    guildPermissions: null,
    source: 'download-ticket',
  }
}

function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304
}

function shouldStreamProxyResponse(request: Request, url: URL, response: Response): boolean {
  return (
    request.method.toUpperCase() === 'GET' &&
    response.ok &&
    ((url.pathname.startsWith('/api/uploads/') && url.pathname.endsWith('/download')) ||
      url.pathname === '/api/activity/admin/player-data-export' ||
      /^\/api\/match\/[^/]+\/civblitz\/download$/.test(url.pathname))
  )
}

function streamProxyResponse(response: Response): Response {
  const headers = new Headers()
  for (const name of ['content-type', 'content-length', 'content-disposition', 'etag']) {
    const value = response.headers.get(name)
    if (value) headers.set(name, value)
  }
  headers.set('Cache-Control', 'no-store')
  return new Response(response.body, {
    status: response.status,
    headers,
  })
}

function getImportMetaDev(): boolean | undefined {
  return import.meta.env?.DEV
}

async function handlePartyProxy(request: Request, url: URL, env: Env): Promise<Response> {
  if (
    request.method !== 'GET' ||
    !/^\/api\/parties\/(main|session|activity)\/[A-Za-z0-9_-]{1,160}\/?$/.test(url.pathname)
  )
    return json({ error: 'This request is not allowed.' }, 403)
  let targetUrl = ''
  try {
    const session = await requireActivitySession(request, env)
    if (session instanceof Response) return session
    const originError = validateCookieAuthenticatedRequest(request, session, env)
    if (originError) return originError

    const targetPath = buildPartyProxyTargetPath(url)
    const resolvedTargetPath = buildTargetPath(url, targetPath)
    const proxy = await fetchBotUpstream(request, resolvedTargetPath, env, session)
    if ('error' in proxy) return proxy.error
    targetUrl = proxy.targetUrl
    return proxy.response
  } catch (err) {
    console.error('Party proxy error:', { targetUrl, err })
    return json({ error: 'Party proxy failed' }, 502)
  }
}

async function fetchBotUpstream(
  request: Request,
  targetPath: string,
  env: Env,
  session: ActivityProxySession,
): Promise<{ response: Response; targetUrl: string } | { error: Response }> {
  if (isDev({ viteDev: getImportMetaDev(), host: request.url })) {
    const targetUrl = `http://127.0.0.1:8787${targetPath}`
    return { response: await fetch(buildProxyRequest(targetUrl, request, env, session)), targetUrl }
  }

  if (!env.BOT) return { error: json({ error: 'Bot service is not configured' }, 503) }
  return {
    response: await env.BOT.fetch(buildProxyRequest(`https://civup-bot.internal${targetPath}`, request, env, session)),
    targetUrl: `service:civup-bot${targetPath}`,
  }
}

function buildPartyProxyTargetPath(url: URL): string {
  const targetPath = url.pathname.replace(/^\/api\/parties/, '/parties')
  const mainPrefix = '/parties/main/'
  if (!targetPath.startsWith(mainPrefix)) return targetPath

  const roomAndRest = targetPath.slice(mainPrefix.length)
  const slashIndex = roomAndRest.indexOf('/')
  const room = slashIndex === -1 ? roomAndRest : roomAndRest.slice(0, slashIndex)
  if (!room) return targetPath

  const namespace = url.searchParams.has('accessToken') || !isLikelyDiscordSnowflake(room) ? 'session' : 'activity'
  return `/parties/${namespace}/${roomAndRest}`
}

function isLikelyDiscordSnowflake(value: string): boolean {
  return /^\d{17,20}$/.test(value)
}

function buildProxyRequest(targetUrl: string, request: Request, env: Env, session: ActivityProxySession): Request {
  const method = request.method.toUpperCase()
  const internalSecret = env.CIVUP_SECRET?.trim() ?? ''

  const headers = new Headers()
  for (const name of ['accept', 'accept-language', 'content-length', 'content-type', 'user-agent']) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }

  headers.set(CIVUP_INTERNAL_SECRET_HEADER, internalSecret)
  headers.set(CIVUP_ACTIVITY_USER_ID_HEADER, session.userId)
  if (session.displayName) headers.set(CIVUP_ACTIVITY_DISPLAY_NAME_HEADER, encodeURIComponent(session.displayName))
  if (session.avatarUrl) headers.set(CIVUP_ACTIVITY_AVATAR_URL_HEADER, session.avatarUrl)
  if (session.guildId) headers.set(CIVUP_ACTIVITY_GUILD_ID_HEADER, session.guildId)
  if (session.guildPermissions) headers.set(CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER, session.guildPermissions)

  const upgrade = request.headers.get('upgrade')
  if (upgrade) {
    headers.set('upgrade', upgrade)
    const connection = request.headers.get('connection')
    if (connection) headers.set('connection', connection)

    for (const name of [
      'sec-websocket-key',
      'sec-websocket-version',
      'sec-websocket-protocol',
      'sec-websocket-extensions',
    ]) {
      const value = request.headers.get(name)
      if (value) headers.set(name, value)
    }
  }

  const init: RequestInit = {
    method,
    headers,
    redirect: 'manual',
  }

  if (method !== 'GET' && method !== 'HEAD') {
    init.body = request.body
  }

  return new Request(targetUrl, init)
}

function shouldWarnForMatchProxy(method: string, pathname: string, status: number): boolean {
  if (status !== 404 || method.toUpperCase() !== 'GET') return true

  return !(
    pathname.startsWith('/api/activity/') ||
    pathname.startsWith('/api/match/') ||
    pathname.startsWith('/api/lobby/') ||
    pathname.startsWith('/api/lobby-ranks/') ||
    pathname.startsWith('/api/uploads/')
  )
}

async function handleTokenExchange(request: Request, env: Env): Promise<Response> {
  try {
    const body = await request.json<{ code: string; redirectUri?: string }>()

    if (!body.code || typeof body.code !== 'string') {
      return json({ error: 'Missing or invalid "code" in request body' }, 400)
    }

    const requestUrl = new URL(request.url)
    const redirectUri = requestUrl.origin

    const internalSecret = env.CIVUP_SECRET?.trim() ?? ''
    if (internalSecret.length === 0) {
      console.error('Activity token exchange blocked because CIVUP_SECRET is missing')
      return json({ error: 'Activity auth is not configured' }, 503)
    }

    const token = await exchangeDiscordAuthorizationCode(env, { code: body.code, redirectUri })
    if (!token.ok) {
      console.error('Discord token exchange failed:', {
        status: token.status,
        retryAfter: token.retryAfter,
        redirectUri,
        detail: token.detail,
      })
      const response = json(
        {
          error: 'Token exchange failed',
          detail: token.detail,
          retry_after: token.retryAfter ?? undefined,
          rate_limited: token.rateLimited,
        },
        token.rateLimited ? 429 : token.status,
      )
      if (token.retryAfter) response.headers.set('Retry-After', token.retryAfter)
      return response
    }

    const allowedGuildId = normalizeGuildId(env.ALLOWED_DISCORD_GUILD_ID)
    const identity = await loadDiscordIdentity(token.accessToken, allowedGuildId)
    if (!identity.ok) return json({ error: identity.error }, identity.status)

    const sessionToken = await createActivitySession(internalSecret, {
      userId: identity.userId,
      displayName: identity.displayName,
      avatarUrl: identity.avatarUrl,
      guildId: identity.guildId,
      guildPermissions: identity.guildPermissions,
    })

    const response = json({
      access_token: token.accessToken,
      expires_in: token.expiresIn,
      activity_session_token: sessionToken,
      activity_session_expires_in: 8 * 60 * 60,
    })
    response.headers.set('Cache-Control', 'no-store')
    return response
  } catch (err) {
    console.error('Token exchange error:', err)
    return json({ error: 'Internal server error' }, 500)
  }
}

async function requireActivitySession(request: Request, env: Env): Promise<ActivityProxySession | Response> {
  const requestUrl = new URL(request.url)
  const headerToken = request.headers.get(CIVUP_ACTIVITY_SESSION_HEADER)
  const queryToken = requestUrl.searchParams.get(CIVUP_ACTIVITY_SESSION_QUERY_PARAM)
  const explicitToken = headerToken ?? queryToken
  const cookieToken =
    explicitToken || !resolveBrowserAccessConfiguration(env) ? null : readCookie(request, BROWSER_SESSION_COOKIE)
  const token = explicitToken ?? cookieToken
  const session = await verifyActivitySession(env.CIVUP_SECRET, token)
  if (!session) {
    const response = json(
      { error: explicitToken ? 'Reopen the activity to sign in again.' : 'Reload the page to sign in again.' },
      401,
    )
    response.headers.set('X-CivUp-Activity-Session-Rejected', '1')
    response.headers.set('Cache-Control', 'no-store')
    return response
  }

  return {
    userId: session.sub,
    displayName: session.name || null,
    avatarUrl: session.avatarUrl,
    guildId: session.guildId,
    guildPermissions: session.guildPermissions,
    source: headerToken ? 'header' : queryToken ? 'query' : 'cookie',
  }
}

/** Browsers send the session cookie on cross-site requests too, so changes and sockets must come from this site. */
function validateCookieAuthenticatedRequest(
  request: Request,
  session: ActivityProxySession,
  env: Env,
): Response | null {
  if (session.source !== 'cookie') return null
  const method = request.method.toUpperCase()
  const isWebSocket = request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
  if (!isWebSocket && (method === 'GET' || method === 'HEAD' || method === 'OPTIONS')) return null

  const config = resolveBrowserAccessConfiguration(env)
  if (config && hasExactBrowserOrigin(request, config)) return null
  const response = json({ error: 'This request is not allowed.' }, 403)
  response.headers.set('Cache-Control', 'no-store')
  return response
}

function buildTargetPath(url: URL, pathname = url.pathname): string {
  const searchParams = new URLSearchParams(url.search)
  searchParams.delete(CIVUP_ACTIVITY_SESSION_QUERY_PARAM)
  searchParams.delete(CIVUP_CIVBLITZ_DOWNLOAD_TICKET_QUERY_PARAM)
  const search = searchParams.toString()
  return `${pathname}${search ? `?${search}` : ''}`
}

function getCivBlitzDownloadTicketMatchId(pathname: string): string | null {
  return decodePathMatch(/^\/api\/match\/([^/]+)\/civblitz\/download-ticket$/, pathname)
}

function getCivBlitzDownloadMatchId(pathname: string): string | null {
  return decodePathMatch(/^\/api\/match\/([^/]+)\/civblitz\/download$/, pathname)
}

function decodePathMatch(pattern: RegExp, pathname: string): string | null {
  const encoded = pattern.exec(pathname)?.[1]
  if (!encoded) return null
  try {
    return decodeURIComponent(encoded)
  } catch {
    return null
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function normalizeGuildId(value: string | undefined): string | null {
  const normalized = value?.trim() ?? ''
  return normalized.length > 0 ? normalized : null
}
