import type { Env } from '../env.ts'
import type { Hono } from 'hono'
import {
  CIVUP_ACTIVITY_USER_ID_HEADER,
  CIVUP_ACTIVITY_DISPLAY_NAME_HEADER,
  CIVUP_ACTIVITY_AVATAR_URL_HEADER,
  CIVUP_ACTIVITY_GUILD_ID_HEADER,
  CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER,
  CIVUP_INTERNAL_SECRET_HEADER,
  readAuthorizedActivityIdentity,
  isPublicReadRequest,
} from '@civup/utils'
import { accountToken, appRequestRefusal, isAppAccountRequest, isAppOnly } from '../services/account/app-only.ts'
import {
  ACCOUNT_BASE_PATH,
  accountConfiguration,
  accountFailureMessage,
  createAccountAuth,
  resolveAccountIdentity,
} from '../services/account/auth.ts'
import { isLobbyJoin, membershipRefusal, recentMembership } from '../services/account/membership.ts'

function error(message: string, status: number, code?: string): Response {
  return Response.json(
    { error: message, ...(code ? { code } : {}) },
    { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } },
  )
}

function trustedOrigin(request: Request, origins: string[]): boolean {
  const origin = request.headers.get('Origin')
  return origin !== null && origins.includes(origin)
}

function safeCookieRequest(request: Request, origins: string[]): boolean {
  if (trustedOrigin(request, origins)) return true
  if (request.headers.has('Origin')) return false
  if (request.headers.get('Sec-Fetch-Site') !== 'same-origin') return false
  try {
    return origins.includes(new URL(request.headers.get('Referer') ?? '').origin)
  } catch {
    return false
  }
}

export function registerAccountRoutes(app: Hono<Env>) {
  app.use('/api/*', async (c, next) => {
    const request = c.req.raw
    if (isPublicReadRequest(request)) return next()
    const origin = request.headers.get('Origin')
    const config = c.env.ACCOUNT_PUBLIC_ORIGIN ? accountConfiguration(c.env) : null
    const allowed = origin && config?.trustedOrigins.includes(origin)
    if (request.method === 'OPTIONS' && allowed) {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
          'Vary': 'Origin',
        },
      })
    }
    await next()
    if (allowed) {
      c.header('Access-Control-Allow-Origin', origin)
      c.header('Access-Control-Allow-Credentials', 'true')
      c.header('Vary', 'Origin', { append: true })
    }
  })

  app.use('/api/*', async (c, next) => {
    const request = c.req.raw
    if (isPublicReadRequest(request)) return next()
    if (new URL(request.url).pathname.startsWith(`${ACCOUNT_BASE_PATH}/`)) return next()
    if (!request.headers.has('Authorization') && readAuthorizedActivityIdentity(request.headers, c.env.CIVUP_SECRET))
      return next()
    const { token, source } = accountToken(request)
    if (!token) return next()
    try {
      const config = accountConfiguration(c.env)
      if (!config || (isAppOnly(c.env) && source === 'cookie')) return error('Sign-in is not available right now.', 503)
      if (request.headers.has('Origin') && !trustedOrigin(request, config.trustedOrigins))
        return error('This request is not allowed.', 403)
      const mutation =
        !['GET', 'HEAD', 'OPTIONS'].includes(request.method) ||
        request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
      if (source === 'cookie' && mutation && !safeCookieRequest(request, config.trustedOrigins))
        return error('This request is not allowed.', 403)
      const identity = await resolveAccountIdentity(request, c.env)
      if (!identity) return error('Sign in with Discord to continue.', 401)
      c.set('accountIdentity', identity)
      const refusal = appRequestRefusal(request.method, c.req.path, c.env)
      if (refusal) return error(refusal.message, refusal.status, refusal.code)
      if (isAppOnly(c.env) && isLobbyJoin(request.method, c.req.path)) {
        const membership = await recentMembership(c.env, identity.discordId)
        const outside = membershipRefusal(membership, 'try again')
        if (outside) return error(outside.message, outside.status)
      }
    } catch (cause) {
      console.error('[account:identity]', cause)
      return error('Could not check your account right now.', 503)
    }
    return next()
  })

  app.all(`${ACCOUNT_BASE_PATH}/*`, async c => {
    try {
      return await handleAccountRequest(c.req.raw, c.env)
    } catch (cause) {
      console.error('[account:request]', cause)
      return error(accountFailureMessage(c.req.raw), 503)
    }
  })
}

export async function handleAccountRequest(request: Request, env: Env['Bindings']): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname.slice(ACCOUNT_BASE_PATH.length)
  const account = createAccountAuth(env, path === '/callback/steam')
  if (!account) return error('Sign-in is not available right now.', 503)
  const { config, auth, handler } = account
  if (isAppOnly(env) && !isAppAccountRequest(request, config.desktopCallback))
    return error('Sign-in is not available right now.', 503)
  if (request.headers.has('Origin') && !trustedOrigin(request, config.trustedOrigins))
    return error('This request is not allowed.', 403)
  if (url.searchParams.has('token') || url.searchParams.has('callbackUri') || url.searchParams.has('profile'))
    return error('Start sign-in or account linking from CivUp.', 400)
  for (const key of ['redirectTo', 'redirect', 'code_challenge', 'link_code', 'prompt'])
    if (url.searchParams.getAll(key).length > 1) return error('Start sign-in or account linking from CivUp.', 400)
  const isCallback = /^\/callback\/(discord|steam)$/.test(path)
  const isLogin = path === '/discord'
  const isLink = path === '/link/steam'
  const confirmation = isLink && request.method === 'POST'
  if (confirmation && request.headers.get('Origin') !== config.origin) return error('This request is not allowed.', 403)
  const isPost = confirmation || ['/token', '/signout', '/unlink/steam', '/unlink/discord'].includes(path)
  if (
    !(request.method === 'GET' && (isCallback || isLogin || isLink || path === '/session')) &&
    !(request.method === 'POST' && isPost)
  )
    return error('This account action is not available.', 404)
  if (isCallback && url.searchParams.has('redirect')) return error('Start sign-in or account linking from CivUp.', 400)
  const prompt = url.searchParams.get('prompt')
  if (prompt !== null && (!isLogin || !['none', 'consent'].includes(prompt)))
    return error('Start sign-in from CivUp.', 400)
  if (path === '/unlink/discord') return error('Discord is your sign-in account and cannot be disconnected.', 400)
  if (isLogin || isLink || path === '/signout') {
    const target = url.searchParams.get('redirectTo') ?? '/'
    let destination: URL
    try {
      destination = new URL(target, config.origin)
    } catch {
      return error('Choose a CivUp page to return to.', 400)
    }
    const native = config.desktopCallback !== null && destination.href === config.desktopCallback
    if (
      destination.username ||
      destination.password ||
      target.startsWith('//') ||
      (!native && destination.origin !== config.origin)
    )
      return error('Choose a CivUp page to return to.', 400)
    if (native && (!/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('code_challenge') ?? '') || path === '/signout'))
      return error('Start sign-in or account linking from CivUp.', 400)
    if (!native && !['http:', 'https:'].includes(destination.protocol))
      return error('Choose a CivUp page to return to.', 400)
    if (url.searchParams.has('redirectTo')) url.searchParams.set('redirectTo', destination.href)
  }
  const { token, source } = accountToken(request)
  if (
    source === 'cookie' &&
    ((isLink && !url.searchParams.has('link_code')) || request.method === 'POST') &&
    !safeCookieRequest(request, config.trustedOrigins)
  )
    return error('This request is not allowed.', 403)
  if (isLink || path === '/unlink/steam') {
    // link_code is opaque and consumed by Gau; its saved bearer was checked on issuance.
    if (!confirmation && !(isLink && url.searchParams.has('link_code'))) {
      if (!token || !(await resolveAccountIdentity(request, env, account)))
        return error('Sign in with Discord to continue.', 401)
    }
  }
  if (path === '/session') {
    const identity = await resolveAccountIdentity(request, env, account)
    if (!identity) return Response.json({ user: null }, { headers: { 'Cache-Control': 'no-store' } })
    const accounts = await auth.adapter.getAccounts(identity.accountId)
    return Response.json(
      {
        user: {
          accountId: identity.accountId,
          playerId: identity.userId,
          discordId: identity.discordId,
          displayName: identity.displayName,
          avatarUrl: identity.avatarUrl,
          isModerator: identity.appModerator,
          steamId: accounts.find(link => link.provider === 'steam')?.providerAccountId ?? null,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  }
  const headers = new Headers(request.headers)
  // Native Rust HTTP has no browser Origin. The wrapper has already excluded cookie
  // mutations and untrusted browser Origins; only then satisfy Gau's POST origin check.
  if (request.method === 'POST' && !headers.has('Origin')) headers.set('Origin', config.origin)
  // Providers always use configured callback URLs, not the internal Worker proxy host.
  const forwarded = new Request(`${config.origin}${url.pathname}${url.search}`, new Request(request, { headers }))
  const response = await handler(forwarded as unknown as Request)
  response.headers.set('Referrer-Policy', 'no-referrer')
  response.headers.set('Cache-Control', 'no-store, private')
  return response
}

/** Call before PartyServer routing; null leaves the existing Activity transport unchanged. */
export async function bridgeAccountSocketRequest(
  request: Request,
  env: Env['Bindings'],
): Promise<Request | Response | null> {
  if (!new URL(request.url).pathname.startsWith('/parties/')) return null
  if (!request.headers.has('Authorization') && readAuthorizedActivityIdentity(request.headers, env.CIVUP_SECRET))
    return null
  const { token, source } = accountToken(request)
  if (!token) return null
  if (
    request.method !== 'GET' ||
    request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
    !/^\/parties\/(session|activity)\/[A-Za-z0-9_-]{1,160}\/?$/.test(new URL(request.url).pathname)
  )
    return error('This request is not allowed.', 403)
  try {
    const config = accountConfiguration(env)
    if (!config || !env.CIVUP_SECRET?.trim() || (isAppOnly(env) && source === 'cookie'))
      return error('Could not connect to the match.', 503)
    if (request.headers.has('Origin') && !trustedOrigin(request, config.trustedOrigins))
      return error('This request is not allowed.', 403)
    if (source === 'cookie' && !safeCookieRequest(request, config.trustedOrigins))
      return error('This request is not allowed.', 403)
    const identity = await resolveAccountIdentity(request, env)
    if (!identity) return error('Sign in with Discord to continue.', 401)
    const headers = new Headers(request.headers)
    headers.set(CIVUP_INTERNAL_SECRET_HEADER, env.CIVUP_SECRET.trim())
    headers.set(CIVUP_ACTIVITY_USER_ID_HEADER, identity.userId)
    headers.set(CIVUP_ACTIVITY_DISPLAY_NAME_HEADER, encodeURIComponent(identity.displayName ?? ''))
    if (identity.avatarUrl) headers.set(CIVUP_ACTIVITY_AVATAR_URL_HEADER, identity.avatarUrl)
    else headers.delete(CIVUP_ACTIVITY_AVATAR_URL_HEADER)
    headers.delete(CIVUP_ACTIVITY_GUILD_ID_HEADER)
    headers.delete(CIVUP_ACTIVITY_GUILD_PERMISSIONS_HEADER)
    headers.delete('Authorization')
    headers.delete('Cookie')
    return new Request(request, { headers }) as Request
  } catch (cause) {
    console.error('[account:socket]', cause)
    return error('Could not connect to the match.', 503)
  }
}
