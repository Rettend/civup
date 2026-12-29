const GUILDS = 1 << 0
const GUILD_VOICE_STATES = 1 << 7
export const VOICE_SNAPSHOT_INTENTS = GUILDS | GUILD_VOICE_STATES
export const VOICE_SNAPSHOT_TIMEOUT_MS = 5_000
/** A larger server payload than this is dropped, and player voice states are used instead. */
export const VOICE_SNAPSHOT_MAX_PAYLOAD = 8 * 1024 * 1024

/** The parts of a WebSocket the snapshot needs. Both the Workers and the standard WebSocket fit. */
export interface GatewaySocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number; reason?: string }) => void): void
  addEventListener(type: 'error', listener: (event: unknown) => void): void
}

export interface GatewayBotInfo {
  url: string
  session_start_limit: { total: number; remaining: number; reset_after: number; max_concurrency: number }
}

export interface GuildVoiceStates {
  /** User id and voice channel id for everyone connected to voice in the server. */
  states: [string, string][]
  identifyMs: number
}

export class GatewaySnapshotError extends Error {
  constructor(
    message: string,
    readonly closeCode?: number,
    /** True when the bot chose not to identify, so nothing failed. */
    readonly skipped = false,
  ) {
    super(message)
    this.name = 'GatewaySnapshotError'
  }
}

/** Opens a gateway connection from a Worker with an outbound WebSocket upgrade, giving up after the timeout. */
export async function openWorkerGatewaySocket(
  url: string,
  timeoutMs = VOICE_SNAPSHOT_TIMEOUT_MS,
): Promise<GatewaySocket> {
  const endpoint = new URL(url)
  endpoint.protocol = endpoint.protocol === 'ws:' ? 'http:' : 'https:'
  endpoint.searchParams.set('v', '10')
  endpoint.searchParams.set('encoding', 'json')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response: Response
  try {
    response = await fetch(endpoint, { headers: { Upgrade: 'websocket' }, signal: controller.signal })
  } catch (error) {
    if (controller.signal.aborted) throw new GatewaySnapshotError(`Gateway upgrade took longer than ${timeoutMs} ms`)
    throw error
  } finally {
    clearTimeout(timer)
  }
  const socket = (response as Response & { webSocket?: WebSocket | null }).webSocket
  if (!socket) throw new GatewaySnapshotError(`Gateway upgrade failed with status ${response.status}`)
  socket.accept()
  return socket as unknown as GatewaySocket
}

function payloadSize(data: unknown): number {
  if (typeof data === 'string') return data.length
  if (data instanceof ArrayBuffer) return data.byteLength
  if (ArrayBuffer.isView(data)) return data.byteLength
  return 0
}

/**
 * Identifies once, waits for the server's GUILD_CREATE and returns its voice states, then closes.
 * Keeps only user and channel ids from the payload. `beforeIdentify` runs right before IDENTIFY is sent;
 * returning false closes the connection without identifying.
 */
export function collectGuildVoiceStates(
  socket: GatewaySocket,
  token: string,
  guildId: string,
  timeoutMs = VOICE_SNAPSHOT_TIMEOUT_MS,
  beforeIdentify: () => Promise<boolean> = async () => true,
): Promise<GuildVoiceStates> {
  const started = performance.now()
  return new Promise((resolve, reject) => {
    let done = false
    let identifiedAt = 0
    let sequence: number | null = null
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const send = (payload: unknown) => {
      try {
        socket.send(JSON.stringify(payload))
      } catch (error) {
        finish(new GatewaySnapshotError(`Could not write to the gateway: ${String(error)}`))
      }
    }
    const finish = (error: Error | null, result?: GuildVoiceStates) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearInterval(heartbeat)
      try {
        socket.close(1000, 'done')
      } catch {}
      if (error) reject(error)
      else resolve(result!)
    }
    const timer = setTimeout(
      () => finish(new GatewaySnapshotError(`No server data from the gateway within ${timeoutMs} ms`)),
      timeoutMs,
    )
    const identify = async () => {
      let allowed: boolean
      try {
        allowed = await beforeIdentify()
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
        return
      }
      if (done) return
      if (!allowed) {
        finish(new GatewaySnapshotError('Another voice snapshot is allowed to identify instead', undefined, true))
        return
      }
      identifiedAt = performance.now()
      send({
        op: 2,
        d: {
          token,
          intents: VOICE_SNAPSHOT_INTENTS,
          properties: { os: 'linux', browser: 'civup', device: 'civup' },
          compress: false,
          large_threshold: 50,
        },
      })
    }
    socket.addEventListener('message', event => {
      if (done) return
      if (payloadSize(event.data) > VOICE_SNAPSHOT_MAX_PAYLOAD) {
        finish(new GatewaySnapshotError('The server data from the gateway is too large'))
        return
      }
      if (typeof event.data !== 'string') return
      let payload: { op?: number; s?: number | null; t?: string | null; d?: any }
      try {
        payload = JSON.parse(event.data)
      } catch {
        return
      }
      if (typeof payload.s === 'number') sequence = payload.s
      if (payload.op === 10) {
        const interval = Number(payload.d?.heartbeat_interval)
        if (interval > 0 && interval < timeoutMs) heartbeat = setInterval(() => send({ op: 1, d: sequence }), interval)
        void identify()
      } else if (payload.op === 1) send({ op: 1, d: sequence })
      else if (payload.op === 7 || payload.op === 9) {
        finish(new GatewaySnapshotError(`Gateway asked to ${payload.op === 7 ? 'reconnect' : 'start over'}`))
      } else if (payload.op === 0 && payload.t === 'READY') {
        const guilds = (payload.d?.guilds ?? []) as { id?: string }[]
        if (!guilds.some(guild => guild.id === guildId))
          finish(new GatewaySnapshotError('The bot is not in the match voice server'))
      } else if (payload.op === 0 && payload.t === 'GUILD_CREATE' && payload.d?.id === guildId) {
        if (payload.d.unavailable) return finish(new GatewaySnapshotError('The match voice server is unavailable'))
        const states: [string, string][] = []
        for (const state of (payload.d.voice_states ?? []) as { user_id?: string; channel_id?: string | null }[])
          if (state.user_id && state.channel_id) states.push([state.user_id, state.channel_id])
        finish(null, { states, identifyMs: Math.round(performance.now() - (identifiedAt || started)) })
      }
    })
    socket.addEventListener('close', event => {
      finish(new GatewaySnapshotError(`Gateway closed with code ${event.code}`, event.code))
    })
    socket.addEventListener('error', () => finish(new GatewaySnapshotError('Gateway connection failed')))
  })
}
