import { boundedJson, object, VoiceError } from './voice-http.ts'

export class LobbyRequestError extends VoiceError {
  constructor(
    public httpStatus: number,
    public retryAt = Date.now() + 30_000,
    public uncertain = false,
  ) {
    super(
      httpStatus === 429
        ? 'Discord voice is busy. Try joining again later.'
        : 'Voice setup is still being completed. Try joining again shortly.',
      httpStatus === 429 ? 429 : 409,
      httpStatus === 429 ? 'voice_rate_limited' : 'voice_pending',
    )
  }
}

export interface DiscordVoiceLobby {
  id: string
  members: { id: string }[]
}

async function request(token: string, method: string, path: string, body?: unknown): Promise<unknown> {
  if (!token.trim()) throw new VoiceError('Discord voice is not available right now.', 503, 'voice_unavailable')
  let response: Response
  try {
    response = await fetch(`https://discord.com/api/v10/lobbies${path}`, {
      method,
      headers: { 'Authorization': `Bot ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Workers rejects error mode; manual plus explicit refusal keeps the bot token on Discord.
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      throw new Error('Unexpected Discord lobby redirect')
    }
  } catch {
    throw new LobbyRequestError(0, Date.now() + 30_000, method === 'POST' && path === '')
  }
  if (!response.ok) {
    let delay = Number(response.headers.get('Retry-After'))
    if (response.status === 429 && !(delay > 0)) {
      try {
        const value = await boundedJson(response)
        if (object(value) && typeof value.retry_after === 'number') delay = value.retry_after
      } catch {}
    } else await response.body?.cancel()
    throw new LobbyRequestError(
      response.status,
      Date.now() + (Number.isFinite(delay) && delay > 0 ? Math.min(delay * 1000, 7_200_000) : 30_000),
      method === 'POST' && path === '' && response.status >= 500,
    )
  }
  if (response.status === 204) return null
  return boundedJson(response)
}

export async function createVoiceLobby(token: string, sessionId: string, room: string): Promise<DiscordVoiceLobby> {
  const value = await request(token, 'POST', '', {
    metadata: { session: sessionId, room },
    idle_timeout_seconds: 604800,
  })
  if (!object(value) || typeof value.id !== 'string' || !/^\d{1,20}$/.test(value.id))
    throw new LobbyRequestError(0, Date.now() + 30_000, true)
  return { id: value.id, members: [] }
}

export async function addVoiceLobbyMember(token: string, lobbyId: string, discordId: string): Promise<void> {
  const value = await request(token, 'PUT', `/${lobbyId}/members/${discordId}`, { flags: 0 })
  if (!object(value) || value.id !== discordId) throw new LobbyRequestError(0)
}

export async function removeVoiceLobbyMember(token: string, lobbyId: string, discordId: string) {
  try {
    await request(token, 'DELETE', `/${lobbyId}/members/${discordId}`)
  } catch (error) {
    if (!(error instanceof LobbyRequestError && error.httpStatus === 404)) throw error
  }
}

export async function deleteVoiceLobby(token: string, lobbyId: string) {
  try {
    await request(token, 'DELETE', `/${lobbyId}`)
  } catch (error) {
    if (!(error instanceof LobbyRequestError && error.httpStatus === 404)) throw error
  }
}
