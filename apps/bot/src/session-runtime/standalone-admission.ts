import type { SessionRecord } from './session-record.ts'
import type { GameMode, GameSettingsAgreement } from '@civup/game'
import type { SessionSummary } from '@civup/session'
import { and, eq, isNull } from 'drizzle-orm'
import { createDb, sessionDirectoryMembers } from '@civup/db'
import { findPersistedBlockingDraftMatchIdsForPlayers } from '../services/match/live.ts'
import { getSessionRecord } from './session-do-client.ts'
import {
  eligibilityUnavailableResponse,
  isEligibilityUnavailableResponse,
  publicAdmissionResponse,
} from './standalone-admission-failure.ts'

export interface StandaloneAdmissionInput {
  actor: { userId: string; displayName: string | null; avatarUrl: string | null }
  sessionId: string
  create?: { fingerprint: string; mode: GameMode; gameSettings: GameSettingsAgreement; closed?: boolean }
  targetSlot?: number
}

export interface StandaloneAdmissionEnv {
  SessionDO?: DurableObjectNamespace
  DB?: D1Database
}

interface AdmissionResult {
  record?: SessionRecord
  creationResult?: SessionSummary
  idempotent: boolean
  error?: string
}

interface AdmissionOperation {
  id: string
  input: StandaloneAdmissionInput
  stage: 'locate' | 'leave' | 'accept' | 'rollback' | 'finish'
  source?: { id: string; version: number }
  failure?: { error: string; status: number; kind?: 'eligibility-unavailable' }
  result?: AdmissionResult
}

const OPERATION_KEY = 'standalone-admission-operation'
const RETRY_MS = 2_000

export function isStandaloneSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !/^admission-/i.test(value)
}

export async function hashStandaloneIntent(value: unknown): Promise<string> {
  // JSON object key order is not intent; array order is. Never use locale-dependent sorting.
  const canonical = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(canonical)
    if (entry && typeof entry === 'object') {
      return Object.fromEntries(
        Object.entries(entry)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, canonical(item)]),
      )
    }
    return entry
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical(value))))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function requestStandaloneAdmission(
  namespace: DurableObjectNamespace,
  input: StandaloneAdmissionInput,
): Promise<Response> {
  if (!isStandaloneSessionId(input.sessionId)) return missingLobby()
  const owner = `admission-${await hashStandaloneIntent(input.actor.userId)}`
  const response = await namespace.get(namespace.idFromName(owner)).fetch(
    new Request('https://session.local/commands/standalone-admission', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  )
  return publicAdmissionResponse(response)
}

export async function runStandaloneAdmission(
  storage: DurableObjectStorage,
  env: StandaloneAdmissionEnv,
  input?: StandaloneAdmissionInput,
): Promise<Response | null> {
  let operation = await storage.get<AdmissionOperation>(OPERATION_KEY)
  if (!operation && !input) return null
  if (!env.SessionDO || !env.DB) return Response.json({ error: 'Lobbies are unavailable right now.' }, { status: 503 })
  // Old requests may already have saved a coordinator as their target. Repair
  // those operations before accepting another request, without RPC to that target.
  if (operation && !isStandaloneSessionId(operation.input.sessionId)) {
    const rejected = await advanceAdmission(storage, env as Required<StandaloneAdmissionEnv>, operation)
    if (!input || rejected.status >= 500) return rejected
    operation = undefined
  }
  if (input && !isStandaloneSessionId(input.sessionId)) return missingLobby()
  if (operation) {
    if (
      input?.create &&
      operation.input.create &&
      operation.input.sessionId === input.sessionId &&
      operation.input.create.fingerprint !== input.create.fingerprint
    )
      return Response.json({ error: 'This lobby request was already used. Include a new request ID.' }, { status: 409 })
    const previous = await advanceAdmission(storage, env as Required<StandaloneAdmissionEnv>, operation)
    if (
      !input ||
      (previous.status >= 500 && !isEligibilityUnavailableResponse(previous)) ||
      sameIntent(operation.input, input)
    )
      return previous
    operation = undefined
  }
  if (!operation && input) {
    operation = { id: crypto.randomUUID(), input, stage: 'locate' }
    await storage.put(OPERATION_KEY, operation)
    await storage.setAlarm(Date.now() + RETRY_MS)
    return advanceAdmission(storage, env as Required<StandaloneAdmissionEnv>, operation)
  }
  return null
}

function sameIntent(a: StandaloneAdmissionInput, b: StandaloneAdmissionInput): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.actor.userId === b.actor.userId &&
    a.create?.fingerprint === b.create?.fingerprint &&
    a.targetSlot === b.targetSlot
  )
}

async function advanceAdmission(
  storage: DurableObjectStorage,
  env: Required<StandaloneAdmissionEnv>,
  op: AdmissionOperation,
): Promise<Response> {
  const save = async () => {
    await storage.put(OPERATION_KEY, op)
  }
  const send = (sessionId: string, command: unknown) =>
    !isStandaloneSessionId(sessionId)
      ? Promise.resolve(missingLobby())
      : env.SessionDO.get(env.SessionDO.idFromName(sessionId)).fetch(
          new Request('https://session.local/commands/standalone-target', {
            method: 'POST',
            body: JSON.stringify(command),
          }),
        )
  try {
    if (!isStandaloneSessionId(op.input.sessionId)) {
      op.failure = { error: 'Lobby not found.', status: 404 }
      op.result = undefined
      // A valid source may have accepted leave before an old operation stopped.
      // Its own receipt decides whether restoration is needed and still permitted.
      if (op.source && isStandaloneSessionId(op.source.id)) {
        op.stage = 'rollback'
        await save()
      } else {
        await storage.delete(OPERATION_KEY)
        await storage.deleteAlarm()
        return missingLobby()
      }
    }
    if (op.stage === 'locate') {
      // Validate the canonical target before changing any source lobby.
      const check = await send(op.input.sessionId, { type: 'check', input: op.input })
      if (!check.ok) {
        const eligibilityUnavailable = isEligibilityUnavailableResponse(check)
        if (check.status >= 500 && !eligibilityUnavailable) throw new Error('Target check unavailable')
        await storage.delete(OPERATION_KEY)
        // Nothing has left a source or reached target acceptance at this stage.
        if (eligibilityUnavailable) await storage.deleteAlarm()
        return check
      }
      const checked = await check.json<AdmissionResult>()
      if ((checked.record || checked.creationResult) && checked.idempotent) {
        await storage.delete(OPERATION_KEY)
        return Response.json({ record: checked.record, creationResult: checked.creationResult, idempotent: true })
      }
      const drafts = await findPersistedBlockingDraftMatchIdsForPlayers(env.DB, [op.input.actor.userId])
      if (!drafts) throw new Error('Draft lookup unavailable')
      const draftId = drafts.get(op.input.actor.userId)
      const draft = draftId && isStandaloneSessionId(draftId) ? await getSessionRecord(env.SessionDO, draftId) : null
      if (
        draftId &&
        (!draft ||
          (draft.phase === 'draft' && draft.roster.participants.some(p => p.playerId === op.input.actor.userId)))
      ) {
        await storage.delete(OPERATION_KEY)
        return Response.json(
          {
            error: `Finish or cancel your current draft before ${op.input.create ? 'creating' : 'joining'} another lobby.`,
          },
          { status: 409 },
        )
      }
      const db = createDb(env.DB)
      const rows = await db
        .select()
        .from(sessionDirectoryMembers)
        .where(and(eq(sessionDirectoryMembers.playerId, op.input.actor.userId), isNull(sessionDirectoryMembers.leftAt)))
      for (const row of rows) {
        if (row.sessionId === op.input.sessionId) continue
        if (!isStandaloneSessionId(row.sessionId)) continue
        // The directory locates an owner. It never decides whether a player is drafting.
        const source = await getSessionRecord(env.SessionDO, row.sessionId)
        const member = source?.roster.participants.some(p => p.playerId === op.input.actor.userId)
        if (member && source?.phase === 'draft') {
          await storage.delete(OPERATION_KEY)
          return Response.json(
            {
              error: `Finish or cancel your current draft before ${op.input.create ? 'creating' : 'joining'} another lobby.`,
            },
            { status: 409 },
          )
        }
        if (member && source?.phase === 'open') {
          op.source = { id: source.id, version: source.version }
          break
        }
        // Recheck and conditionally repair under the source owner's queue, not here.
        const repaired = await send(row.sessionId, { type: 'reconcile', observed: row })
        if (!repaired.ok) {
          if (repaired.status >= 500) throw new Error('Source reconciliation unavailable')
          await storage.delete(OPERATION_KEY)
          return repaired
        }
      }
      op.stage = op.source ? 'leave' : 'accept'
      await save()
    }
    if (op.stage === 'leave') {
      const response = await send(op.source!.id, {
        type: 'leave',
        operationId: op.id,
        playerId: op.input.actor.userId,
        expectedVersion: op.source!.version,
      })
      if (!response.ok) {
        if (response.status >= 500) throw new Error('Source leave unavailable')
        await storage.delete(OPERATION_KEY)
        return response
      }
      op.stage = 'accept'
      await save()
    }
    if (op.stage === 'accept') {
      const response = await send(op.input.sessionId, { type: 'accept', operationId: op.id, input: op.input })
      const eligibilityUnavailable = isEligibilityUnavailableResponse(response)
      if (response.status >= 500 && !eligibilityUnavailable) throw new Error('Target acceptance unavailable')
      if (!response.ok) {
        const failure = await response.json<{ error: string; playerIds?: unknown }>()
        op.failure = {
          error: Array.isArray(failure.playerIds)
            ? 'You are already in another lobby. Check it before joining this one.'
            : failure.error,
          status: response.status,
          ...(eligibilityUnavailable ? { kind: 'eligibility-unavailable' as const } : {}),
        }
        op.stage = 'rollback'
      } else {
        op.result = await response.json<AdmissionResult>()
        op.stage = 'finish'
      }
      await save()
    }
    if (op.stage === 'rollback' && op.source) {
      const response = await send(op.source.id, {
        type: 'restore',
        operationId: op.id,
        playerId: op.input.actor.userId,
      })
      if (!response.ok) throw new Error('Source restoration unavailable')
      const { restored } = await response.json<{ restored: boolean }>()
      if (!restored) {
        op.failure = {
          error: 'Could not join the lobby. Your previous lobby changed; choose a lobby again.',
          status: 409,
        }
      }
    }
    if (op.stage === 'finish') {
      const response = await send(op.input.sessionId, { type: 'finish-acceptance', operationId: op.id })
      if (!response.ok) throw new Error('Target finalization unavailable')
    }
    if (op.source) {
      const response = await send(op.source.id, { type: 'finish', operationId: op.id })
      if (!response.ok) throw new Error('Source finalization unavailable')
    }
    await storage.delete(OPERATION_KEY)
    await storage
      .deleteAlarm()
      .catch(error => console.warn('[standalone-admission] completed alarm cleanup deferred', error))
    return op.failure
      ? op.failure.kind === 'eligibility-unavailable'
        ? eligibilityUnavailableResponse(op.failure.error)
        : Response.json({ error: op.failure.error }, { status: op.failure.status })
      : op.result?.error
        ? Response.json({ error: op.result.error }, { status: 403 })
        : Response.json(op.result)
  } catch (error) {
    console.error('[standalone-admission] admission will resume', { operationId: op.id, stage: op.stage }, error)
    await storage.setAlarm(Date.now() + RETRY_MS)
    return Response.json({ error: 'Your lobby change is still being saved. Try again shortly.' }, { status: 503 })
  }
}

function missingLobby(): Response {
  return Response.json({ error: 'Lobby not found.' }, { status: 404 })
}
