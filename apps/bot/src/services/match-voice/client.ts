import type { MatchVoiceEvent } from './coordinator.ts'
import type { MatchVoiceDrainReport, MatchVoiceSyncResult } from './index.ts'
import { parseLocationHint as matchVoiceLocationHint } from '../location-hint.ts'

type EventResult<E extends MatchVoiceEvent> = E extends { type: 'sync' }
  ? MatchVoiceSyncResult
  : E extends { type: 'drain' | 'resume' | 'status' }
    ? MatchVoiceDrainReport
    : { ok: true }

export { matchVoiceLocationHint }

/**
 * The coordinator's object name. A location hint only places an object when it is first created, so a hinted
 * coordinator gets its own name and the earlier one retires.
 */
export function matchVoiceCoordinatorName(guildId: string, locationHint: string | undefined): string {
  const hint = matchVoiceLocationHint(locationHint)
  return hint ? `${guildId}@${hint}` : guildId
}

/** The coordinator answered with an error status. */
export class MatchVoiceCoordinatorError extends Error {
  constructor(readonly status: number) {
    super(`The match voice coordinator answered ${status}`)
  }
}

/** Sends an event to the server's match voice coordinator and waits until it has been handled. */
export async function sendMatchVoiceEvent<E extends MatchVoiceEvent>(
  namespace: DurableObjectNamespace,
  guildId: string,
  event: E,
  locationHint?: string,
): Promise<EventResult<E>> {
  const name = matchVoiceCoordinatorName(guildId, locationHint)
  const hint = matchVoiceLocationHint(locationHint)
  const stub = namespace.get(namespace.idFromName(name), hint ? { locationHint: hint } : undefined)
  const response = await stub.fetch('https://match-voice.local/event', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guildId, name, event }),
  })
  if (!response.ok) throw new MatchVoiceCoordinatorError(response.status)
  return response.json<EventResult<E>>()
}
