import type { SessionRecord } from './session-record.ts'
import type { DraftSeat } from '@civup/game'
import type {
  VoiceIdentity,
  VoicePlacement,
  VoiceRoomKey,
  VoiceSessionDescriptor,
  VoiceSessionView,
  VoiceVenue,
} from '@civup/session'
import { isTeamMode, slotToTeamIndex } from '@civup/game'
import {
  addVoiceLobbyMember,
  createVoiceLobby,
  deleteVoiceLobby,
  LobbyRequestError,
  removeVoiceLobbyMember,
} from '../services/discord/lobbies.ts'
import { exactKeys, object, requestId, VoiceError } from '../services/discord/voice-http.ts'
import { canModerateMatchCommunication } from './communication-access.ts'

export const MATCH_VOICE_KEY = 'match-voice:v1'
interface Admission extends VoiceIdentity {
  attemptId: string
  expectedGeneration: string
  displayName: string
  avatarUrl: string | null
  grants: string[]
  ready: boolean
  uncertain: string[]
  pendingAt?: number
}
interface Cleanup {
  id?: string
  lobbyId: string
  discordId: string | null
  attempts: number
  nextRetryAt: number
  /** Legacy uncertain-member debt is upgraded to lobby retirement, never timed confirmation. */
  confirmAt?: number
}
interface Room {
  key: VoiceRoomKey
  id?: string
  creating?: boolean
  uncertain?: boolean
}
export interface MatchVoiceState {
  generation?: string
  operation?: VoiceOperation
  chatObserved?: string
  revision: number
  venue: VoiceVenue
  rooms: Room[]
  roomMode?: SessionRecord['mode']
  admissions: Record<string, Admission>
  denied: Record<string, { actor: string; reason: string; at: number }>
  cleanup: Cleanup[]
  placement: VoicePlacement | null
  observed: string
  receipts: { id: string; actor: string; fingerprint: string }[]
  attempts: Record<string, { generation: string; current: string | null; cancelled: string[] }>
  retryAt?: number
  retryCode?: 409 | 429
}

interface VoiceOperationBase {
  id: string
  deadline: number
  roomGeneration: string
}
interface AdmissionOperation extends VoiceOperationBase {
  playerId: string
  attemptId: string
  expectedGeneration: string
}
export type VoiceOperation =
  | (AdmissionOperation & { kind: 'create'; sessionId: string; key: VoiceRoomKey })
  | (AdmissionOperation & { kind: 'grant'; lobbyId: string; discordId: string })
  | (VoiceOperationBase & { kind: 'delete'; debtId: string; lobbyId: string; discordId: string | null })
export type VoiceOperationResult =
  | { ok: true; lobbyId?: string }
  | { ok: false; httpStatus: number; retryAt: number; uncertain: boolean }

/** Only immutable operation values cross the command queue boundary. This function owns no DO state. */
export async function performVoiceOperation(token: string, operation: VoiceOperation): Promise<VoiceOperationResult> {
  try {
    switch (operation.kind) {
      case 'create':
        return { ok: true, lobbyId: (await createVoiceLobby(token, operation.sessionId, operation.key)).id }
      case 'grant':
        await addVoiceLobbyMember(token, operation.lobbyId, operation.discordId)
        break
      case 'delete':
        if (operation.discordId === null) await deleteVoiceLobby(token, operation.lobbyId)
        else await removeVoiceLobbyMember(token, operation.lobbyId, operation.discordId)
    }
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      httpStatus: error instanceof LobbyRequestError ? error.httpStatus : 0,
      retryAt: error instanceof LobbyRequestError ? error.retryAt : Date.now() + 30_000,
      uncertain: !(error instanceof LobbyRequestError) || error.uncertain,
    }
  }
}

export interface VoiceActor {
  playerId: string
  accountId?: string
  discordId?: string
  displayName?: string | null
  avatarUrl?: string | null
}
const terminal = (record: SessionRecord) => record.phase === 'reported' || record.phase === 'cancelled'
export function voiceRoomKeys(record: SessionRecord): VoiceRoomKey[] {
  return isTeamMode(record.mode) ? ['all', 'team:0', 'team:1'] : ['all']
}
function observationKey(record: SessionRecord) {
  const epoch =
    record.phase === 'open' ? '' : 'frozenAt' in record && record.frozenAt ? `${record.id}:${record.frozenAt}` : ''
  return JSON.stringify([
    record.phase,
    record.mode,
    record.hostId,
    record.roster.participants.map(p => p.playerId),
    record.roster.slots,
    epoch,
  ])
}
export function canModerateVoice(record: SessionRecord, actor: string, target: string, moderator: boolean) {
  return canModerateMatchCommunication(
    { hostId: record.hostId, participants: record.roster.participants.map(p => p.playerId) },
    actor,
    target,
    moderator,
  )
}
function fresh(): MatchVoiceState {
  return {
    generation: crypto.randomUUID(),
    revision: 0,
    venue: { kind: 'disabled' },
    rooms: [],
    admissions: {},
    denied: {},
    cleanup: [],
    placement: null,
    observed: '',
    receipts: [],
    attempts: {},
  }
}
function queueCleanup(state: MatchVoiceState, lobbyId: string, discordId: string | null) {
  const existing = state.cleanup.find(
    item => item.lobbyId === lobbyId && (item.discordId === null || item.discordId === discordId),
  )
  if (existing) return
  if (discordId === null) state.cleanup = state.cleanup.filter(item => item.lobbyId !== lobbyId)
  state.cleanup.push({
    id: crypto.randomUUID(),
    lobbyId,
    discordId,
    attempts: 0,
    nextRetryAt: Date.now(),
  })
}
function cancelAttempt(state: MatchVoiceState, playerId: string) {
  const ledger = state.attempts[playerId]
  if (!ledger) return
  if (ledger.current) ledger.cancelled = [...new Set([...ledger.cancelled, ledger.current])].slice(-4)
  ledger.current = null
  ledger.generation = crypto.randomUUID()
}
function compensate(state: MatchVoiceState, member: Admission) {
  if (member.uncertain.length || (state.operation?.kind === 'grant' && state.operation.playerId === member.playerId)) {
    // A late PUT cannot recreate membership in a deleted lobby. A timed member DELETE cannot prove that.
    invalidateRooms(state)
    return
  }
  for (const lobbyId of member.grants) queueCleanup(state, lobbyId, member.discordId)
}
function invalidateRooms(state: MatchVoiceState) {
  for (const room of state.rooms) if (room.id) queueCleanup(state, room.id, null)
  state.rooms = []
  state.admissions = {}
  state.generation = crypto.randomUUID()
  if (state.operation?.kind !== 'delete') delete state.operation
  for (const id of Object.keys(state.attempts)) cancelAttempt(state, id)
}

function compensateGrant(state: MatchVoiceState, operation: Extract<VoiceOperation, { kind: 'grant' }>) {
  // Retirement atomically journals every known lobby before rotating generation. Its debt may
  // already be settled; unlike a late CREATE, an old grant cannot reveal an unaccounted-for lobby.
  if (state.generation !== operation.roomGeneration) return
  if (state.rooms.some(room => room.id === operation.lobbyId)) invalidateRooms(state)
  else queueCleanup(state, operation.lobbyId, null)
}

function confirmed(state: MatchVoiceState, member: Admission, record: SessionRecord) {
  const keys = voiceRoomKeys(record)
  return (
    member.ready &&
    member.uncertain.length === 0 &&
    member.grants.length === keys.length &&
    state.rooms.length === keys.length &&
    keys.every(key => {
      const room = state.rooms.find(candidate => candidate.key === key)
      return (
        room?.id &&
        member.grants.includes(room.id) &&
        !state.cleanup.some(
          item => item.lobbyId === room.id && (item.discordId === null || item.discordId === member.discordId),
        )
      )
    })
  )
}
function pendingSetup() {
  return new VoiceError('The voice rooms are still being updated. Try joining again shortly.', 409, 'voice_pending')
}
function uncertainSetup(record: SessionRecord, actor: string) {
  return new VoiceError(
    actor === record.hostId
      ? 'The voice rooms could not be set up. Choose another voice arrangement for this match.'
      : 'The voice rooms could not be set up. Ask the host to choose another voice arrangement.',
    409,
    'voice_pending',
  )
}
function operationError(result: VoiceOperationResult) {
  return new LobbyRequestError(result.ok ? 0 : result.httpStatus, result.ok ? Date.now() + 30_000 : result.retryAt)
}
async function chatSignature(removed: ReadonlySet<string>) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([...removed].sort())))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** State methods run only in the canonical queue. Provider work is reserved here and executed outside it. */
export class MatchVoice {
  private cached: MatchVoiceState | undefined
  constructor(
    private storage: Pick<DurableObjectStorage, 'get' | 'put'>,
    private token: () => string,
    private removedPlayers: () => Promise<ReadonlySet<string>> = async () => new Set(),
  ) {}
  async load(): Promise<MatchVoiceState> {
    const state = (this.cached ??= structuredClone(
      (await this.storage.get<MatchVoiceState>(MATCH_VOICE_KEY)) ?? fresh(),
    ))
    state.generation ??= crypto.randomUUID()
    return state
  }
  private async save(state: MatchVoiceState) {
    while (state.receipts.length && new TextEncoder().encode(JSON.stringify(state)).length > 100_000)
      state.receipts.shift()
    if (new TextEncoder().encode(JSON.stringify(state)).length > 100_000) {
      this.cached = undefined
      throw new VoiceError('This match voice is full.', 409, 'voice_pending')
    }
    try {
      await this.storage.put(MATCH_VOICE_KEY, structuredClone(state))
    } catch (error) {
      this.cached = undefined
      throw error
    }
    this.cached = state
  }
  private ledger(state: MatchVoiceState, playerId: string) {
    if (!state.attempts[playerId]) {
      if (Object.keys(state.attempts).length >= 64)
        throw new VoiceError('This match voice is full.', 409, 'voice_pending')
      state.attempts[playerId] = { generation: crypto.randomUUID(), current: null, cancelled: [] }
    }
    return state.attempts[playerId]!
  }
  async view(record: SessionRecord, actor: string, moderator = false): Promise<VoiceSessionView> {
    const state = await this.load()
    const removed = Boolean(state.denied[actor]) || (await this.removedPlayers()).has(actor)
    return {
      sessionId: record.id,
      revision: state.revision,
      phase: record.phase,
      venue: state.venue,
      roomKeys: voiceRoomKeys(record),
      canManage: moderator || record.hostId === actor,
      canJoin: !terminal(record) && state.venue.kind !== 'disabled' && !removed,
      removed,
      cleanupPending: state.cleanup.length > 0,
      placement: state.placement,
    }
  }
  async descriptor(record: SessionRecord, actor: VoiceActor, moderator = false): Promise<VoiceSessionDescriptor> {
    if (!actor.accountId || !actor.discordId)
      throw new VoiceError('Sign in with Discord to continue.', 401, 'sign_in_required')
    const view = await this.view(record, actor.playerId, moderator)
    const state = await this.load(),
      admission = state.admissions[actor.playerId]
    const existed = Boolean(state.attempts[actor.playerId])
    const ledger = this.ledger(state, actor.playerId)
    if (!existed) await this.save(state)
    const admitted = Boolean(
      admission &&
      confirmed(state, admission, record) &&
      admission.discordId === actor.discordId &&
      admission.accountId === actor.accountId &&
      view.canJoin &&
      state.venue.kind === 'native',
    )
    const removed = await this.removedPlayers()
    return {
      ...view,
      identity: { accountId: actor.accountId, playerId: actor.playerId, discordId: actor.discordId },
      admissionGeneration: ledger.generation,
      admissionAttemptId: ledger.current,
      admission: view.removed ? 'denied' : admitted ? 'admitted' : admission ? 'pending' : 'none',
      rooms: admitted ? state.rooms.flatMap(room => (room.id ? [{ key: room.key, lobbyId: room.id }] : [])) : [],
      members: admitted
        ? Object.values(state.admissions)
            .filter(
              member =>
                confirmed(state, member, record) && !state.denied[member.playerId] && !removed.has(member.playerId),
            )
            .map(member => {
              const index = record.roster.slots.indexOf(member.playerId)
              return {
                playerId: member.playerId,
                discordId: member.discordId,
                displayName: member.displayName,
                avatarUrl: member.avatarUrl,
                role: record.roster.participants.some(p => p.playerId === member.playerId) ? 'player' : 'spectator',
                assignedTeam: index < 0 ? null : slotToTeamIndex(record.mode, index, record.roster.slots.length),
              }
            })
        : [],
    }
  }
  async observe(record: SessionRecord, seats?: readonly DraftSeat[]): Promise<boolean> {
    const state = await this.load()
    // A default-disabled match needs no extra durable writes on ordinary draft picks.
    if (state.revision === 0) return false
    const epoch =
      record.phase === 'open' ? '' : 'frozenAt' in record && record.frozenAt ? `${record.id}:${record.frozenAt}` : ''
    const marker = observationKey(record)
    if (state.observed === marker) return false
    state.observed = marker
    if (terminal(record)) invalidateRooms(state)
    else {
      const keys = voiceRoomKeys(record)
      if ((state.roomMode && state.roomMode !== record.mode) || state.rooms.some(room => !keys.includes(room.key)))
        invalidateRooms(state)
      if (
        state.venue.kind === 'external' &&
        (state.venue.rooms.length !== keys.length || state.venue.rooms.some(room => !keys.includes(room.key)))
      ) {
        state.venue = { kind: 'disabled' }
        invalidateRooms(state)
      }
    }
    state.roomMode = record.mode
    if (record.phase === 'open') state.placement = null
    else if (!terminal(record) && epoch && state.placement?.epoch !== epoch) {
      const assignments: Record<string, VoiceRoomKey> = {}
      for (const seat of seats ?? [])
        if (seat.team === 0 || seat.team === 1) assignments[seat.playerId] = `team:${seat.team}`
      if (!seats)
        record.roster.slots.forEach((id, index) => {
          const team = slotToTeamIndex(record.mode, index, record.roster.slots.length)
          if (id && (team === 0 || team === 1) && isTeamMode(record.mode)) assignments[id] = `team:${team}`
        })
      state.placement = { epoch, roomsByPlayerId: isTeamMode(record.mode) ? assignments : {} }
    }
    state.revision++
    await this.save(state)
    return true
  }
  async venue(record: SessionRecord, actor: string, moderator: boolean, body: Record<string, unknown>) {
    if (actor !== record.hostId && !moderator)
      throw new VoiceError('Only the host or an app moderator can change match voice.', 403, 'voice_forbidden')
    if (terminal(record)) throw new VoiceError('This match has ended. Its voice rooms are closed.', 409, 'voice_closed')
    exactKeys(body, ['requestId', 'expectedRevision', 'venue'])
    const id = requestId(body.requestId),
      state = await this.load(),
      fingerprint = JSON.stringify(body.venue)
    const prior = state.receipts.find(receipt => receipt.id === id && receipt.actor === actor)
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new VoiceError('These voice settings changed. Check them again.', 409, 'voice_changed')
      return
    }
    if (body.expectedRevision !== state.revision)
      throw new VoiceError('These voice settings changed. Check them again.', 409, 'voice_changed')
    const venue = parseVenue(body.venue, voiceRoomKeys(record))
    if (JSON.stringify(state.venue) !== JSON.stringify(venue)) invalidateRooms(state)
    state.venue = venue
    state.revision++
    state.receipts.push({ id, actor, fingerprint })
    state.receipts = state.receipts.slice(-64)
    await this.save(state)
    await this.observe(record)
  }
  async reserveAdmission(
    record: SessionRecord,
    actor: VoiceActor,
    body: Record<string, unknown>,
  ): Promise<VoiceOperation | null> {
    exactKeys(body, ['requestId', 'attemptId', 'expectedGeneration'])
    requestId(body.requestId)
    const attemptId = requestId(body.attemptId),
      expectedGeneration = requestId(body.expectedGeneration)
    if (terminal(record)) throw new VoiceError('This match has ended. Its voice rooms are closed.', 409, 'voice_closed')
    const state = await this.load()
    if ((await this.removedPlayers()).has(actor.playerId) || state.denied[actor.playerId])
      throw new VoiceError('You were removed from this match voice.', 403, 'voice_removed')
    if (state.venue.kind !== 'native' || !this.token())
      throw new VoiceError('This match is not using in-app voice.', 409, 'voice_unavailable')
    if (!actor.accountId || !actor.discordId || !/^\d{1,20}$/.test(actor.discordId))
      throw new VoiceError('Sign in with Discord to join voice.', 401, 'sign_in_required')
    const ledger = this.ledger(state, actor.playerId)
    let member = state.admissions[actor.playerId]
    if (
      ledger.cancelled.includes(attemptId) ||
      (ledger.generation !== expectedGeneration &&
        !(ledger.current === attemptId && member?.expectedGeneration === expectedGeneration))
    )
      throw new VoiceError(
        'This voice join changed or was cancelled. Join voice again when you are ready.',
        409,
        'voice_changed',
      )
    if (
      member &&
      confirmed(state, member, record) &&
      member.accountId === actor.accountId &&
      member.discordId === actor.discordId
    ) {
      if (member.attemptId !== attemptId) {
        cancelAttempt(state, actor.playerId)
        ledger.current = attemptId
        member.attemptId = attemptId
        member.expectedGeneration = expectedGeneration
        state.revision++
        await this.save(state)
      }
      return null
    }
    if (state.rooms.some(room => room.uncertain)) throw uncertainSetup(record, actor.playerId)
    if (state.operation) throw pendingSetup()
    if ((state.retryAt ?? 0) > Date.now())
      throw new VoiceError(
        'Voice setup is busy. Try joining again later.',
        state.retryCode ?? 409,
        state.retryCode === 429 ? 'voice_rate_limited' : 'voice_pending',
      )
    if (state.cleanup.length)
      throw new VoiceError('The voice rooms are still being updated. Try joining again shortly.', 409, 'voice_pending')
    if (Object.keys(state.admissions).length >= 25 && !member)
      throw new VoiceError('This match voice is full.', 409, 'voice_pending')
    if (
      !member ||
      member.attemptId !== attemptId ||
      member.accountId !== actor.accountId ||
      member.discordId !== actor.discordId
    ) {
      if (member) compensate(state, member)
      cancelAttempt(state, actor.playerId)
      ledger.current = attemptId
      member = {
        attemptId,
        expectedGeneration,
        accountId: actor.accountId,
        playerId: actor.playerId,
        discordId: actor.discordId,
        displayName: actor.displayName?.slice(0, 80) || 'Player',
        avatarUrl: actor.avatarUrl?.slice(0, 500) ?? null,
        grants: [],
        ready: false,
        uncertain: [],
      }
      state.admissions[actor.playerId] = member
    }
    member.ready = false
    if (state.cleanup.length) {
      state.revision++
      await this.save(state)
      throw pendingSetup()
    }
    const base: AdmissionOperation = {
      id: crypto.randomUUID(),
      deadline: Date.now() + 15_000,
      roomGeneration: state.generation!,
      playerId: actor.playerId,
      attemptId,
      expectedGeneration: member.expectedGeneration,
    }
    for (const key of voiceRoomKeys(record)) {
      let room = state.rooms.find(candidate => candidate.key === key)
      if (!room) {
        room = { key }
        state.rooms.push(room)
      }
      if (room.creating || room.uncertain) throw uncertainSetup(record, actor.playerId)
      if (!room.id) {
        room.creating = true
        state.operation = { ...base, kind: 'create', sessionId: record.id, key }
      } else if (!member.grants.includes(room.id) || member.uncertain.includes(room.id)) {
        if (!member.grants.includes(room.id)) member.grants.push(room.id)
        if (!member.uncertain.includes(room.id)) member.uncertain.push(room.id)
        member.pendingAt = base.deadline
        state.operation = { ...base, kind: 'grant', lobbyId: room.id, discordId: actor.discordId }
      } else continue
      state.revision++
      await this.save(state)
      return structuredClone(state.operation)
    }
    member.ready = true
    if (!confirmed(state, member, record)) {
      invalidateRooms(state)
      state.revision++
      await this.save(state)
      throw pendingSetup()
    }
    delete member.pendingAt
    state.revision++
    try {
      await this.save(state)
    } catch (error) {
      const persisted = await this.load()
      invalidateRooms(persisted)
      persisted.revision++
      await this.save(persisted)
      throw error
    }
    return null
  }

  /** Re-entered only under the queue, with a fresh record and the original immutable operation. */
  async complete(record: SessionRecord | null, operation: VoiceOperation, result: VoiceOperationResult) {
    const state = await this.load()
    const current = state.operation?.id === operation.id
    let failure: VoiceError | undefined
    if (operation.kind === 'delete') {
      if (!current) return false
      delete state.operation
      const item = state.cleanup.find(candidate => candidate.id === operation.debtId)
      if (item) {
        if (result.ok) state.cleanup = state.cleanup.filter(candidate => candidate.id !== operation.debtId)
        else {
          item.attempts++
          item.nextRetryAt = Math.max(
            Date.now() + Math.min(30_000 * 2 ** Math.min(item.attempts, 8), 3_600_000),
            result.retryAt,
          )
          if (result.httpStatus === 429) {
            state.retryAt = result.retryAt
            state.retryCode = 429
          }
        }
      }
    } else if (operation.kind === 'create') {
      const room = state.rooms.find(candidate => candidate.key === operation.key)
      if (
        !current ||
        state.generation !== operation.roomGeneration ||
        !room ||
        !record ||
        terminal(record) ||
        state.venue.kind !== 'native'
      ) {
        if (current) delete state.operation
        if (result.ok && result.lobbyId) queueCleanup(state, result.lobbyId, null)
      } else {
        delete state.operation
        room.creating = false
        if (result.ok && result.lobbyId) room.id = result.lobbyId
        else {
          room.uncertain = result.ok || result.uncertain
          const member = state.admissions[operation.playerId]
          if (member?.attemptId === operation.attemptId) {
            compensate(state, member)
            if (room.uncertain) {
              delete state.admissions[operation.playerId]
              cancelAttempt(state, operation.playerId)
            } else {
              member.ready = false
              member.grants = []
              member.uncertain = []
              delete member.pendingAt
            }
          }
          if (!result.ok) {
            state.retryAt = result.retryAt
            state.retryCode = result.httpStatus === 429 ? 429 : 409
          }
          failure = room.uncertain ? uncertainSetup(record, operation.playerId) : operationError(result)
        }
      }
    } else {
      const member = state.admissions[operation.playerId],
        ledger = state.attempts[operation.playerId]
      const allowed =
        current &&
        state.generation === operation.roomGeneration &&
        member?.attemptId === operation.attemptId &&
        member.discordId === operation.discordId &&
        member.expectedGeneration === operation.expectedGeneration &&
        ledger?.current === operation.attemptId &&
        !ledger.cancelled.includes(operation.attemptId) &&
        record &&
        !terminal(record) &&
        state.venue.kind === 'native' &&
        !state.denied[operation.playerId] &&
        !(await this.removedPlayers()).has(operation.playerId)
      if (!allowed || !result.ok) {
        if (current) delete state.operation
        compensateGrant(state, operation)
        if (current && !result.ok) {
          state.retryAt = result.retryAt
          state.retryCode = result.httpStatus === 429 ? 429 : 409
          failure = operationError(result)
        }
      } else {
        delete state.operation
        member.uncertain = member.uncertain.filter(id => id !== operation.lobbyId)
        member.ready = true
        member.ready = confirmed(state, member, record)
        if (member.ready) delete member.pendingAt
        else member.pendingAt = Date.now() + 15_000
        state.retryAt = 0
      }
    }
    state.revision++
    try {
      await this.save(state)
    } catch (error) {
      // Reload the durable journal; never persist a locally mutated ready flag after a failed write.
      const persisted = await this.load()
      if (operation.kind === 'grant') {
        compensateGrant(persisted, operation)
      } else if (operation.kind === 'create') {
        if (persisted.operation?.id === operation.id) {
          delete persisted.operation
          const room = persisted.rooms.find(candidate => candidate.key === operation.key)
          if (room) {
            room.creating = false
            room.uncertain = true
          }
          const member = persisted.admissions[operation.playerId]
          if (member) {
            compensate(persisted, member)
            delete persisted.admissions[operation.playerId]
            cancelAttempt(persisted, operation.playerId)
          }
        }
        if (result.ok && result.lobbyId) queueCleanup(persisted, result.lobbyId, null)
      } else if (persisted.operation?.id === operation.id) delete persisted.operation
      persisted.revision++
      await this.save(persisted)
      throw error
    }
    if (failure) throw failure
    return true
  }
  async leave(record: SessionRecord, actor: string, body: Record<string, unknown>) {
    exactKeys(body, ['attemptId', 'expectedGeneration'])
    const attemptId = requestId(body.attemptId),
      expectedGeneration = requestId(body.expectedGeneration)
    const state = await this.load(),
      member = state.admissions[actor]
    const ledger = this.ledger(state, actor)
    if (ledger.current === attemptId) {
      if (member && member.attemptId === attemptId) {
        compensate(state, member)
        delete state.admissions[actor]
      }
      cancelAttempt(state, actor)
    } else if (ledger.generation === expectedGeneration) ledger.generation = crypto.randomUUID()
    ledger.cancelled = [...new Set([...ledger.cancelled, attemptId])].slice(-4)
    state.revision++
    await this.save(state)
  }
  async remove(record: SessionRecord, actor: string, target: string, reason: string, moderator: boolean) {
    if (actor === target) throw new VoiceError('Use Leave voice to disconnect yourself.', 403, 'voice_forbidden')
    if (!canModerateVoice(record, actor, target, moderator))
      throw new VoiceError('You can only remove spectators from this match voice.', 403, 'voice_forbidden')
    const state = await this.load()
    if (
      !state.admissions[target] &&
      !state.denied[target] &&
      target !== record.hostId &&
      !record.roster.participants.some(member => member.playerId === target)
    )
      throw new VoiceError('This player is not in match voice.', 404, 'voice_forbidden')
    await this.deny(target, actor, reason)
  }
  async deny(target: string, actor: string, reason: string) {
    const state = await this.load()
    if (!state.denied[target] && Object.keys(state.denied).length >= 128)
      throw new VoiceError('Too many players have been removed from this match voice.', 409, 'voice_pending')
    state.denied[target] = { actor, reason, at: Date.now() }
    const member = state.admissions[target]
    if (member) compensate(state, member)
    delete state.admissions[target]
    cancelAttempt(state, target)
    state.revision++
    await this.save(state)
  }
  /** The committed chat restriction is authoritative; revocation never needs another denial slot. */
  async reconcileChat() {
    const state = await this.load(),
      removed = await this.removedPlayers()
    if (!state.chatObserved && Object.keys(state.attempts).length === 0 && Object.keys(state.admissions).length === 0)
      return false
    const signature = await chatSignature(removed)
    if (state.chatObserved === signature) return false
    for (const id of removed) {
      const member = state.admissions[id]
      if (member) compensate(state, member)
      delete state.admissions[id]
      cancelAttempt(state, id)
    }
    state.chatObserved = signature
    state.revision++
    await this.save(state)
    return true
  }

  async recover(now = Date.now()) {
    const state = await this.load()
    let changed = false
    const operation = state.operation
    if (operation && operation.deadline <= now) {
      if (operation.kind === 'grant') invalidateRooms(state)
      else {
        delete state.operation
        if (operation.kind === 'create') {
          const room = state.rooms.find(candidate => candidate.key === operation.key)
          if (room) {
            room.creating = false
            room.uncertain = true
          }
          const member = state.admissions[operation.playerId]
          if (member) {
            compensate(state, member)
            delete state.admissions[operation.playerId]
            cancelAttempt(state, operation.playerId)
          }
        }
      }
      changed = true
    }
    for (const item of state.cleanup)
      if (item.confirmAt !== undefined) {
        if (state.rooms.some(room => room.id === item.lobbyId)) invalidateRooms(state)
        else queueCleanup(state, item.lobbyId, null)
        delete item.confirmAt
        changed = true
      }
    for (const member of Object.values(state.admissions))
      if (!member.ready && member.grants.length && (member.pendingAt ?? 0) <= now) {
        compensate(state, member)
        cancelAttempt(state, member.playerId)
        delete state.admissions[member.playerId]
        changed = true
      }
    if (changed) {
      state.revision++
      await this.save(state)
    }
    return changed
  }

  async reserveCleanup(now = Date.now()): Promise<VoiceOperation | null> {
    const state = await this.load()
    if (state.operation || (state.retryCode === 429 && (state.retryAt ?? 0) > now)) return null
    const item = state.cleanup.find(candidate => candidate.nextRetryAt <= now)
    if (!item) return null
    item.id ??= crypto.randomUUID()
    state.operation = {
      id: crypto.randomUUID(),
      deadline: now + 15_000,
      roomGeneration: state.generation!,
      kind: 'delete',
      debtId: item.id,
      lobbyId: item.lobbyId,
      discordId: item.discordId,
    }
    await this.save(state)
    return structuredClone(state.operation)
  }
  async nextAlarm(record?: SessionRecord | null): Promise<number | null> {
    const state = await this.load(),
      cleanup = state.cleanup
    const pending = Object.values(state.admissions)
      .filter(member => !member.ready && member.grants.length)
      .map(member => member.pendingAt ?? Date.now())
    const chatPending =
      (state.chatObserved || Object.keys(state.attempts).length > 0) &&
      state.chatObserved !== (await chatSignature(await this.removedPlayers()))
    const candidates = [
      ...(chatPending ? [Date.now() + 1000] : []),
      ...(record && state.revision > 0 && state.observed !== observationKey(record) ? [Date.now() + 1000] : []),
      ...(state.operation ? [state.operation.deadline] : pending),
      ...(!state.operation && cleanup.length
        ? [
            Math.max(
              Math.min(...cleanup.map(item => item.nextRetryAt)),
              state.retryCode === 429 ? (state.retryAt ?? 0) : 0,
            ),
          ]
        : []),
    ]
    return candidates.length ? Math.min(...candidates) : null
  }
}

function parseVenue(value: unknown, keys: VoiceRoomKey[]): VoiceVenue {
  if (!object(value)) throw new VoiceError('Choose a voice arrangement for this match.')
  if (value.kind === 'disabled' || value.kind === 'native') {
    exactKeys(value, ['kind'])
    return { kind: value.kind }
  }
  exactKeys(value, ['kind', 'rooms'])
  if (value.kind !== 'external' || !Array.isArray(value.rooms) || value.rooms.length !== keys.length)
    throw new VoiceError('Choose a voice link for every match room.')
  const seen = new Set<string>()
  const rooms = value.rooms.map(room => {
    if (!object(room)) throw new VoiceError('Choose a voice link for every match room.')
    exactKeys(room, ['key', 'url'])
    if (
      !keys.includes(room.key as VoiceRoomKey) ||
      seen.has(room.key as string) ||
      typeof room.url !== 'string' ||
      room.url.length > 2048
    )
      throw new VoiceError('Choose a voice link for every match room.')
    let url: URL
    try {
      url = new URL(room.url)
    } catch {
      throw new VoiceError('Use an HTTPS voice link.')
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash)
      throw new VoiceError('Use an HTTPS voice link without a password or extra port.')
    seen.add(room.key as string)
    return { key: room.key as VoiceRoomKey, url: url.href }
  })
  return { kind: 'external', rooms }
}
