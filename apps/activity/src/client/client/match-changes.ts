import type { MatchStateSnapshot } from '../stores/connection-store'
import type { PublicRatingSnapshot } from '@civup/rating'
import { createSignal } from 'solid-js'
import { ApiError } from '@civup/utils'

export interface MatchChangeControls {
  revision: number
  version: number
  roster: string[]
  resultToken: string
  phase: 'open' | 'draft' | 'swap' | 'active' | 'reported' | 'cancelled'
  hostId: string
  pending: null | { revision: number; action: string; acceptedAt: number }
  appModerator: boolean
  canCorrect: boolean
  canScrap: boolean
  canSubstitute: boolean
}
export type MatchChangeAction =
  | { action: 'result'; placements: string }
  | { action: 'leaders'; leaderAssignments: Record<string, string> }
  | { action: 'substitute'; playerId: string; incomingPlayerId: string }
  | { action: 'scrap' }
export type MatchChangeBody = MatchChangeAction & {
  requestId: string
  expectedRevision: number
  expectedVersion: number
  expectedRoster: string[]
  expectedResult: string
  reason: string
}
export interface MatchChangeSnapshot extends MatchStateSnapshot {
  match: MatchStateSnapshot['match'] & { draftData?: string | null }
  participants: (MatchStateSnapshot['participants'][number] & PublicRatingSnapshot)[]
  resultRevision?: number
  rpRevisions?: { playerId: string; mode: string; revision: number }[]
}
interface MatchHistoryEntry {
  matchId: string
  revision: number
  reason: string
  acceptedAt: number
  appliedAt: number | null
}
/** Audit producers retain an initial report summary, not a prior result snapshot. */
export type MatchChangeHistory = MatchHistoryEntry &
  (
    | {
        action: 'report'
        authority: 'participant'
        actorId: string | null
        before: { status: 'active' }
        after: MatchChangeSnapshot
      }
    | {
        action: 'result' | 'leaders' | 'substitute'
        authority: 'host' | 'moderator'
        actorId: string
        before: MatchChangeSnapshot
        after: MatchChangeSnapshot
      }
    | {
        action: 'scrap'
        authority: 'host' | 'moderator' | 'host-or-moderator' | 'maintenance'
        actorId: string | null
        before: MatchChangeSnapshot
        after: MatchChangeSnapshot
      }
  )
export interface ChangeApi {
  get: <T>(path: string) => Promise<T>
  post: <T>(path: string, body: unknown) => Promise<T>
}
export type ChangeStatus = 'editing' | 'submitting' | 'retry' | 'review' | 'applied' | 'rejected'
interface Attempt {
  json: string
  saved: boolean
  uncertain: boolean
  status: ChangeStatus
  running: Promise<void> | null
}
const attempts = new Map<string, Attempt>()
const observers = new Map<string, Set<() => void>>()
function notify(key: string) {
  observers.get(key)?.forEach(observer => observer())
}
export function clearMatchChangeAttempts() {
  attempts.clear()
  observers.forEach(listeners => listeners.forEach(listener => listener()))
}
const savedPendingMessage = 'The change is saved, but the match update still needs to finish. Check it again shortly.'
function denied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status)
}

/** Exact JSON is retained across mounted panels, never a second command after an ambiguous response. */
export function createMatchChangesController(api: ChangeApi) {
  const [controls, setControls] = createSignal<MatchChangeControls | null>(null)
  const [snapshot, setSnapshot] = createSignal<MatchChangeSnapshot | null>(null)
  const [history, setHistory] = createSignal<MatchChangeHistory[]>([])
  const [loading, setLoading] = createSignal(false)
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [historyFailed, setHistoryFailed] = createSignal(false)
  const [status, setStatus] = createSignal<ChangeStatus>('editing')
  const [attempt, setAttempt] = createSignal<MatchChangeBody | null>(null)
  const [savedPending, setSavedPending] = createSignal(false)
  let context: { matchId: string; actorId: string; key: string } | null = null
  let epoch = 0
  let loadId = 0
  let liveControls: MatchChangeControls | null = null
  let unsubscribe = () => {}

  function syncAttempt() {
    const retained = context ? attempts.get(context.key) : undefined
    setStatus(retained?.status ?? 'editing')
    setAttempt(retained && !['applied', 'rejected'].includes(retained.status) ? JSON.parse(retained.json) : null)
    setSavedPending(retained?.saved ?? false)
    if (retained && ['applied', 'review', 'rejected'].includes(retained.status)) void load()
  }

  async function load() {
    if (!context) return false
    const version = epoch
    const request = ++loadId
    const matchId = encodeURIComponent(context.matchId)
    const path = `/api/match/${matchId}`
    setLoading(true)
    setLoadFailed(false)
    // A removed player may still read notified history even when controls are forbidden.
    const [value, state, changes] = await Promise.allSettled([
      api.get<MatchChangeControls>(`${path}/changes`),
      api.get<MatchChangeSnapshot>(`/api/match/state/${matchId}`),
      api.get<{ changes: MatchChangeHistory[] }>(`${path}/changes/history`),
    ])
    if (version !== epoch || request !== loadId) return false
    liveControls = value.status === 'fulfilled' ? value.value : null
    setControls(liveControls)
    setSnapshot(liveControls && state.status === 'fulfilled' ? state.value : null)
    setHistory(changes.status === 'fulfilled' ? changes.value.changes : [])
    setLoadFailed(
      (value.status === 'rejected' && !denied(value.reason)) || (!!liveControls && state.status === 'rejected'),
    )
    setHistoryFailed(changes.status === 'rejected' && !denied(changes.reason))
    setLoading(false)
    return !!liveControls && state.status === 'fulfilled'
  }
  async function bind(matchId: string, actorId: string | null) {
    if (context?.matchId === matchId && context.actorId === actorId) return
    unsubscribe()
    if (context && context.actorId !== actorId) {
      const actor = context.actorId
      for (const key of attempts.keys()) if (JSON.parse(key)[0] === actor) attempts.delete(key)
    }
    epoch++
    liveControls = null
    context = actorId && matchId ? { matchId, actorId, key: JSON.stringify([actorId, matchId]) } : null
    setControls(null)
    setSnapshot(null)
    setHistory([])
    setAttempt(null)
    setSavedPending(false)
    setStatus('editing')
    setLoadFailed(false)
    setHistoryFailed(false)
    setLoading(false)
    if (!actorId) return
    if (!context) return
    const key = context.key
    const listeners = observers.get(key) ?? new Set<() => void>()
    listeners.add(syncAttempt)
    observers.set(key, listeners)
    unsubscribe = () => {
      listeners.delete(syncAttempt)
      if (!listeners.size) observers.delete(key)
    }
    // Initial binding already loads below; do not schedule a duplicate terminal refresh.
    const retained = attempts.get(key)
    setStatus(retained?.status ?? 'editing')
    setAttempt(retained && !['applied', 'rejected'].includes(retained.status) ? JSON.parse(retained.json) : null)
    setSavedPending(retained?.saved ?? false)
    await load()
  }
  function can(action: MatchChangeAction['action']) {
    const value = liveControls
    return (
      value &&
      !value.pending &&
      (action === 'scrap' ? value.canScrap : action === 'substitute' ? value.canSubstitute : value.canCorrect)
    )
  }
  async function send(retained: Attempt) {
    if (!context || retained.running) return
    const scope = context
    retained.status = 'submitting'
    notify(scope.key)
    const work = async () => {
      try {
        const response = await api.post<{ ok: boolean; appliedAt?: number | null; acceptedAt?: number }>(
          `/api/match/${encodeURIComponent(scope.matchId)}/changes`,
          JSON.parse(retained.json),
        )
        if (response.ok && typeof response.appliedAt === 'number' && response.appliedAt > 0) {
          retained.status = 'applied'
        } else {
          retained.saved ||= response.ok && typeof response.acceptedAt === 'number'
          retained.uncertain = true
          retained.status = 'retry'
        }
      } catch (error) {
        console.error('Match change submission failed', error)
        if (error instanceof ApiError && error.status === 409) {
          retained.status = 'review'
        } else if (error instanceof ApiError && [400, 401, 403, 404, 413, 422].includes(error.status)) {
          // Authentication/validation on this retry cannot settle an earlier lost response.
          retained.status = retained.uncertain ? 'retry' : 'rejected'
        } else {
          retained.uncertain = true
          retained.saved ||= error instanceof ApiError && error.status === 503 && error.message === savedPendingMessage
          retained.status = 'retry'
        }
      }
    }
    retained.running = work().finally(() => {
      retained.running = null
      if (attempts.get(scope.key) === retained) notify(scope.key)
    })
    await retained.running
  }
  async function submit(action: MatchChangeAction, reason: string) {
    if (!context || loading() || !liveControls || !can(action.action)) return
    const prior = attempts.get(context.key)
    if (prior && !['applied', 'rejected'].includes(prior.status)) return
    const explanation = reason.trim()
    if (!explanation || explanation.length > 1000) return
    const value = liveControls
    const body: MatchChangeBody = {
      ...structuredClone(action),
      reason: explanation,
      requestId: crypto.randomUUID(),
      expectedRevision: value.revision,
      expectedVersion: value.version,
      expectedRoster: [...value.roster],
      expectedResult: value.resultToken,
    }
    const retained: Attempt = {
      json: JSON.stringify(body),
      saved: false,
      uncertain: false,
      status: 'submitting',
      running: null,
    }
    attempts.set(context.key, retained)
    await send(retained)
  }
  async function retry() {
    const retained = context ? attempts.get(context.key) : null
    if (retained?.status === 'retry') await send(retained)
  }
  async function review() {
    const scope = context
    const retained = scope ? attempts.get(scope.key) : undefined
    if (!retained || retained.status !== 'review') return
    const version = epoch
    if (
      (await load()) &&
      version === epoch &&
      scope &&
      liveControls &&
      !liveControls.pending &&
      attempts.get(scope.key) === retained
    ) {
      attempts.delete(scope.key)
      notify(scope.key)
    }
  }
  function dispose() {
    unsubscribe()
    epoch++
    context = null
  }
  return {
    controls,
    snapshot,
    history,
    loading,
    loadFailed,
    historyFailed,
    status,
    attempt,
    savedPending,
    bind,
    load,
    submit,
    retry,
    review,
    dispose,
  }
}
