import type { ParticipantRow, ReportProcessingClaim, ReportResult } from '../services/match/types.ts'
import type { SessionRecord } from './session-record.ts'
import type { Database } from '@civup/db'
import type {
  AutomaticMatchResultPendingResponse,
  AutomaticMatchResultRequest,
  AutomaticMatchResultResponse,
} from '@civup/session/game-results'
import { and, eq, sql } from 'drizzle-orm'
import { accountPlayers, matches, matchParticipants, playerRatingEvents, seasonMatchReports } from '@civup/db'
import { parseGameSettingsAgreement } from '@civup/game'
import { getStoredGameModeContext } from '../services/match/draft-data.ts'
import { getPendingResultError } from '../services/match/held-guard.ts'
import { getAutomaticReportReadinessError } from '../services/match/report.ts'
import { acquireRatingMutation, releaseRatingMutation, withinRatingMutation } from '../services/season/maintenance.ts'
import { getSeasonMutationError } from '../services/season/policy.ts'
import { parseAutomaticMatchResult } from './automatic-result-normalization.ts'
import { matchResultToken } from './match-changes.ts'

export const AUTOMATIC_RESULT_KEY = 'automatic-result'
export const AUTOMATIC_RESULT_ADMISSION_KEY = 'automatic-result-admission'

export interface AutomaticResultCommand {
  /** All four fields are constructed by the authenticated HTTP route, not read from its JSON body. */
  sessionId: string
  attemptId: string
  actorId: string
  accountId: string
  result: unknown
}
interface Receipt {
  requestId: string
  fingerprint: string
  acceptedAt: number
  appliedAt?: number
}
export interface PendingAutomaticResult extends Receipt {
  command: Omit<AutomaticResultCommand, 'result'>
  input: AutomaticMatchResultRequest
  matchId: string
  participants: ParticipantRow[]
  placements: Record<string, 1 | 2>
  claim: ReportProcessingClaim
  leaseId: string
  effectsComplete?: boolean
  attempts?: number
  nextRetryAt?: number
}
export interface AutomaticResultState {
  receipt: Receipt
  pending: PendingAutomaticResult | null
}

export interface AutomaticResultRecoveryRuntime {
  db: Database
  storage: Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>
  arm: () => Promise<void>
  report: (pending: PendingAutomaticResult) => Promise<ReportResult>
  /** Completes terminal state, views and durable revision-0 notifications; never calls reporting/rating code. */
  finish: (pending: PendingAutomaticResult) => Promise<void>
}
export interface AutomaticResultRuntime extends AutomaticResultRecoveryRuntime {
  read: () => Promise<SessionRecord | null>
  revision: () => Promise<number>
  busy: () => Promise<boolean>
  /** Must invoke the single approved archive authority in this same serialized DO operation.
   * Checks current attempt/revision/full mapping and returns the complete server-derived result.
   * A prior HTTP capture-context response is never an admission authority. */
  admitAttempt: (
    command: Omit<AutomaticResultCommand, 'result'>,
    input: AutomaticMatchResultRequest,
    record: SessionRecord,
    participants: ParticipantRow[],
  ) => Promise<{ placements: Record<string, 1 | 2> } | { error: string }>
}

const reject = (error: string, status = 409) => Response.json({ error }, { status })

/** Called only by SessionDO under its command queue. No D1 report/rating effects precede the receipt. */
export async function handleAutomaticResult(
  runtime: AutomaticResultRuntime,
  command: AutomaticResultCommand,
): Promise<Response> {
  await recoverAutomaticResultAdmission(runtime)
  const input = parseAutomaticMatchResult(command.result)
  if (!input) return reject('Could not read this automatic result. Check the result and report it manually.', 400)
  if (
    ![command.sessionId, command.attemptId, command.actorId, command.accountId].every(
      value => typeof value === 'string' && value.length > 0 && value.length <= 128,
    )
  )
    return reject('Sign in again before reporting this result.', 401)
  const identity = {
    sessionId: command.sessionId,
    attemptId: command.attemptId,
    actorId: command.actorId,
    accountId: command.accountId,
  }
  const fingerprint = await hash(JSON.stringify({ ...identity, result: input }))
  const state = await runtime.storage.get<AutomaticResultState>(AUTOMATIC_RESULT_KEY)
  if (state?.receipt.requestId === input.requestId) {
    if (state.receipt.fingerprint !== fingerprint)
      return reject('This request was already used for a different result.')
    if (state.pending) return repairAutomaticResult(runtime)
    return success(state.receipt, true)
  }
  if (state?.pending) return reject('A result is still being saved. Check the match again shortly.')
  if (state?.receipt.appliedAt != null)
    return reject('This match already has a result. Automatic reporting cannot change it.')
  const record = await runtime.read()
  if (!record?.matchId || record.id !== command.sessionId) return reject('Match not found.', 404)
  if (record.phase === 'cancelled') return reject('This match was cancelled. You cannot report a result for it.')
  if (record.phase === 'reported')
    return reject('This match already has a result. Automatic reporting cannot change it.')
  if (record.phase !== 'active') return reject('Finish the draft before reporting the result.')
  const [link] = await runtime.db
    .select()
    .from(accountPlayers)
    .where(and(eq(accountPlayers.accountId, command.accountId), eq(accountPlayers.playerId, command.actorId)))
    .limit(1)
  if (
    !link ||
    record.hostId !== command.actorId ||
    !record.roster.participants.some(p => p.playerId === command.actorId)
  )
    return reject('Only the signed-in match host can report this result automatically.', 403)
  if (record.version !== input.expectedVersion || (await runtime.revision()) !== input.expectedRevision)
    return reject('The match changed. Check the player list and result before reporting again.')
  if (
    record.lifecycleSync ||
    record.terminalSync ||
    record.projectionSync ||
    record.draftStartSync ||
    (await runtime.busy())
  )
    return reject('The match is still being saved. Check it again shortly.')
  const [match] = await runtime.db.select().from(matches).where(eq(matches.id, record.matchId)).limit(1)
  if (!match) return reject('Match not found.', 404)
  if (match.status === 'cancelled') return reject('This match was cancelled. You cannot report a result for it.')
  if (match.status !== 'active') return reject('This match already has a result. Automatic reporting cannot change it.')
  const participants = await runtime.db.select().from(matchParticipants).where(eq(matchParticipants.matchId, match.id))
  const ids = (values: string[]) => JSON.stringify(values.sort())
  if (ids(participants.map(p => p.playerId)) !== ids(record.roster.participants.map(p => p.playerId)))
    return reject('The players changed. Check the player list and report the result again.')
  if (participants.some(p => p.placement != null || p.ratingAfterMu != null || p.ratingBeforeMu != null))
    return reject('A result is already being saved. Check the match before reporting again.')
  const protectedRows = await runtime.db.all(sql`SELECT 1 FROM ${seasonMatchReports} WHERE match_id = ${match.id}
    UNION ALL SELECT 1 FROM ${playerRatingEvents} WHERE match_id = ${match.id} LIMIT 1`)
  if (protectedRows.length) return reject('A result is already being saved. Check the match before reporting again.')
  const pendingResult = await getPendingResultError(runtime.db, match.id)
  if (pendingResult) return reject(pendingResult.error)
  if (participants.some(p => !p.civId))
    return reject('Choose a leader for every player and report the result manually.')
  const readiness = getAutomaticReportReadinessError(match, participants)
  if (readiness) return reject(readiness)
  const context = getStoredGameModeContext(match.gameMode, match.draftData)!
  const agreement = record.config.gameSettings ? parseGameSettingsAgreement(record.config.gameSettings) : null
  if (
    context.mode !== record.mode ||
    context.redDeath !== Boolean(record.config.redDeath) ||
    context.civBlitz !== Boolean(record.config.civBlitz) ||
    ((context.gameSettings || agreement) &&
      (!agreement?.ok || JSON.stringify(context.gameSettings) !== JSON.stringify(agreement.value)))
  )
    return reject('The saved game settings do not match this match. Check the match before reporting again.')
  const acceptedAt = Date.now()
  if (input.evidence.observedAt > acceptedAt || input.evidence.observedAt < match.createdAt)
    return reject('This observation does not match when the match was played. Check the result and report it manually.')
  const admitted = await runtime.admitAttempt(identity, input, record, participants)
  if ('error' in admitted) return reject(admitted.error)
  if (!completePlacements(admitted.placements, participants))
    return reject('The winner is unclear. Check the result and report it manually.', 422)
  const seasonError = await getSeasonMutationError(runtime.db, match, 'first-report', acceptedAt, acceptedAt)
  if (seasonError) return reject(seasonError)
  const leaseId = crypto.randomUUID()
  const pending: PendingAutomaticResult = {
    requestId: input.requestId,
    fingerprint,
    acceptedAt,
    command: identity,
    input,
    matchId: match.id,
    participants,
    placements: admitted.placements,
    leaseId,
    claim: { matchId: match.id, claimId: `automatic-${crypto.randomUUID()}`, acceptedAt },
  }
  if (new TextEncoder().encode(JSON.stringify(pending)).byteLength > 94_000)
    return reject('This result is too large to save automatically. Report it manually.', 413)
  await runtime.arm()
  await runtime.storage.put(AUTOMATIC_RESULT_ADMISSION_KEY, { leaseId })
  const lease = await acquireRatingMutation(runtime.db, `match-change:automatic:${match.id}`, leaseId)
  if (!lease) {
    await runtime.storage.delete(AUTOMATIC_RESULT_ADMISSION_KEY)
    return reject('Season setup is in progress. Please try again shortly.')
  }
  // Pin eligibility when the retained admission is acquired, not when earlier validation began.
  const admittedAt = Date.now()
  pending.acceptedAt = admittedAt
  pending.claim.acceptedAt = admittedAt
  // Recheck season admission after acquiring the lease. Season closure cannot pass the retained admission.
  const [current] = await runtime.db.select().from(matches).where(eq(matches.id, match.id)).limit(1)
  const rows = await runtime.db.select().from(matchParticipants).where(eq(matchParticipants.matchId, match.id))
  const currentSeasonError = current
    ? ((await getPendingResultError(runtime.db, match.id))?.error ??
      (await getSeasonMutationError(runtime.db, current, 'first-report', admittedAt, admittedAt)))
    : 'Match not found.'
  if (
    currentSeasonError ||
    !current ||
    current.seasonId !== match.seasonId ||
    current.gameMode !== match.gameMode ||
    current.createdAt !== match.createdAt ||
    (await matchResultToken(current, rows)) !== (await matchResultToken(match, participants))
  ) {
    await releaseRatingMutation(runtime.db, leaseId)
    await runtime.storage.delete(AUTOMATIC_RESULT_ADMISSION_KEY)
    return reject(currentSeasonError ?? 'The match changed. Check the player list and result before reporting again.')
  }
  // The owned report claim lives in this same atomic receipt, never in a separately accepted second claim.
  await runtime.storage.put(AUTOMATIC_RESULT_KEY, {
    receipt: { requestId: input.requestId, fingerprint, acceptedAt: admittedAt },
    pending,
  } satisfies AutomaticResultState)
  await runtime.storage.delete(AUTOMATIC_RESULT_ADMISSION_KEY)
  return repairAutomaticResult(runtime)
}

export async function recoverAutomaticResultAdmission(runtime: AutomaticResultRecoveryRuntime): Promise<void> {
  const intent = await runtime.storage.get<{ leaseId: string }>(AUTOMATIC_RESULT_ADMISSION_KEY)
  if (!intent) return
  const state = await runtime.storage.get<AutomaticResultState>(AUTOMATIC_RESULT_KEY)
  if (state?.pending?.leaseId !== intent.leaseId) await releaseRatingMutation(runtime.db, intent.leaseId)
  await runtime.storage.delete(AUTOMATIC_RESULT_ADMISSION_KEY)
}

/** reportMatch calls this only after its report/rating batch is confirmed, before terminal notifications. */
export async function markAutomaticResultEffectsComplete(
  storage: AutomaticResultRecoveryRuntime['storage'],
  pending: PendingAutomaticResult,
): Promise<void> {
  const state = await storage.get<AutomaticResultState>(AUTOMATIC_RESULT_KEY)
  if (state?.pending?.fingerprint !== pending.fingerprint)
    throw new Error('The automatic report does not own the accepted receipt.')
  pending.effectsComplete = true
  await storage.put(AUTOMATIC_RESULT_KEY, { ...state, pending })
}

/** Keeps how the match ended, with its winners so a corrected result no longer shows it. */
async function saveMatchOutcome(db: Database, pending: PendingAutomaticResult): Promise<void> {
  const { outcome } = pending.input.evidence
  const value = JSON.stringify({
    ...(outcome.type === 'victory' ? { type: 'victory', victoryType: outcome.victoryType } : { type: 'concession' }),
    winners: Object.keys(pending.placements).filter(playerId => pending.placements[playerId] === 1),
  })
  const draftData = sql`coalesce(${matches.draftData}, '{}')`
  await db
    .update(matches)
    .set({ draftData: sql`json_set(${draftData}, '$.outcome', json(${value}))` })
    .where(and(eq(matches.id, pending.matchId), sql`json_valid(${draftData})`))
}

export async function repairAutomaticResult(runtime: AutomaticResultRecoveryRuntime): Promise<Response> {
  await recoverAutomaticResultAdmission(runtime)
  const state = await runtime.storage.get<AutomaticResultState>(AUTOMATIC_RESULT_KEY)
  const pending = state?.pending
  if (!pending) return state ? success(state.receipt, true) : reject('No automatic result is waiting to be saved.', 404)
  await runtime.arm()
  try {
    if (!pending.effectsComplete) {
      const [match] = await runtime.db.select().from(matches).where(eq(matches.id, pending.matchId)).limit(1)
      const rows = await runtime.db
        .select()
        .from(matchParticipants)
        .where(eq(matchParticipants.matchId, pending.matchId))
      if (
        !match ||
        !['active', 'completed'].includes(match.status) ||
        !sameRoster(rows, pending.participants) ||
        rows.some(row => row.placement != null && row.placement !== pending.placements[row.playerId])
      )
        throw new Error('Accepted automatic result no longer matches the saved match.')
      const result = await withinRatingMutation(pending.leaseId, () => runtime.report(pending))
      if (
        'error' in result ||
        result.reportProcessing ||
        result.match.status !== 'completed' ||
        result.participants.length !== pending.participants.length ||
        !result.participants.every(row => row.placement === pending.placements[row.playerId])
      )
        throw new Error('Accepted automatic result effects still need repair.', { cause: result })
      pending.effectsComplete = true
      await runtime.storage.put(AUTOMATIC_RESULT_KEY, { ...state, pending })
    }
    await saveMatchOutcome(runtime.db, pending)
    // Failure here only retries terminal/audit/notification work, never reportMatch or ratings.
    await runtime.finish(pending)
    await releaseRatingMutation(runtime.db, pending.leaseId)
    const receipt = { ...state!.receipt, appliedAt: Date.now() }
    await runtime.storage.put(AUTOMATIC_RESULT_KEY, { receipt, pending: null } satisfies AutomaticResultState)
    return success(receipt)
  } catch (error) {
    console.error(
      '[automatic-result] accepted result needs repair',
      { matchId: pending.matchId, requestId: pending.requestId },
      error,
    )
    const attempts = (pending.attempts ?? 0) + 1
    await runtime.storage.put(AUTOMATIC_RESULT_KEY, {
      ...state,
      pending: {
        ...pending,
        attempts,
        nextRetryAt: Date.now() + Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts - 1, 7)),
      },
    })
    await runtime.arm()
    return Response.json(
      {
        error: 'The result is saved, but the match update still needs to finish. Check it again shortly.',
        accepted: true,
        requestId: pending.requestId,
        acceptedAt: pending.acceptedAt,
      } satisfies AutomaticMatchResultPendingResponse,
      { status: 503 },
    )
  }
}

function completePlacements(placements: Record<string, 1 | 2>, rows: ParticipantRow[]): boolean {
  return (
    Object.keys(placements).length === rows.length &&
    rows.every(row => [1, 2].includes(placements[row.playerId]!)) &&
    Object.values(placements).includes(1) &&
    Object.values(placements).includes(2)
  )
}
function sameRoster(a: ParticipantRow[], b: ParticipantRow[]) {
  const keys = (rows: ParticipantRow[]) => JSON.stringify(rows.map(row => [row.playerId, row.team, row.civId]).sort())
  return keys(a) === keys(b)
}
function success(receipt: Receipt, idempotent = false): Response {
  return Response.json({
    ok: true,
    requestId: receipt.requestId,
    acceptedAt: receipt.acceptedAt,
    appliedAt: receipt.appliedAt!,
    revision: 0,
    ...(idempotent ? { idempotent: true } : {}),
  } satisfies AutomaticMatchResultResponse)
}
async function hash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('')
}
