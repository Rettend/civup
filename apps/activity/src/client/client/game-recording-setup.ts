import type { SessionStateSnapshot } from '@civup/session'
import type { AssociatedGameCaptureContext, GameCaptureContext, GameCaptureSlot } from '@civup/session/game-archive'
import { createSignal, untrack } from 'solid-js'
import { ApiError } from '@civup/utils'

export interface RecordingPlayer {
  playerId: string
  displayName: string
  team: number | null
}
export interface RecordingSetupScope {
  sessionId: string
  hostId: string
  version: number
  phase: 'open' | 'draft' | 'swap' | 'active' | 'reported' | 'cancelled'
  roster: RecordingPlayer[]
  currentPlayerId: string | null
  accountId: string | null
}
export interface RecordingSlotHint {
  slot: number
  leader?: string | null
  team?: number | null
  human?: boolean | null
}
export interface RecordingApprovalBody {
  expectedVersion: number
  commandKey: string
  previousAttemptId?: string
  slots: { slot: number; playerId: string; leader?: string }[]
}
export interface RecordingSetupApi {
  get: <T>(path: string) => Promise<T>
  post: <T>(path: string, body: unknown) => Promise<T>
}
export type RecordingApprovalFollowUp = (context: AssociatedGameCaptureContext) => void | Promise<void>
type JournalStorage = Pick<Storage, 'getItem' | 'setItem'>
export interface RecordingJournalLock {
  request<T>(name: string, work: () => T): Promise<T>
}
export const RECORDING_SETUP_LOCK = 'civup.recording-setup.v1'
class RecordingStorageUnavailable extends Error {}
class StaleRecordingAction extends Error {}
function browserJournalLockAvailable() {
  try {
    return typeof globalThis.navigator?.locks?.request === 'function'
  } catch {
    return false
  }
}
export const browserRecordingJournalLock: RecordingJournalLock = {
  async request(name, work) {
    let entered = false
    try {
      const locks = globalThis.navigator?.locks
      if (!locks?.request) throw new RecordingStorageUnavailable('Recording requires origin-wide storage coordination')
      return await locks.request(name, { mode: 'exclusive' }, () => {
        entered = true
        return work()
      })
    } catch (error) {
      if (!entered) throw new RecordingStorageUnavailable('Origin-wide recording storage lock is unavailable')
      throw error
    }
  },
}
interface Intent {
  scope: string
  json: string
  players: RecordingPlayer[]
  status: 'retry' | 'review'
  acceptedAttemptId?: string
}
export interface EarlierRecordingConfirmation {
  key: string
  players: RecordingPlayer[]
  state: 'unchecked' | 'checking' | 'active' | 'retired' | 'unknown' | 'removing'
}
function savedScope(intent: Intent): [string | null, string, string] {
  const value: unknown = JSON.parse(intent.scope)
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    (value[0] !== null && typeof value[0] !== 'string') ||
    typeof value[1] !== 'string' ||
    !value[1] ||
    typeof value[2] !== 'string' ||
    !value[2]
  )
    throw new Error('Invalid recording owner')
  return value as [string | null, string, string]
}
const sameIntent = (left: Intent, right: Intent) => JSON.stringify(left) === JSON.stringify(right)
export const RECORDING_SETUP_JOURNAL = 'civup.recording-setup.v1'
const MAX_INTENTS = 16
const MAX_JOURNAL_BYTES = 128 * 1024
const MAX_INTENT_BYTES = 8192

function scopeKey(scope: RecordingSetupScope) {
  return JSON.stringify([scope.accountId, scope.currentPlayerId, scope.sessionId])
}
function snapshotKey(scope: RecordingSetupScope) {
  return JSON.stringify([
    scopeKey(scope),
    scope.hostId,
    scope.version,
    scope.phase,
    scope.roster.map(player => [player.playerId, player.team]),
  ])
}
export function completeRecordingSlots(players: RecordingPlayer[], slots: { slot: number; playerId: string }[]) {
  return (
    players.length >= 2 &&
    players.length <= 12 &&
    slots.length === players.length &&
    new Set(players.map(player => player.playerId)).size === players.length &&
    new Set(slots.map(slot => slot.playerId)).size === players.length &&
    new Set(slots.map(slot => slot.slot)).size === players.length &&
    slots.every(
      slot =>
        Number.isSafeInteger(slot.slot) &&
        slot.slot >= 0 &&
        slot.slot <= 61 &&
        players.some(player => player.playerId === slot.playerId),
    )
  )
}
function sameSlots(actual: GameCaptureSlot[], expected: GameCaptureSlot[]) {
  return (
    actual.length === expected.length &&
    actual.every(slot =>
      expected.some(value => value.playerId === slot.playerId && value.slot === slot.slot && value.team === slot.team),
    )
  )
}
function intentSlots(intent: Intent): GameCaptureSlot[] {
  const body = JSON.parse(intent.json) as RecordingApprovalBody
  return body.slots.map(slot => ({
    slot: slot.slot,
    playerId: slot.playerId,
    team: intent.players.find(player => player.playerId === slot.playerId)!.team,
  }))
}
function readJournal(storage: JournalStorage): Intent[] {
  const raw = storage.getItem(RECORDING_SETUP_JOURNAL)
  if (!raw) return []
  if (raw.length > MAX_JOURNAL_BYTES) throw new Error('Recording journal exceeds limit')
  const entries = JSON.parse(raw) as Intent[]
  if (!Array.isArray(entries) || entries.length > MAX_INTENTS) throw new Error('Invalid recording journal')
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry.scope !== 'string' ||
      typeof entry.json !== 'string' ||
      entry.json.length > MAX_INTENT_BYTES ||
      !['retry', 'review'].includes(entry.status) ||
      !Array.isArray(entry.players)
    )
      throw new Error('Invalid recording intent')
    savedScope(entry)
    const body = JSON.parse(entry.json) as RecordingApprovalBody
    if (
      !Number.isSafeInteger(body.expectedVersion) ||
      body.expectedVersion < 0 ||
      typeof body.commandKey !== 'string' ||
      !/^[\w-]{1,80}$/.test(body.commandKey) ||
      (body.previousAttemptId !== undefined && typeof body.previousAttemptId !== 'string') ||
      !Array.isArray(body.slots) ||
      !completeRecordingSlots(entry.players, body.slots)
    )
      throw new Error('Invalid recording intent body')
  }
  if (new Set(entries.map(entry => entry.scope)).size !== entries.length) throw new Error('Duplicate recording intents')
  return entries
}

/** One bounded, durable exact request per account/player/session. No background retries or startup account reads. */
export function createGameRecordingSetupController(
  api: RecordingSetupApi,
  options: {
    storage?: JournalStorage
    journalLock?: RecordingJournalLock
    onApproved?: (context: AssociatedGameCaptureContext) => void | Promise<void>
    prepareApproval?: () => Promise<RecordingApprovalFollowUp | undefined>
    /** The leader the host's game has in each of these slots, saved since `after`. */
    seatLeaders?: (after: number, slots: number[]) => Promise<string[] | null>
  } = {},
) {
  const [context, setContext] = createSignal<GameCaptureContext | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [storageFailed, setStorageFailed] = createSignal(false)
  const [storageUnavailable, setStorageUnavailable] = createSignal(false)
  const [callbackFailed, setCallbackFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [status, setStatus] = createSignal<'editing' | 'retry' | 'review' | 'confirmed'>('editing')
  const [pendingBody, setPendingBody] = createSignal<RecordingApprovalBody | null>(null)
  const [pendingPlayers, setPendingPlayers] = createSignal<RecordingPlayer[]>([])
  const [recoveryOpen, setRecoveryOpen] = createSignal(false)
  const [earlierConfirmations, setEarlierConfirmations] = createSignal<EarlierRecordingConfirmation[]>([])
  const [foreignConfirmations, setForeignConfirmations] = createSignal(false)
  const [recoveryFailed, setRecoveryFailed] = createSignal(false)
  const recovery = new Map<string, { intent: Intent; state: EarlierRecordingConfirmation['state']; request: number }>()
  let recoveryEpoch = 0
  let scope: RecordingSetupScope | null = null
  let snapshot = ''
  let epoch = 0
  let loadId = 0
  const [running, setRunning] = createSignal(false)
  let intent: Intent | null = null
  let writing = false
  let sending = false

  function storage() {
    return options.storage ?? window.localStorage
  }
  function journalSection<T>(current: () => boolean, work: () => T): Promise<T> {
    return (options.journalLock ?? browserRecordingJournalLock).request(RECORDING_SETUP_LOCK, () => {
      if (!current()) throw new StaleRecordingAction()
      return work()
    })
  }
  function storageError(error: unknown) {
    setStorageFailed(true)
    if (error instanceof RecordingStorageUnavailable) setStorageUnavailable(true)
  }
  function updateJournal(value: Intent | null, original: Intent | undefined, current: () => boolean) {
    return journalSection(current, () => {
      const target = value?.scope ?? original?.scope
      if (!target) return
      if (value && value.json.length > MAX_INTENT_BYTES) throw new Error('Recording intent exceeds limit')
      const store = storage()
      const entries = readJournal(store)
      const existing = entries.find(entry => entry.scope === target)
      // Another mounted form/tab must not overwrite an unresolved request.
      if (original ? !existing || !sameIntent(existing, original) : !!existing)
        throw new Error('Recording intent or receipt changed')
      const next = entries.filter(entry => entry.scope !== target)
      if (value) next.push(value)
      if (next.length > MAX_INTENTS) throw new Error('Recording journal full')
      const json = JSON.stringify(next)
      if (json.length > MAX_JOURNAL_BYTES) throw new Error('Recording journal full')
      if (!current()) throw new StaleRecordingAction()
      store.setItem(RECORDING_SETUP_JOURNAL, json)
      if (store.getItem(RECORDING_SETUP_JOURNAL) !== json) throw new Error('Recording journal write not retained')
    })
  }
  function syncIntent(value: Intent | null) {
    intent = value
    setPendingBody(value ? JSON.parse(value.json) : null)
    setPendingPlayers(value ? structuredClone(value.players) : [])
    setStatus(value?.status ?? (untrack(context)?.status === 'associated' ? 'confirmed' : 'editing'))
  }
  function owns(version: number, key: string) {
    return version === epoch && snapshot === key
  }
  function eligible(value: RecordingSetupScope | null): value is RecordingSetupScope {
    return (
      !!value?.currentPlayerId &&
      value.phase === 'active' &&
      value.roster.some(p => p.playerId === value.currentPlayerId)
    )
  }
  function matchesContext(value: GameCaptureContext, bound: RecordingSetupScope) {
    return (
      value.schemaVersion === 1 &&
      value.sessionId === bound.sessionId &&
      value.playerId === bound.currentPlayerId &&
      value.accountId === bound.accountId &&
      value.sessionVersion === bound.version &&
      value.expiresAt > Date.now() &&
      (value.status !== 'associated' ||
        (value.phase === 'active' &&
          completeRecordingSlots(bound.roster, value.slots) &&
          value.slots.every(slot => bound.roster.some(p => p.playerId === slot.playerId && p.team === slot.team))))
    )
  }
  async function load() {
    if (!eligible(scope)) return false
    const bound = scope
    const version = epoch
    const key = snapshot
    const request = ++loadId
    setLoading(true)
    setLoadFailed(false)
    try {
      const value = await api.get<GameCaptureContext>(
        `/api/games/${encodeURIComponent(bound.sessionId)}/capture-context`,
      )
      if (!owns(version, key) || request !== loadId) return false
      if (!matchesContext(value, bound)) throw new Error('Recording context does not match selected match')
      setContext(value)
      if (!intent) setStatus(value.status === 'associated' ? 'confirmed' : 'editing')
      return true
    } catch (error) {
      console.error('Recording setup refresh failed', error)
      if (owns(version, key) && request === loadId) {
        setContext(null)
        setLoadFailed(true)
      }
      return false
    } finally {
      if (owns(version, key) && request === loadId) setLoading(false)
    }
  }
  async function bind(value: RecordingSetupScope) {
    const next = snapshotKey(value)
    if (next === snapshot) return
    epoch++
    loadId++
    scope = structuredClone(value)
    snapshot = next
    setContext(null)
    setLoading(false)
    setLoadFailed(false)
    setStorageFailed(false)
    setStorageUnavailable(false)
    setCallbackFailed(false)
    setBusy(false)
    writing = false
    recoveryEpoch++
    recovery.clear()
    setRecoveryOpen(false)
    setEarlierConfirmations([])
    setForeignConfirmations(false)
    setRecoveryFailed(false)
    syncIntent(null)
    if (!eligible(scope)) return
    if (scope.currentPlayerId === scope.hostId) {
      if (!options.journalLock && !browserJournalLockAvailable()) storageError(new RecordingStorageUnavailable())
      try {
        syncIntent(readJournal(storage()).find(entry => entry.scope === scopeKey(value)) ?? null)
      } catch (error) {
        console.error('Recording setup journal unavailable', error)
        setStorageFailed(true)
      }
    }
    await load()
  }
  function ownedEarlier(value: Intent, bound: RecordingSetupScope) {
    const [accountId, playerId, sessionId] = savedScope(value)
    return accountId === bound.accountId && playerId === bound.currentPlayerId && sessionId !== bound.sessionId
  }
  function publishRecovery() {
    setEarlierConfirmations(
      [...recovery].map(([key, entry]) => ({
        key,
        players: structuredClone(entry.intent.players),
        state: entry.state,
      })),
    )
  }
  /** Local enumeration only. Each server read requires a separate explicit Check match action. */
  function openRecovery() {
    if (!eligible(scope)) return
    recoveryEpoch++
    recovery.clear()
    setRecoveryOpen(true)
    setEarlierConfirmations([])
    setForeignConfirmations(false)
    setRecoveryFailed(false)
    try {
      const entries = readJournal(storage())
      for (const entry of entries)
        if (ownedEarlier(entry, scope)) recovery.set(entry.scope, { intent: entry, state: 'unchecked', request: 0 })
      setForeignConfirmations(
        entries.some(entry => {
          const [accountId, playerId] = savedScope(entry)
          return accountId !== scope!.accountId || playerId !== scope!.currentPlayerId
        }),
      )
      publishRecovery()
    } catch (error) {
      console.error('Saved recording retries could not be read', error)
      setRecoveryFailed(true)
    }
  }
  async function checkEarlier(key: string) {
    if (!eligible(scope)) return
    const bound = scope
    const entry = recovery.get(key)
    if (!entry || entry.state === 'checking' || entry.state === 'removing' || !ownedEarlier(entry.intent, bound)) return
    const version = epoch
    const selected = snapshot
    const generation = recoveryEpoch
    const request = ++entry.request
    const prior = entry.state
    entry.state = 'checking'
    publishRecovery()
    setRecoveryFailed(false)
    const current = () =>
      owns(version, selected) &&
      generation === recoveryEpoch &&
      recovery.get(key) === entry &&
      entry.request === request
    try {
      const saved = readJournal(storage()).find(value => value.scope === key)
      if (!saved || !sameIntent(saved, entry.intent)) throw new Error('Saved recording retry changed')
      const sessionId = savedScope(entry.intent)[2]
      const value = await api.get<SessionStateSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}`)
      if (!current()) return
      const session = value.session
      if (
        session.sessionId !== sessionId ||
        typeof session.hostId !== 'string' ||
        !session.hostId ||
        !Number.isSafeInteger(session.version) ||
        session.version < 0 ||
        !['open', 'draft', 'swap', 'active', 'reported', 'cancelled'].includes(session.phase)
      )
        throw new Error('Saved recording match could not be verified')
      entry.state =
        session.phase === 'reported' || session.phase === 'cancelled' || session.hostId !== bound.currentPlayerId
          ? 'retired'
          : session.phase === 'active'
            ? 'active'
            : 'unknown'
    } catch (error) {
      console.error('Earlier recording match check failed', error)
      if (!current()) return
      // A failed refresh does not downgrade a previously known active-host retry into a disposable one.
      entry.state = prior === 'active' || prior === 'retired' ? prior : 'unknown'
    }
    if (current()) publishRecovery()
  }
  /** Explicit owner disposition of an EARLIER local retry, never a server cancellation or attempt mutation. */
  async function retireEarlier(key: string) {
    if (!eligible(scope) || writing) return
    const entry = recovery.get(key)
    if (!entry || !['retired', 'unknown'].includes(entry.state) || !ownedEarlier(entry.intent, scope)) return
    const version = epoch
    const selected = snapshot
    const generation = recoveryEpoch
    const prior = entry.state
    const current = () => owns(version, selected) && generation === recoveryEpoch && recovery.get(key) === entry
    writing = true
    setBusy(true)
    entry.state = 'removing'
    publishRecovery()
    setRecoveryFailed(false)
    try {
      await updateJournal(null, entry.intent, current)
      if (!current()) return
      recovery.delete(key)
      publishRecovery()
      setStorageFailed(false)
      setStorageUnavailable(false)
    } catch (error) {
      console.error('Earlier recording retry could not be removed locally', error)
      if (!current() || error instanceof StaleRecordingAction) return
      entry.state = prior
      publishRecovery()
      setRecoveryFailed(true)
      storageError(error)
    } finally {
      if (owns(version, selected)) {
        writing = false
        setBusy(false)
      }
    }
  }
  function canEdit() {
    const value = context()
    return (
      eligible(scope) &&
      scope.currentPlayerId === scope.hostId &&
      !pendingBody() &&
      !storageFailed() &&
      !loading() &&
      !busy() &&
      !running() &&
      !writing &&
      !sending &&
      !!value &&
      matchesContext(value, scope) &&
      (value.status === 'associated' || (value.status === 'awaiting-host' && value.currentAttemptId !== undefined))
    )
  }
  async function send(retained: Intent, followUp: RecordingApprovalFollowUp | undefined) {
    if (!eligible(scope) || scope.currentPlayerId !== scope.hostId || sending) return
    const bound = scope
    const version = epoch
    const key = snapshot
    const current = () => owns(version, key)
    sending = true
    setRunning(true)
    setBusy(true)
    setCallbackFailed(false)
    try {
      // A retry uses only persisted JSON, never fields from the current form or fresh context.
      await journalSection(current, () => {
        const saved = readJournal(storage()).find(value => value.scope === retained.scope)
        if (retained.scope !== scopeKey(bound) || !saved || !sameIntent(saved, retained))
          throw new Error('Recording retry is no longer saved for this match')
      })
      if (!current()) return
      const body = JSON.parse(retained.json) as RecordingApprovalBody
      const result = await api.post<{ attempt: { id: string; command_key: string; session_version: number } }>(
        `/api/games/${encodeURIComponent(bound.sessionId)}/attempts`,
        JSON.parse(retained.json),
      )
      if (
        !result.attempt?.id ||
        result.attempt.command_key !== body.commandKey ||
        result.attempt.session_version !== body.expectedVersion
      )
        throw new Error('Recording approval receipt does not match request')
      const accepted = { ...retained, acceptedAttemptId: result.attempt.id }
      await updateJournal(accepted, retained, current)
      retained = accepted
      if (!owns(version, key)) return
      setStorageFailed(false)
      setStorageUnavailable(false)
      syncIntent(retained)
      if (!(await load()) || !owns(version, key)) return
      const value = context()
      if (
        value?.status !== 'associated' ||
        value.attemptId !== retained.acceptedAttemptId ||
        value.revision !== body.expectedVersion ||
        !sameSlots(value.slots, intentSlots(retained))
      ) {
        const reviewed: Intent = { ...retained, status: 'review' }
        await updateJournal(reviewed, retained, current)
        if (!current()) return
        retained = reviewed
        syncIntent(retained)
        return
      }
      await updateJournal(null, retained, current)
      if (!current()) return
      syncIntent(null)
      setStatus('confirmed')
      try {
        await (followUp ?? options.onApproved)?.(value)
      } catch (error) {
        console.error('Recording confirmation follow-up failed', error)
        if (owns(version, key)) setCallbackFailed(true)
      }
    } catch (error) {
      console.error('Recording player confirmation failed', error)
      if (!current() || error instanceof StaleRecordingAction) return
      // Only a definite conflict lets the user review a new intent. Other failures retain exact delivery uncertainty.
      if (error instanceof ApiError && error.status === 409) {
        try {
          const reviewed: Intent = { ...retained, status: 'review' }
          await updateJournal(reviewed, retained, current)
          retained = reviewed
        } catch (journalError) {
          console.error('Recording confirmation journal update failed', journalError)
          if (current() && !(journalError instanceof StaleRecordingAction)) storageError(journalError)
        }
      } else if (!(error instanceof ApiError || error instanceof TypeError)) {
        storageError(error)
      }
      if (owns(version, key)) syncIntent(retained)
    } finally {
      sending = false
      setRunning(false)
      if (owns(version, key) && !writing) setBusy(false)
    }
  }
  async function submit(slots: { slot: number; playerId: string }[]) {
    if (!scope || !canEdit() || !completeRecordingSlots(scope.roster, slots)) return
    const value = context()!
    const predecessor =
      value.status === 'associated'
        ? value.attemptId
        : value.status === 'awaiting-host'
          ? value.currentAttemptId
          : undefined
    if (predecessor === undefined) return
    const bound = scope
    const chosen = structuredClone(slots).sort((a, b) => a.slot - b.slot)
    const after = value.status === 'unavailable' ? undefined : value.saveWindow?.after
    const version = epoch
    const key = snapshot
    const current = () => owns(version, key)
    writing = true
    setBusy(true)
    try {
      const followUp = await options.prepareApproval?.()
      const leaders =
        after === undefined
          ? null
          : await options.seatLeaders?.(
              after,
              chosen.map(slot => slot.slot),
            )
      if (!current()) return
      const body: RecordingApprovalBody = {
        expectedVersion: bound.version,
        commandKey: crypto.randomUUID(),
        ...(predecessor === null ? {} : { previousAttemptId: predecessor }),
        slots: chosen.map((slot, index) => ({ ...slot, ...(leaders?.[index] && { leader: leaders[index] }) })),
      }
      const retained: Intent = {
        scope: scopeKey(bound),
        json: JSON.stringify(body),
        players: structuredClone(bound.roster),
        status: 'retry',
      }
      await updateJournal(retained, undefined, current)
      if (!current()) return
      syncIntent(retained)
      await send(retained, followUp)
    } catch (error) {
      console.error('Recording confirmation could not be saved', error)
      if (current() && !(error instanceof StaleRecordingAction)) storageError(error)
    } finally {
      if (current()) {
        writing = false
        setBusy(false)
      }
    }
  }
  async function retry() {
    if (intent?.status !== 'retry' || writing || busy() || loading()) return
    const retained = intent,
      version = epoch,
      key = snapshot
    writing = true
    setBusy(true)
    try {
      const followUp = await options.prepareApproval?.()
      if (owns(version, key)) await send(retained, followUp)
    } catch (error) {
      console.error('Recording confirmation follow-up preparation failed', error)
      if (owns(version, key)) setCallbackFailed(true)
    } finally {
      if (owns(version, key)) {
        writing = false
        setBusy(false)
      }
    }
  }
  async function review() {
    if (
      !eligible(scope) ||
      scope.currentPlayerId !== scope.hostId ||
      !intent ||
      intent.status !== 'review' ||
      busy() ||
      running() ||
      writing
    )
      return
    const retained = intent
    const version = epoch
    const key = snapshot
    const current = () => owns(version, key) && intent === retained
    writing = true
    setBusy(true)
    try {
      if (!(await load()) || !current()) return
      const value = context()
      if (
        !value ||
        value.status === 'unavailable' ||
        (value.status === 'awaiting-host' && value.currentAttemptId === undefined)
      )
        return
      await updateJournal(null, retained, current)
      if (!current()) return
      syncIntent(null)
    } catch (error) {
      console.error('Recording confirmation review could not be saved', error)
      if (current() && !(error instanceof StaleRecordingAction)) storageError(error)
    } finally {
      if (owns(version, key)) {
        writing = false
        setBusy(false)
      }
    }
  }
  function dispose() {
    epoch++
    scope = null
    snapshot = ''
  }
  return {
    context,
    loading,
    loadFailed,
    storageFailed,
    storageUnavailable,
    callbackFailed,
    busy,
    status,
    pendingBody,
    pendingPlayers,
    recoveryOpen,
    earlierConfirmations,
    foreignConfirmations,
    recoveryFailed,
    openRecovery,
    checkEarlier,
    retireEarlier,
    bind,
    load,
    canEdit,
    submit,
    retry,
    review,
    dispose,
  }
}
