import type { Env } from '../../env.ts'

type Bindings = Env['Bindings']
export type Membership = 'member' | 'outsider' | 'unknown'

const FRESH_MS = 10 * 60_000
const KEPT_MS = 24 * 60 * 60_000
const TIMEOUT_MS = 5_000
// Discord codes for Unknown Member and Unknown User. An unknown server is a setup problem instead.
const notMemberCodes = [10007, 10013]
const joinPath = /^\/api\/(?:sessions(?:\/[^/]+\/join)?|lobby\/[^/]+\/place)$/

const key = (env: Bindings, discordId: string) => `app-member:${allowedServers(env).join(',')}:${discordId}`

function allowedServers(env: Bindings): string[] {
  const values = [env.ALLOWED_DISCORD_GUILD_ID, ...(env.ALLOWED_DISCORD_GUILD_IDS ?? '').split(',')]
  return [...new Set(values.map(value => value?.trim() ?? '').filter(Boolean))]
}

async function askDiscord(env: Bindings, discordId: string): Promise<Membership> {
  const servers = allowedServers(env)
  if (!servers.length || !env.DISCORD_TOKEN?.trim()) return 'unknown'
  let unknown = false
  for (const server of servers) {
    try {
      const response = await fetch(
        `https://discord.com/api/v10/guilds/${server}/members/${encodeURIComponent(discordId)}`,
        { headers: { Authorization: `Bot ${env.DISCORD_TOKEN}` }, signal: AbortSignal.timeout(TIMEOUT_MS) },
      )
      if (response.ok) return 'member'
      const { code } = await response.json<{ code?: number }>()
      if (response.status === 404 && notMemberCodes.includes(code ?? 0)) continue
      console.error('[account:membership] Discord answered', response.status, code)
      unknown = true
    } catch (cause) {
      console.error('[account:membership]', cause)
      unknown = true
    }
  }
  return unknown ? 'unknown' : 'outsider'
}

/** Asks Discord every time and remembers the answer for later joins. */
export async function checkMembership(env: Bindings, discordId: string): Promise<Membership> {
  const membership = await askDiscord(env, discordId)
  try {
    if (membership === 'member')
      await env.KV.put(key(env, discordId), String(Date.now()), { expirationTtl: KEPT_MS / 1000 })
    else if (membership === 'outsider') await env.KV.delete(key(env, discordId))
  } catch (cause) {
    console.error('[account:membership]', cause)
  }
  return membership
}

export function isLobbyJoin(method: string, path: string): boolean {
  return method === 'POST' && joinPath.test(path)
}

/** Reuses a check from the last ten minutes, or from the last day while Discord cannot answer. */
export async function recentMembership(env: Bindings, discordId: string): Promise<Membership> {
  if (!allowedServers(env).length || !env.DISCORD_TOKEN?.trim()) return 'unknown'
  const checkedAt = Number(await env.KV.get(key(env, discordId)).catch(() => null)) || 0
  if (Date.now() - checkedAt < FRESH_MS) return 'member'
  const membership = await checkMembership(env, discordId)
  return membership === 'unknown' && Date.now() - checkedAt < KEPT_MS ? 'member' : membership
}

export function membershipRefusal(membership: Membership, retry: string) {
  if (membership === 'member') return null
  return membership === 'outsider'
    ? { message: `Join the Discord server first, then ${retry}.`, status: 403 }
    : { message: 'Could not check your Discord server right now. Try again in a moment.', status: 503 }
}
