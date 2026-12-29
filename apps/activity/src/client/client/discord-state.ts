import type { DiscordActionReceipt, DiscordSnapshot } from '../platform/native-voice'
import { createSignal } from 'solid-js'

export interface DiscordStatusServices {
  snapshot: () => Promise<DiscordSnapshot>
  subscribe: (receive: (snapshot: DiscordSnapshot) => void) => Promise<() => void>
}

/** Revisions are global render order. A random owner change is not evidence of recency. */
export function createDiscordState(services: DiscordStatusServices) {
  const [snapshot, setSnapshot] = createSignal<DiscordSnapshot | null>(null)
  const [failed, setFailed] = createSignal(false)
  const [intent, setIntent] = createSignal<({ ownerId: string } & DiscordActionReceipt) | null>(null)
  let accountId: string | null = null
  let generation = 0
  let fullRevision = -1
  let orderRevision = -1
  let latestOwner: string | null = null
  let currentIntent: ({ ownerId: string } & DiscordActionReceipt) | null = null
  let current: DiscordSnapshot | null = null
  let stop: (() => void) | undefined
  let started = false
  let disposed = false
  const observers = new Set<(value: DiscordSnapshot | null) => void>()
  const notify = (value: DiscordSnapshot | null) => {
    for (const observer of observers) {
      try {
        observer(value)
      } catch (error) {
        console.error('Discord state observer failed', error)
      }
    }
  }

  function receive(value: DiscordSnapshot) {
    if (
      disposed ||
      !value ||
      typeof value.ownerId !== 'string' ||
      typeof value.voiceIntentTicket !== 'string' ||
      !Number.isSafeInteger(value.revision) ||
      value.revision < fullRevision
    )
      return
    // An older owner cannot replace the owner established by a newer receipt either.
    if (value.revision <= orderRevision && value.ownerId !== latestOwner) return
    if (value.revision === fullRevision) {
      // A successful reread can restore status-read health without replacing the
      // full frame or rolling back a newer receipt's ticket.
      if (
        accountId &&
        current &&
        value.ownerId === current.ownerId &&
        value.voiceIntentTicket === current.voiceIntentTicket &&
        value.accountId === current.accountId &&
        value.playerId === current.playerId &&
        (value.accountId === null || value.accountId === accountId)
      )
        setFailed(false)
      return
    }
    if (value.revision >= orderRevision) {
      orderRevision = value.revision
      latestOwner = value.ownerId
      currentIntent = { ownerId: value.ownerId, voiceIntentTicket: value.voiceIntentTicket, revision: value.revision }
      setIntent(currentIntent)
    }
    if (!accountId || (value.accountId !== null && value.accountId !== accountId)) {
      current = null
      setSnapshot(null)
      notify(null)
      return
    }
    fullRevision = value.revision
    current = value
    setSnapshot(value)
    setFailed(false)
    notify(value)
  }
  async function read() {
    const version = generation
    try {
      const value = await services.snapshot()
      if (version === generation && !disposed) receive(value)
    } catch (error) {
      if (version === generation && !disposed) {
        console.error('Discord status unavailable', error)
        setFailed(true)
      }
    }
  }
  function identify(id: string | null) {
    if (id === accountId) return
    generation++
    accountId = id
    current = null
    currentIntent = null
    setIntent(null)
    setSnapshot(null)
    notify(null)
    setFailed(false)
    if (started && id) void read()
  }
  async function start() {
    if (started || disposed) return
    started = true
    try {
      const cleanup = await services.subscribe(receive)
      if (disposed) {
        cleanup()
        return
      }
      stop = cleanup
      await read()
    } catch (error) {
      if (!disposed) {
        started = false
        console.error('Discord status listener unavailable', error)
        setFailed(true)
      }
    }
  }
  return {
    snapshot,
    intent,
    failed,
    identify,
    start,
    refresh: () => (started ? read() : start()),
    receive,
    receipt: (ownerId: string, value: DiscordActionReceipt) => {
      if (
        disposed ||
        current?.ownerId !== ownerId ||
        typeof value?.voiceIntentTicket !== 'string' ||
        !Number.isSafeInteger(value.revision) ||
        value.revision < orderRevision
      )
        return false
      if (value.revision === orderRevision && latestOwner !== ownerId) return false
      orderRevision = value.revision
      latestOwner = ownerId
      currentIntent = { ownerId, ...value }
      setIntent(currentIntent)
      return true
    },
    currentIntent: () => currentIntent,
    current: () => current,
    observe: (observer: (value: DiscordSnapshot | null) => void) => {
      observers.add(observer)
      return () => {
        observers.delete(observer)
      }
    },
    capture: () => ({ accountId, generation, ownerId: current?.ownerId ?? null }),
    isCurrent: (token: { accountId: string | null; generation: number; ownerId: string | null }) =>
      !disposed &&
      token.accountId !== null &&
      token.accountId === accountId &&
      token.generation === generation &&
      token.ownerId === current?.ownerId,
    dispose: () => {
      disposed = true
      generation++
      current = null
      currentIntent = null
      setIntent(null)
      setSnapshot(null)
      notify(null)
      observers.clear()
      stop?.()
    },
  }
}
