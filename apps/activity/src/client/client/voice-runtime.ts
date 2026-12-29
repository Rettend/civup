import type {
  DiscordAction,
  DiscordActionReceipt,
  DiscordMember,
  DiscordSettings,
  DiscordSnapshot,
} from '../platform/native-voice'
import type { DiscordStatusServices } from './discord-state'
import type { MatchController } from './match-controller'
import type { VoiceVenueServices } from './voice-venue-state'
import type { VoiceRoomKey } from '@civup/session'
import { createSignal } from 'solid-js'
import { createDiscordState } from './discord-state'
import { createVoiceVenueState } from './voice-venue-state'

export interface VoiceNativeServices extends DiscordStatusServices {
  /** Adapter captures the supplied immutable native snapshot, never a later owner/ticket. */
  act: (snapshot: DiscordSnapshot, action: DiscordAction) => Promise<DiscordActionReceipt>
}
interface Identity {
  accountId: string
  playerId: string
}

/** One shell owner. Native remains the sole owner of placement, audio and call intent. */
export function createVoiceRuntime(services: {
  native: VoiceNativeServices | null
  venue: VoiceVenueServices
  matches: MatchController
  identity: () => Identity | null
}) {
  const discord = services.native ? createDiscordState(services.native) : null
  const venue = createVoiceVenueState(services.venue)
  const [pending, setPending] = createSignal(false)
  const [errorCode, setErrorCode] = createSignal<string | null>(null)
  const [joinPending, setJoinPending] = createSignal(false)
  const [leavePending, setLeavePending] = createSignal(false)
  const [preparing, setPreparing] = createSignal(false)
  const [connecting, setConnecting] = createSignal(false)
  let identity = ''
  let sessionId: string | null = null
  let observingExternal: string | null = null
  let generation = 0
  let disposed = false
  let leaveEpoch = 0
  const actions = new Set<string>()
  let joining: { owner: string; ticket: string; generation: number; sessionId: string } | null = null
  let binding: { key: string; promise: Promise<boolean> } | null = null
  let nativeOwner: string | null = null
  let reportedError: string | null = null
  let connection: { cancel: () => void } | null = null
  let joinFlow: { sessionId: string; cancel: () => void } | null = null
  const identityKey = () => {
    const user = services.identity()
    return user ? `${user.accountId}\0${user.playerId}` : ''
  }
  const snapshot = () => discord?.snapshot() ?? null
  const owned = () => {
    const value = snapshot()
    const user = services.identity()
    return value && user && value.accountId === user.accountId && value.playerId === user.playerId ? value : null
  }
  function capture(displayed?: DiscordSnapshot | null) {
    if (displayed === null) return null
    const value = displayed ?? discord?.current()
    const intent = discord?.currentIntent()
    const user = services.identity()
    if (
      !value ||
      !user ||
      !intent ||
      intent.ownerId !== value.ownerId ||
      value.ownerId !== discord?.current()?.ownerId ||
      identity !== identityKey() ||
      (value.accountId !== null && value.accountId !== user.accountId) ||
      (value.playerId !== null && value.playerId !== user.playerId)
    )
      return null
    return {
      value: { ...value, voiceIntentTicket: intent.voiceIntentTicket },
      owner: discord!.capture(),
      identity,
      generation,
    }
  }
  function current(token: NonNullable<ReturnType<typeof capture>>) {
    return (
      !disposed &&
      token.generation === generation &&
      token.identity === identityKey() &&
      discord?.isCurrent(token.owner) === true
    )
  }
  async function run(action: DiscordAction, token = capture(), accepted?: (receipt: DiscordActionReceipt) => void) {
    if (!token || !services.native || !current(token)) return false
    const id = crypto.randomUUID()
    actions.add(id)
    setPending(true)
    setErrorCode(null)
    try {
      const receipt = await services.native.act(token.value, action)
      if (current(token)) {
        discord?.receipt(token.value.ownerId, receipt)
        accepted?.(receipt)
      }
      return current(token)
    } catch (error) {
      if (current(token)) {
        const code =
          error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? error.code
            : 'sdk_failed'
        console.error('Discord action failed', { action: action.type, code })
        setErrorCode(code)
      }
      return false
    } finally {
      actions.delete(id)
      if (!disposed) setPending(actions.size > 0)
    }
  }
  function select(id: string | null) {
    const key = identityKey()
    if (key !== identity || id !== sessionId) {
      joinFlow?.cancel()
      setPreparing(false)
    }
    if (key !== identity || id !== sessionId) observingExternal = null
    if (key !== identity) {
      connection?.cancel()
      generation++
      identity = key
      joining = null
      binding = null
      actions.clear()
      setPending(false)
      setJoinPending(false)
      leaveEpoch++
      setLeavePending(false)
      setErrorCode(null)
      discord?.identify(services.identity()?.accountId ?? null)
    }
    sessionId = id
    venue.select(id, key)
    reconcileInterest()
  }
  // Restore/selection can finish after the last native event, including while busy.
  // Recheck this before binding's active-call early return, not only on SDK events.
  function reconcileInterest() {
    // Native observers run before Solid commits the rendered snapshot signal.
    const value = discord?.current()
    const user = services.identity()
    if (joinFlow) {
      services.matches.setVoiceInterest(joinFlow.sessionId, true)
      return
    }
    if (!value || !user || value.accountId !== user.accountId || value.playerId !== user.playerId) return
    if (value?.sessionId && value.sessionId === sessionId) {
      setPreparing(false)
      const pinned = !!joining || ['connected', 'joining', 'moving', 'error'].includes(value.callStatus)
      services.matches.setVoiceInterest(value.sessionId, pinned)
    } else if (value?.sessionId === null && !joining) {
      services.matches.setVoiceInterest(observingExternal === sessionId ? sessionId : null, false)
    }
  }
  function bind(token: NonNullable<ReturnType<typeof capture>>, id: string) {
    if (token.value.sessionId === id) return Promise.resolve(true)
    const key = `${token.value.ownerId}\0${token.value.voiceIntentTicket}\0${id}`
    if (binding?.key === key) return binding.promise
    // The selected socket is also the spectator's lifecycle feed; this is not roster admission.
    if (!services.matches.setVoiceInterest(id, !!joining)) return Promise.resolve(false)
    const promise = run({ type: 'selectSession', sessionId: id }, token)
    setPreparing(true)
    const receipt = { key, promise }
    binding = receipt
    void promise
      .then(accepted => {
        if (!accepted && binding === receipt) setPreparing(false)
      })
      .finally(() => {
        if (binding === receipt) binding = null
      })
    return promise
  }
  async function syncBinding() {
    reconcileInterest()
    // Opening a page does not issue native voice actions. Selection is part of
    // the deliberate Join flow; restoring an existing call still pins its feed.
  }
  async function join(displayed?: DiscordSnapshot | null, roomKey?: VoiceRoomKey) {
    const token = capture(displayed)
    const id = sessionId
    const view = venue.view()
    if (
      !token ||
      !id ||
      token.value.sessionId !== id ||
      !view?.canJoin ||
      view.venue.kind !== 'native' ||
      (roomKey != null && !view.roomKeys.includes(roomKey)) ||
      token.value.status !== 'ready' ||
      !token.value.capabilities.voice
    )
      return false
    const receipt = { owner: token.value.ownerId, ticket: token.value.voiceIntentTicket, generation, sessionId: id }
    joining = receipt
    setJoinPending(true)
    if (!services.matches.setVoiceInterest(id, true)) {
      joining = null
      setJoinPending(false)
      return false
    }
    // Selection consumes a different ticket. Join never chains after an awaited selection.
    const accepted = await run(roomKey == null ? { type: 'join' } : { type: 'join', roomKey }, token)
    if (!accepted && joining === receipt) {
      joining = null
      setJoinPending(false)
      services.matches.setVoiceInterest(id, false)
    }
    return accepted
  }
  async function leave(displayed?: DiscordSnapshot | null) {
    joinFlow?.cancel()
    const token = capture(displayed)
    if (!token || !discord) return false
    joining = null
    setJoinPending(false)
    setPreparing(false)
    const epoch = ++leaveEpoch
    setLeavePending(true)
    // Leave is never serialized behind Join/move/settings or blocked by a busy UI.
    let cancel = () => {}
    const observed = new Promise<boolean>(resolve => {
      let stop = () => {}
      const timeout = setTimeout(() => {
        stop()
        resolve(false)
      }, 8000)
      cancel = () => {
        clearTimeout(timeout)
        stop()
        resolve(false)
      }
      stop = discord.observe(value => {
        if (!current(token) || !value) {
          clearTimeout(timeout)
          stop()
          resolve(false)
          return
        }
        if (value.voiceIntentTicket !== token.value.voiceIntentTicket && value.callStatus === 'disconnected') {
          clearTimeout(timeout)
          stop()
          resolve(true)
        }
      })
    })
    try {
      if (!(await run({ type: 'leave' }, token))) {
        cancel()
        return false
      }
      return await observed
    } finally {
      if (epoch === leaveEpoch) setLeavePending(false)
    }
  }
  const stopObserving = discord?.observe(value => {
    if (!value) {
      nativeOwner = null
      joining = null
      setJoinPending(false)
      return
    }
    if (nativeOwner !== value.ownerId) {
      joinFlow?.cancel()
      connection?.cancel()
      nativeOwner = value.ownerId
      setPreparing(false)
      actions.clear()
      binding = null
      setPending(false)
      setErrorCode(null)
    }
    const code = value.errorCode ?? value.unavailableReason
    if (code && code !== reportedError)
      console.error('Discord connection state failed', {
        code,
        status: value.status,
        stage: value.errorStage ?? null,
        sdk: value.sdkError ?? null,
      })
    reportedError = code
    if (
      joining &&
      (joining.owner !== value.ownerId ||
        joining.generation !== generation ||
        value.callStatus === 'joining' ||
        value.callStatus === 'connected')
    ) {
      joining = null
      setJoinPending(false)
    }
    reconcileInterest()
  })
  /** A receipt only acknowledges ingress. Wait for the worker's matching full state.
   * Every continuation requires the exact owner, identity, selection and issued ticket;
   * a Leave, disconnect, unrelated action or replacement owner cancels the old click.
   */
  function waitForState(
    token: NonNullable<ReturnType<typeof capture>>,
    receipt: DiscordActionReceipt,
    ready: (value: DiscordSnapshot) => boolean,
    cancelled: () => boolean,
    signal: AbortSignal,
    timeoutMs: number,
  ) {
    return new Promise<DiscordSnapshot | null>(resolve => {
      let stop = () => {}
      const finish = (value: DiscordSnapshot | null) => {
        clearTimeout(timeout)
        stop()
        signal.removeEventListener('abort', abort)
        resolve(value)
      }
      const abort = () => finish(null)
      const check = (value: DiscordSnapshot | null) => {
        if (cancelled() || !current(token) || !value) return finish(null)
        const intent = discord?.currentIntent()
        if (intent?.voiceIntentTicket !== receipt.voiceIntentTicket) {
          setErrorCode('voice_changed')
          return finish(null)
        }
        if (value.revision < receipt.revision || value.voiceIntentTicket !== receipt.voiceIntentTicket) return
        if (ready(value)) return finish(value)
        // The ingress snapshot may still contain the preceding action's error.
        if (value.revision > receipt.revision && (value.errorCode || !value.available || value.status === 'error'))
          return finish(null)
      }
      const timeout = setTimeout(() => {
        if (!cancelled() && current(token)) setErrorCode('voice_timeout')
        finish(null)
      }, timeoutMs)
      stop = discord!.observe(check)
      signal.addEventListener('abort', abort, { once: true })
      check(discord!.current())
    })
  }
  async function connect(displayed?: DiscordSnapshot | null) {
    const token = capture(displayed)
    if (!token || connection || !token.value.available) return null
    if (token.value.status === 'ready') return token.value
    const controller = new AbortController()
    const attempt = { cancel: () => controller.abort() }
    connection = attempt
    setConnecting(true)
    try {
      let receipt: DiscordActionReceipt | null = null
      if (
        !(await run({ type: 'enable' }, token, value => {
          receipt = value
        })) ||
        !receipt
      )
        return null
      return await waitForState(
        token,
        receipt,
        value => value.status === 'ready',
        () => controller.signal.aborted,
        controller.signal,
        120_000,
      )
    } finally {
      if (connection === attempt) {
        connection = null
        setConnecting(false)
      }
    }
  }
  async function requestJoin(displayed?: DiscordSnapshot | null, roomKey?: VoiceRoomKey) {
    const token = capture(displayed)
    const id = sessionId
    const view = venue.view()
    if (
      !token ||
      !id ||
      joinFlow ||
      !view?.canJoin ||
      view.venue.kind !== 'native' ||
      !token.value.available ||
      (roomKey != null && !view.roomKeys.includes(roomKey))
    )
      return false
    const controller = new AbortController()
    const attempt = {
      sessionId: id,
      cancel: () => {
        controller.abort()
        connection?.cancel()
      },
    }
    joinFlow = attempt
    setJoinPending(true)
    const valid = () =>
      !controller.signal.aborted &&
      current(token) &&
      sessionId === id &&
      venue.view()?.venue.kind === 'native' &&
      venue.view()?.canJoin === true &&
      (roomKey == null || venue.view()?.roomKeys.includes(roomKey) === true)
    try {
      if (!services.matches.setVoiceInterest(id, true)) return false
      let value = token.value.status === 'ready' ? token.value : await connect(token.value)
      if (!valid()) return false
      if (!value || value.status !== 'ready' || !value.capabilities.voice) return false
      if (value.voiceIntentTicket !== discord!.currentIntent()?.voiceIntentTicket) return false
      if (value.sessionId !== id) {
        const selected = capture(value)
        if (!selected) return false
        setPreparing(true)
        let receipt: DiscordActionReceipt | null = null
        if (
          !(await run({ type: 'selectSession', sessionId: id }, selected, result => {
            receipt = result
          })) ||
          !receipt
        )
          return false
        value = await waitForState(
          selected,
          receipt,
          state => state.sessionId === id,
          () => !valid(),
          controller.signal,
          8000,
        )
        setPreparing(false)
        if (!value || !valid()) return false
      }
      // Reuse only this operation's observed full snapshot, never recapture a later
      // owner's or a later action's ticket after the selection wait.
      const intent = discord!.currentIntent()
      if (!valid() || value.voiceIntentTicket !== intent?.voiceIntentTicket) return false
      return await join(value, roomKey)
    } finally {
      if (joinFlow === attempt) {
        joinFlow = null
        setPreparing(false)
        if (!joining) setJoinPending(false)
        const value = discord?.current()
        const user = services.identity()
        const hasCall =
          value &&
          user &&
          value.accountId === user.accountId &&
          value.playerId === user.playerId &&
          ['connected', 'joining', 'moving', 'error'].includes(value.callStatus)
        // Setup can fail before native has an account or session to reconcile.
        // Release only this setup's pin, never a pending Join or an observed call.
        if (
          !joining &&
          !hasCall &&
          token.generation === generation &&
          token.identity === identityKey() &&
          sessionId === id
        )
          services.matches.setVoiceInterest(observingExternal === id ? id : null, false)
        reconcileInterest()
      }
    }
  }
  function peer(
    member: DiscordMember,
    change: { muted?: boolean; volume?: number },
    displayed?: DiscordSnapshot | null,
  ) {
    const token = capture(displayed)
    const value = owned()
    if (
      !token ||
      !value ||
      value.callStatus !== 'connected' ||
      token.value.sessionId !== value.sessionId ||
      token.value.roomKey !== value.roomKey ||
      !value.rooms
        .find(room => room.key === value.roomKey)
        ?.members.some(candidate => candidate.memberId === member.memberId && candidate.playerId === member.playerId)
    )
      return Promise.resolve(false)
    return run(
      {
        type: 'peer',
        memberId: member.memberId,
        muted: change.muted ?? member.locallyMuted,
        volume: change.volume ?? member.volume,
      },
      token,
    )
  }
  return {
    discord,
    venue,
    snapshot,
    owned,
    pending,
    errorCode,
    joinPending,
    leavePending,
    preparing,
    connecting,
    select,
    syncBinding,
    prepare: (displayed: DiscordSnapshot | null) => {
      const token = capture(displayed)
      if (!token || !sessionId || token.value.status !== 'ready') return Promise.resolve(false)
      return bind(token, sessionId)
    },
    start: () => discord?.start(),
    observeSession: () => {
      const value = discord?.current()
      if (venue.view()?.venue.kind === 'external') observingExternal = sessionId
      return (
        !!sessionId &&
        services.matches.setVoiceInterest(
          sessionId,
          !!joining ||
            (!!value &&
              value.sessionId === sessionId &&
              ['connected', 'joining', 'moving', 'error'].includes(value.callStatus)),
        )
      )
    },
    run,
    connect,
    requestJoin,
    join,
    leave,
    peer,
    act: (action: DiscordAction, displayed: DiscordSnapshot | null) => {
      if (action.type === 'disconnect') {
        joinFlow?.cancel()
        connection?.cancel()
      }
      return run(action, displayed ? capture(displayed) : null)
    },
    move: (roomKey: VoiceRoomKey, displayed?: DiscordSnapshot | null) =>
      run({ type: 'move', roomKey }, capture(displayed)),
    saveSettings: (settings: DiscordSettings, displayed?: DiscordSnapshot | null) =>
      run({ type: 'settings', settings: structuredClone(settings) }, capture(displayed)),
    dispose: () => {
      disposed = true
      joinFlow?.cancel()
      connection?.cancel()
      generation++
      leaveEpoch++
      joining = null
      binding = null
      stopObserving?.()
      discord?.dispose()
      venue.dispose()
    },
  }
}
export type VoiceRuntime = ReturnType<typeof createVoiceRuntime>
