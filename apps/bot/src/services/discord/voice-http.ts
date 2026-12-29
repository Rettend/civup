import type { VoiceErrorCode } from '@civup/session'

export class VoiceError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code: VoiceErrorCode = 'invalid_voice_request',
  ) {
    super(message)
  }
}

export async function boundedJson(response: Response, maximum = 64 * 1024): Promise<unknown> {
  if (Number(response.headers.get('Content-Length') ?? 0) > maximum) throw new Error('Oversized voice response')
  if (!response.body) throw new Error('Missing voice response')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      length += next.value.length
      if (length > maximum) throw new Error('Oversized voice response')
      chunks.push(next.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return JSON.parse(new TextDecoder().decode(bytes))
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function voiceRequestBody(request: Request): Promise<Record<string, unknown>> {
  let value: unknown
  try {
    value = await boundedJson(new Response(request.body, { headers: request.headers }), 16 * 1024)
  } catch {
    throw new VoiceError('This voice action could not be read. Try it again from the app.')
  }
  if (!object(value)) throw new VoiceError('This voice action could not be read. Try it again from the app.')
  return value
}

export function exactKeys(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some(key => !keys.includes(key)))
    throw new VoiceError('Send only the requested voice settings.')
}

export function requestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(value))
    throw new VoiceError('Start this voice action again from the app.')
  return value
}

export function voiceResponse(error: unknown): Response {
  if (error instanceof VoiceError) {
    const headers = new Headers({ 'Cache-Control': 'no-store' })
    if ('retryAt' in error && typeof error.retryAt === 'number')
      headers.set('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))))
    return Response.json({ error: error.message, code: error.code }, { status: error.status, headers })
  }
  console.error('[voice:request] unavailable')
  return Response.json(
    { error: 'Could not update voice right now.', code: 'voice_unavailable' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  )
}
