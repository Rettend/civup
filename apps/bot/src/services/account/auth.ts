import type { Env } from '../../env.ts'
import type { AuthUser } from '@rttnd/gau/oauth'
import { createAuth, createHandler, getSessionTokenFromRequest } from '@rttnd/gau'
import { Discord, Steam } from '@rttnd/gau/oauth'
import { html } from 'hono/html'
import { createAccountAdapter } from './adapter.ts'
import { accountCookies, accountSession, isAppOnly } from './app-only.ts'
import { checkMembership, membershipRefusal } from './membership.ts'

export const ACCOUNT_BASE_PATH = '/api/account'

export interface AccountIdentity {
  accountId: string
  userId: string
  discordId: string
  displayName: string | null
  avatarUrl: string | null
  guildId: null
  guildPermissions: null
  appModerator: boolean
}

export function accountFailureMessage(request: Request): string {
  const path = new URL(request.url).pathname
  if (path.endsWith('/unlink/steam')) return 'Could not disconnect your Steam account.'
  if (path.endsWith('/steam')) return 'Could not link your Steam account. Start again from CivUp.'
  if (path.endsWith('/session')) return 'Could not load your account.'
  return 'Could not complete sign-in. Start again from CivUp.'
}

export function accountConfiguration(env: Env['Bindings']) {
  if (!env.ACCOUNT_AUTH_SECRET?.trim() || !env.ACCOUNT_PUBLIC_ORIGIN?.trim() || !env.DISCORD_CLIENT_SECRET?.trim())
    return null
  const origin = new URL(env.ACCOUNT_PUBLIC_ORIGIN)
  if (origin.protocol !== 'https:' || origin.origin !== env.ACCOUNT_PUBLIC_ORIGIN)
    throw new Error('Invalid account origin')
  const trustedOrigins = [origin.origin]
  for (const value of (env.ACCOUNT_TRUSTED_ORIGINS ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)) {
    const url = new URL(value)
    const localHttp = url.protocol === 'http:' && ['tauri.localhost', 'localhost', '127.0.0.1'].includes(url.hostname)
    if (
      value.includes('*') ||
      (!['https:', 'tauri:'].includes(url.protocol) && !localHttp) ||
      (url.origin === 'null' ? value !== 'tauri://localhost' : url.origin !== value) ||
      url.username ||
      url.password
    )
      throw new Error('Invalid account trusted origin')
    trustedOrigins.push(value)
  }
  const desktopCallback = env.ACCOUNT_DESKTOP_CALLBACK?.trim() || null
  if (desktopCallback) {
    const url = new URL(desktopCallback)
    if (
      url.protocol !== 'civup:' ||
      url.host !== 'oauth' ||
      url.pathname !== '/callback' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      throw new Error('Invalid desktop callback')
  }
  return { origin: origin.origin, trustedOrigins: [...new Set(trustedOrigins)], desktopCallback }
}

export function createAccountAuth(env: Env['Bindings'], replacingSteam = false) {
  const config = accountConfiguration(env)
  if (!config) return null
  const db = env.DB.withSession?.('first-primary') ?? env.DB
  const adapter = createAccountAdapter(db, replacingSteam)
  const discord = Discord({
    clientId: env.DISCORD_CLIENT_ID?.trim() || env.DISCORD_APPLICATION_ID,
    clientSecret: env.DISCORD_CLIENT_SECRET!,
    redirectUri: `${config.origin}${ACCOUNT_BASE_PATH}/callback/discord`,
    scopes: ['identify'],
  })
  const auth = createAuth({
    adapter,
    providers: [discord, Steam({ linkOnly: true, redirectUri: `${config.origin}${ACCOUNT_BASE_PATH}/callback/steam` })],
    baseURL: config.origin,
    basePath: ACCOUNT_BASE_PATH,
    development: false,
    linking: { byVerifiedEmail: false, updateUserInfoOnLink: false, preventUnlink: ['discord'] },
    jwt: {
      algorithm: 'HS256',
      secret: env.ACCOUNT_AUTH_SECRET,
      iss: config.origin,
      aud: 'civup-account',
    },
    session: accountSession,
    cookies: accountCookies,
    cors: false,
    trustedOrigins: config.trustedOrigins,
    redirectSchemes: config.desktopCallback ? ['civup:'] : [],
    hooks: {
      async onOAuthExchange({ providerId, providerUser, redirectTo, state, request }) {
        const first = await adapter.verification.set(
          {
            id: `account-callback:${state}`,
            value: 'used',
            version: 0,
            expiresAt: Date.now() + 600_000,
          },
          null,
        )
        if (!first)
          return { handled: true, response: Response.json({ error: accountFailureMessage(request) }, { status: 403 }) }
        if (providerId !== 'discord' || (!isAppOnly(env) && redirectTo !== config.desktopCallback)) return
        const refusal = membershipRefusal(await checkMembership(env, providerUser.id), 'sign in again')
        if (refusal) return { handled: true, response: signInPage(refusal) }
      },
      mapExternalProfile({ providerId }) {
        return providerId === 'steam'
          ? { name: undefined, avatar: null, email: null, emailVerified: null }
          : { email: null, emailVerified: null }
      },
      async onAfterLinkAccount({ providerId, userId, providerUser }) {
        if (providerId === 'discord') await refreshDiscordProfile(db, userId, providerUser, !isAppOnly(env))
      },
      onError({ error, request }) {
        console.error('[account:auth]', error.code)
        const status = error.status >= 500 ? 503 : error.status === 401 ? 401 : error.status === 403 ? 403 : 400
        return Response.json({ error: accountFailureMessage(request) }, { status })
      },
    },
  })
  return { auth, handler: createHandler(auth), config, db }
}

// Sign-in ends in the player's browser, and the app cannot show the reason itself.
function signInPage({ message, status }: { message: string; status: number }): Response {
  return new Response(
    html`<!doctype html>
      <html lang="en">
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width" />
        <title>CivUp</title>
        <body
          style="font:18px system-ui;margin:20vh auto;max-width:30rem;padding:0 1rem;text-align:center;background:#111;color:#eee"
        >
          <p>${message}</p>
        </body>
      </html>`.toString(),
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  )
}

async function refreshDiscordProfile(
  db: Pick<D1Database, 'prepare' | 'batch'>,
  accountId: string,
  profile: AuthUser,
  updatePlayer: boolean,
) {
  const raw = profile.raw as Record<string, unknown> | undefined
  const globalName = typeof raw?.global_name === 'string' ? raw.global_name : null
  const locale = typeof raw?.locale === 'string' ? raw.locale : null
  const username = typeof raw?.username === 'string' && raw.username ? raw.username : profile.name || profile.id
  const displayName = globalName || username
  await db.batch([
    db
      .prepare(`INSERT INTO social_profiles(player_id,username,display_name,avatar_url,profile_checked_at) VALUES (?,?,?,?,?)
      ON CONFLICT(player_id) DO UPDATE SET username=excluded.username,display_name=excluded.display_name,avatar_url=excluded.avatar_url,profile_checked_at=excluded.profile_checked_at`)
      .bind(profile.id, username, displayName, profile.avatar ?? null, Date.now()),
    db
      .prepare(`INSERT INTO discord_profiles (discord_id, username, global_name, avatar_url, locale, updated_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(discord_id) DO UPDATE SET username = excluded.username,
      global_name = excluded.global_name, avatar_url = excluded.avatar_url, locale = excluded.locale, updated_at = excluded.updated_at`)
      .bind(profile.id, username, globalName, profile.avatar ?? null, locale, Date.now()),
    ...(updatePlayer
      ? [
          db
            .prepare('UPDATE players SET display_name = ?, avatar_url = ? WHERE id = ?')
            .bind(displayName, profile.avatar ?? null, profile.id),
        ]
      : []),
    db
      .prepare('UPDATE auth_users SET name = ?, image = ? WHERE id = ?')
      .bind(displayName, profile.avatar ?? null, accountId),
  ])
}

export async function resolveAccountIdentity(
  request: Request,
  env: Env['Bindings'],
  account = createAccountAuth(env),
): Promise<AccountIdentity | null> {
  if (!account) return null
  const { token } = getSessionTokenFromRequest(request, account.auth)
  if (!token) return null
  const claims = (await account.auth.validateSession(token))?.session
  if (
    !claims ||
    typeof claims.sub !== 'string' ||
    typeof claims.exp !== 'number' ||
    claims.exp <= Date.now() / 1000 ||
    typeof claims.iat !== 'number' ||
    claims.iat > Date.now() / 1000 + 30
  )
    return null
  // Re-read current ownership and role, never trust stale linked identities or role claims.
  const row = await account.db
    .prepare(`SELECT m.account_id AS accountId, m.player_id AS userId, m.discord_id AS discordId,
    p.display_name AS displayName, p.avatar_url AS avatarUrl, u.role
    FROM account_players m JOIN auth_users u ON u.id = m.account_id
    JOIN auth_accounts a ON a.user_id = m.account_id AND a.provider = 'discord' AND a.provider_account_id = m.discord_id
    JOIN players p ON p.id = m.player_id WHERE m.account_id = ? AND u.session_version = ?`)
    .bind(claims.sub, claims.sessionVersion)
    .first<{
      accountId: string
      userId: string
      discordId: string
      displayName: string | null
      avatarUrl: string | null
      role: string
    }>()
  if (!row) return null
  return {
    accountId: row.accountId,
    userId: row.userId,
    discordId: row.discordId,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    guildId: null,
    guildPermissions: null,
    appModerator: row.role === 'moderator',
  }
}
