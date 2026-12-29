import type { Env } from '../../env.ts'
import type { AccountIdentity } from '../account/auth.ts'
import type { DiscordSdkConfig, DiscordSdkTokens, VoiceIdentity } from '@civup/session'
import { consumeSocialLimit, SocialError } from '../social/common.ts'
import { boundedJson, exactKeys, object, VoiceError } from './voice-http.ts'

const scopes = ['openid', 'sdk.social_layer', 'identify']
const redirectUri = 'http://127.0.0.1/callback'

export function sdkIdentity(identity: AccountIdentity): VoiceIdentity {
  return { accountId: identity.accountId, playerId: identity.userId, discordId: identity.discordId }
}

export function sdkConfiguration(
  env: Pick<
    Env['Bindings'],
    'DISCORD_APPLICATION_ID' | 'DISCORD_CLIENT_ID' | 'DISCORD_CLIENT_SECRET' | 'DISCORD_TOKEN'
  >,
  identity: AccountIdentity,
): DiscordSdkConfig {
  const id = env.DISCORD_CLIENT_ID?.trim() || env.DISCORD_APPLICATION_ID?.trim()
  const enabled = Boolean(
    id &&
    /^\d{1,20}$/.test(id) &&
    id === env.DISCORD_APPLICATION_ID?.trim() &&
    env.DISCORD_CLIENT_SECRET?.trim() &&
    env.DISCORD_TOKEN?.trim(),
  )
  return {
    enabled,
    applicationId: enabled ? id : null,
    identity: sdkIdentity(identity),
    scopes: [...scopes],
    redirectUri,
  }
}

export function validSdkRedirect(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false
  try {
    const url = new URL(value)
    return (
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.pathname === '/callback' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.port !== '0' &&
      url.href === value
    )
  } catch {
    return false
  }
}

const unavailable = () =>
  new VoiceError('Discord voice and friends are not available right now.', 503, 'voice_unavailable')
const busy = () => new VoiceError('Discord is busy. Try connecting again later.', 429, 'voice_rate_limited')
const reconnect = () =>
  new VoiceError('Connect Discord voice and friends again from the app.', 400, 'sdk_authorization_required')

/** Only a 401 refuses the token. Everything else means Discord cannot say right now. */
async function readGrant(accessToken: string): Promise<unknown> {
  const ask = () =>
    fetch('https://discord.com/api/v10/oauth2/@me', {
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: 'manual',
      // Both tries and the token request fit in the time the app waits.
      signal: AbortSignal.timeout(5000),
    }).catch(() => null)
  let check = await ask()
  if (!check || check.status >= 500) {
    await check?.body?.cancel()
    check = await ask()
  }
  if (!check) throw unavailable()
  if (check.status >= 300 && check.status < 400) {
    await check.body?.cancel()
    throw new Error('Unexpected Discord grant redirect')
  }
  if (check.ok)
    return boundedJson(check).catch(() => {
      throw unavailable()
    })
  await check.body?.cancel()
  if (check.status === 401) throw reconnect()
  if (check.status === 429) throw busy()
  throw unavailable()
}

function tokenText(value: unknown, maximum = 8192): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 32 || code === 127) return false
  }
  return true
}

export async function exchangeSdkToken(
  env: Env['Bindings'],
  identity: AccountIdentity,
  body: Record<string, unknown>,
  refresh = false,
): Promise<DiscordSdkTokens> {
  const config = sdkConfiguration(env, identity)
  if (!config.enabled || !config.applicationId) throw unavailable()
  exactKeys(body, refresh ? ['refreshToken'] : ['code', 'codeVerifier', 'redirectUri'])
  if (
    refresh
      ? !tokenText(body.refreshToken)
      : !tokenText(body.code) ||
        typeof body.codeVerifier !== 'string' ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(body.codeVerifier) ||
        !validSdkRedirect(body.redirectUri)
  )
    throw new VoiceError('Start Discord authorization again from the app.')
  try {
    await consumeSocialLimit(env.DB, identity.userId, 'discord-sdk-auth', 8)
  } catch (error) {
    if (error instanceof SocialError)
      throw new VoiceError('Wait a moment before connecting Discord again.', 429, 'voice_rate_limited')
    throw error
  }
  const form = new URLSearchParams({
    client_id: config.applicationId,
    client_secret: env.DISCORD_CLIENT_SECRET!,
    grant_type: refresh ? 'refresh_token' : 'authorization_code',
  })
  if (refresh) form.set('refresh_token', body.refreshToken as string)
  else {
    form.set('code', body.code as string)
    form.set('code_verifier', body.codeVerifier as string)
    form.set('redirect_uri', body.redirectUri as string)
  }
  // Never retry a consumed code or rotating refresh token automatically.
  const response = await fetch('https://discord.com/api/v10/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
    // Workers supports manual, but not error; never forward the confidential form to a redirect.
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  })
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    throw new Error('Unexpected Discord token redirect')
  }
  if (response.status === 429) {
    await response.body?.cancel()
    throw busy()
  }
  if (!response.ok) {
    if (response.status >= 500) {
      await response.body?.cancel()
      throw unavailable()
    }
    const answer = await boundedJson(response).catch(() => null)
    throw object(answer) && answer.error === 'invalid_grant' ? reconnect() : unavailable()
  }
  const tokens = await boundedJson(response)
  if (
    !object(tokens) ||
    !tokenText(tokens.access_token) ||
    !tokenText(tokens.refresh_token) ||
    tokens.token_type !== 'Bearer' ||
    typeof tokens.expires_in !== 'number' ||
    !Number.isInteger(tokens.expires_in) ||
    tokens.expires_in < 1 ||
    tokens.expires_in > 31_536_000
  )
    throw unavailable()
  const issued = {
    ...sdkIdentity(identity),
    applicationId: config.applicationId,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    tokenType: 'Bearer' as const,
    expiresIn: tokens.expires_in,
  }
  let grant: unknown
  try {
    grant = await readGrant(tokens.access_token)
  } catch (error) {
    // Discord has already replaced the old refresh token. The app checks the Discord user again before using this one.
    if (!refresh || !(error instanceof VoiceError) || error.code === 'sdk_authorization_required') throw error
    console.warn('[voice:sdk] refreshed login not checked')
    return { ...issued, scopes: ['sdk.social_layer', 'identify'] }
  }
  if (
    !object(grant) ||
    !object(grant.application) ||
    grant.application.id !== config.applicationId ||
    !Array.isArray(grant.scopes) ||
    !['sdk.social_layer', 'identify'].every(scope => (grant.scopes as unknown[]).includes(scope)) ||
    !object(grant.user) ||
    typeof grant.user.id !== 'string'
  )
    throw new VoiceError(
      'Discord voice authorization is incomplete. Connect again from the app.',
      400,
      'sdk_authorization_required',
    )
  if (grant.user.id !== identity.discordId)
    throw new VoiceError('Use the Discord account you use for CivUp.', 403, 'sdk_account_mismatch')
  return { ...issued, scopes: grant.scopes.filter((scope): scope is string => typeof scope === 'string') }
}
