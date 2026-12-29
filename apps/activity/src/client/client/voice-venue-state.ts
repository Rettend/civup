import type { VoiceSessionView, VoiceVenue, VoiceVenueInput } from '@civup/session'
import { createSignal } from 'solid-js'
import { ApiError } from '@civup/utils'

const APP_VOICE_REFUSAL = "Voice rooms can't be changed in the app yet."

export interface VoiceVenueServices {
  get: (sessionId: string, signal: AbortSignal) => Promise<VoiceSessionView>
  save: (sessionId: string, input: VoiceVenueInput) => Promise<VoiceSessionView>
  moderate: (sessionId: string, targetPlayerId: string, requestId: string, reason: string) => Promise<VoiceSessionView>
}

function isView(value: VoiceSessionView): boolean {
  const key = (roomKey: unknown) => roomKey === 'all' || roomKey === 'team:0' || roomKey === 'team:1'
  if (
    !value ||
    typeof value !== 'object' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !Array.isArray(value.roomKeys) ||
    !value.roomKeys.every(key) ||
    !value.venue ||
    !['disabled', 'native', 'external'].includes(value.venue.kind) ||
    ![value.canManage, value.canJoin, value.removed, value.cleanupPending].every(flag => typeof flag === 'boolean')
  )
    return false
  if (
    value.venue.kind === 'external' &&
    (!Array.isArray(value.venue.rooms) ||
      !value.venue.rooms.every(room => room && key(room.key) && typeof room.url === 'string'))
  )
    return false
  if (
    value.placement !== null &&
    (!value.placement ||
      typeof value.placement.epoch !== 'string' ||
      !value.placement.roomsByPlayerId ||
      typeof value.placement.roomsByPlayerId !== 'object' ||
      !Object.values(value.placement.roomsByPlayerId).every(key))
  )
    return false
  return true
}

/** No provider credentials, membership guesses, polling, or match mutations. */
export function createVoiceVenueState(services: VoiceVenueServices) {
  const [view, setView] = createSignal<VoiceSessionView | null>(null)
  const [pending, setPending] = createSignal(false)
  const [failed, setFailed] = createSignal<'load' | 'action' | null>(null)
  const [refusal, setRefusal] = createSignal<string | null>(null)
  const [identityGeneration, setIdentityGeneration] = createSignal(0)
  let owner = ''
  let sessionId: string | null = null
  let generation = 0
  let request: AbortController | null = null
  let running = false
  let current: VoiceSessionView | null = null

  function receive(value: VoiceSessionView) {
    if (!isView(value) || value.sessionId !== sessionId) return false
    if (current && current.revision > value.revision) return true
    current = value
    setView(value)
    return true
  }
  function select(id: string | null, identity: string) {
    if (id === sessionId && identity === owner) return
    generation++
    setIdentityGeneration(generation)
    request?.abort()
    request = null
    owner = identity
    sessionId = id
    current = null
    running = false
    setView(null)
    setFailed(null)
    setPending(false)
    if (id && identity) void refresh()
  }
  async function refresh() {
    if (!sessionId || !owner) return
    request?.abort()
    const controller = new AbortController()
    request = controller
    const version = generation
    setFailed(null)
    try {
      const value = await services.get(sessionId, controller.signal)
      if (version === generation && !controller.signal.aborted && !receive(value)) setFailed('load')
    } catch (error) {
      if (version === generation && !controller.signal.aborted) {
        console.error('Match voice settings unavailable', error)
        setFailed('load')
      }
    }
  }
  async function action(send: (id: string) => Promise<VoiceSessionView>) {
    if (!sessionId || !owner || running) return false
    const version = generation
    const id = sessionId
    running = true
    setPending(true)
    setFailed(null)
    setRefusal(null)
    try {
      const value = await send(id)
      if (version !== generation) return false
      if (!receive(value)) {
        setFailed('action')
        return false
      }
      return true
    } catch (error) {
      if (version === generation) {
        console.error('Match voice action failed', error)
        // An older server turns the app's room changes down and says why.
        if (error instanceof ApiError && error.message === APP_VOICE_REFUSAL) setRefusal(error.message)
        setFailed('action')
      }
      return false
    } finally {
      if (version === generation) {
        running = false
        setPending(false)
      }
    }
  }
  function save(venue: VoiceVenue) {
    const displayed = view()
    if (!displayed?.canManage) return Promise.resolve(false)
    // Capture the displayed revision and immutable intent at the click boundary.
    const input: VoiceVenueInput = {
      requestId: crypto.randomUUID(),
      expectedRevision: displayed.revision,
      venue: structuredClone(venue),
    }
    return action(id => services.save(id, input))
  }
  return {
    view,
    pending,
    failed,
    refusal,
    identityGeneration,
    receive,
    select,
    refresh,
    save,
    moderate: (targetPlayerId: string, reason: string) => {
      const requestId = crypto.randomUUID()
      return action(id => services.moderate(id, targetPlayerId, requestId, reason))
    },
    dispose: () => select(null, ''),
  }
}
export type VoiceVenueState = ReturnType<typeof createVoiceVenueState>

export function voiceLink(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && value.length <= 2048
      ? url.href
      : null
  } catch {
    return null
  }
}
