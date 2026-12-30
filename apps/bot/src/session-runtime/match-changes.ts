import type { MatchSessionLifecycleOptions } from '../services/match/moderation.ts'
import type { MatchRow, ParticipantRow } from '../services/match/types.ts'
import type { SessionRecord } from './session-record.ts'
import type { Database } from '@civup/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  accountPlayers,
  matchChangeAudit,
  matchChangeNotifications,
  matches,
  matchBans,
  matchParticipants,
  players,
  seasonRatingStates,
} from '@civup/db'
import { allFactionIds, getLeaderIds } from '@civup/game'
import { getCurrentAppModerator } from '../services/account/moderators.ts'
import { reconcileCivLeaderboardMatchContribution } from '../services/leaderboard/civ-snapshot.ts'
import { markResultLeaderboardsChanged } from '../services/leaderboard/message.ts'
import { reconcilePlayerCivStatMatchContribution } from '../services/leaderboard/player-civ-stats.ts'
import {
  getDraftStateFromDraftData,
  getLeaderDataVersionFromDraftData,
  getRedDeathFromDraftData,
  getStoredGameModeContext,
} from '../services/match/draft-data.ts'
import { splitValuesForD1InsertLimit } from '../services/match/draft.ts'
import { getPendingResultError } from '../services/match/held-guard.ts'
import {
  buildDraftPlayerSubstitution,
  buildMatchBanRowsFromDraftState,
  buildSubstitutedParticipantRows,
  cancelMatchByModerator,
  correctMatchLeadersByModerator,
  resolveMatchByModerator,
  substituteMatchPlayerByModerator,
} from '../services/match/moderation.ts'
import { parseModerationPlacements } from '../services/match/placements.ts'
import { hydrateParticipantRowsForRatingEvents, usesIsolatedSeasonRatings } from '../services/match/report.ts'
import { acquireRatingMutation, releaseRatingMutation, withinRatingMutation } from '../services/season/maintenance.ts'
import { getSeasonMutationError } from '../services/season/policy.ts'
import { prepareSeasonReplay } from '../services/season/replay.ts'
import { runAtomicSeasonBatch, seasonSourceGuard, seasonStatementsFit } from '../services/season/report.ts'
import { enqueueResultNotifications } from '../services/social/inbox.ts'
import { isMatchTournamentLinked } from '../services/tournament/index.ts'

export const MATCH_CHANGES_KEY = 'match-changes'
export const MATCH_CHANGE_ADMISSION_KEY = 'match-change-admission'

export type MatchChange =
  | { action: 'result'; placements: string }
  | { action: 'leaders'; leaderAssignments: Record<string, string> }
  | { action: 'substitute'; playerId: string; incomingPlayerId: string }
  | { action: 'scrap' }

export type MatchChangeRequest = MatchChange & {
  actorId: string
  requestId: string
  expectedRevision: number
  expectedVersion: number
  expectedResult: string
  expectedRoster: string[]
  reason: string
}

interface Snapshot {
  match: MatchRow
  participants: ParticipantRow[]
  rpRevisions?: Array<{ playerId: string; mode: string; revision: number }>
}
interface Receipt {
  requestId: string
  fingerprint: string
  revision: number
  acceptedAt: number
  appliedAt?: number
}
export interface PendingMatchChange extends Receipt {
  input: MatchChangeRequest
  authority: 'host' | 'moderator'
  before: Snapshot
  after: Snapshot
  incoming?: { playerId: string; displayName: string; avatarUrl: string | null }
  effectsComplete?: boolean
  attempts?: number
  nextRetryAt?: number
  admission?: { leaseId: string; acceptedAt: number }
}
export interface MatchChangesState {
  revision: number
  recent: Receipt[]
  pending: PendingMatchChange | null
}
export const emptyMatchChanges = (): MatchChangesState => ({ revision: 0, recent: [], pending: null })

interface Runtime {
  db: Database
  kv: KVNamespace
  storage: Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>
  arm: () => Promise<void>
  read: () => Promise<SessionRecord | null>
  options: MatchSessionLifecycleOptions
  commitRoster: (pending: PendingMatchChange) => Promise<void>
  /** Delivers rank roles and badges changed by a correction without waiting for the hourly run. */
  deliverRanks?: () => void
  reporting: () => Promise<boolean>
}

function reject(error: string, status = 409): Response {
  return Response.json({ error }, { status })
}

export function parseMatchChange(value: unknown): MatchChangeRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const text = (s: unknown, max: number): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= max
  if (
    !text(v.actorId, 128) ||
    !text(v.requestId, 80) ||
    !/^[\w-]+$/.test(v.requestId) ||
    !text(v.reason, 1000) ||
    !Number.isSafeInteger(v.expectedRevision) ||
    (v.expectedRevision as number) < 0 ||
    !Number.isSafeInteger(v.expectedVersion) ||
    (v.expectedVersion as number) < 0 ||
    typeof v.expectedResult !== 'string' ||
    !/^[a-f0-9]{64}$/.test(v.expectedResult) ||
    !Array.isArray(v.expectedRoster) ||
    v.expectedRoster.length < 2 ||
    v.expectedRoster.length > 32 ||
    !v.expectedRoster.every(id => text(id, 128)) ||
    new Set(v.expectedRoster).size !== v.expectedRoster.length
  )
    return null
  const base = {
    actorId: v.actorId,
    requestId: v.requestId,
    reason: v.reason.trim(),
    expectedRevision: v.expectedRevision as number,
    expectedVersion: v.expectedVersion as number,
    expectedResult: v.expectedResult,
    expectedRoster: [...(v.expectedRoster as string[])].sort(),
  }
  switch (v.action) {
    case 'result':
      return text(v.placements, 4096) ? { ...base, action: 'result', placements: v.placements.trim() } : null
    case 'scrap':
      return { ...base, action: 'scrap' }
    case 'substitute':
      return text(v.playerId, 128) && text(v.incomingPlayerId, 128)
        ? { ...base, action: 'substitute', playerId: v.playerId, incomingPlayerId: v.incomingPlayerId }
        : null
    case 'leaders': {
      if (!v.leaderAssignments || typeof v.leaderAssignments !== 'object' || Array.isArray(v.leaderAssignments))
        return null
      const entries = Object.entries(v.leaderAssignments)
      if (
        !entries.length ||
        entries.length > 32 ||
        !entries.every(([id, leader]) => text(id, 128) && text(leader, 128))
      )
        return null
      return {
        ...base,
        action: 'leaders',
        leaderAssignments: Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))),
      }
    }
    default:
      return null
  }
}

export async function handleMatchChange(runtime: Runtime, value: unknown): Promise<Response> {
  await recoverMatchChangeAdmission(runtime)
  const input = parseMatchChange(value)
  if (!input)
    return reject('Choose the change, check the player list, and give a reason of up to 1,000 characters.', 400)
  const state = (await runtime.storage.get<MatchChangesState>(MATCH_CHANGES_KEY)) ?? emptyMatchChanges()
  const fingerprint = await digestText(JSON.stringify(input))
  const prior = state.recent.find(receipt => receipt.requestId === input.requestId)
  if (prior) {
    if (prior.fingerprint !== fingerprint) return reject('This request was already used for a different change.')
    if (!state.pending || state.pending.requestId !== prior.requestId) {
      return Response.json({
        ok: true,
        revision: prior.revision,
        acceptedAt: prior.acceptedAt,
        appliedAt: prior.appliedAt,
        idempotent: true,
      })
    }
    return repairMatchChange(runtime)
  }
  if (state.pending) return reject('An earlier match change is still being saved. Check the match again shortly.')
  const record = await runtime.read()
  if (!record || !record.matchId) return reject('Match not found.', 404)
  const moderator = await getCurrentAppModerator(runtime.db, input.actorId)
  const host = record.hostId === input.actorId && record.roster.participants.some(p => p.playerId === input.actorId)
  if (!moderator && !host) return reject('Only the match host or a CivUp moderator can change this match.', 403)
  if (record.phase === 'cancelled') return reject('This match was cancelled. It can no longer be changed.')
  if (record.phase !== 'active' && record.phase !== 'reported')
    return reject('Finish the draft before changing this match.')
  if ((input.action === 'result' || input.action === 'leaders') && record.phase !== 'reported')
    return reject('Report the result before correcting it.')
  if (input.action === 'substitute' && record.phase === 'reported' && !moderator)
    return reject('Ask a CivUp moderator to replace a player after the result is reported.', 403)
  if (
    record.version !== input.expectedVersion ||
    state.revision !== input.expectedRevision ||
    JSON.stringify(record.roster.participants.map(p => p.playerId).sort()) !== JSON.stringify(input.expectedRoster)
  )
    return reject('The match changed. Check the result and player list before trying again.')
  if (
    record.lifecycleSync ||
    record.terminalSync ||
    record.projectionSync ||
    record.draftStartSync ||
    (await runtime.reporting())
  )
    return reject('The match is still being saved. Check it again shortly.')
  const [match] = await runtime.db.select().from(matches).where(eq(matches.id, record.matchId)).limit(1)
  if (!match) return reject('Match not found.', 404)
  // A result held while ratings were paused must be saved before the match can change.
  const pendingResult = await getPendingResultError(runtime.db, match.id)
  if (pendingResult) return reject(pendingResult.error)
  const participantRows = await runtime.db
    .select()
    .from(matchParticipants)
    .where(eq(matchParticipants.matchId, match.id))
  const participants =
    match.status === 'completed'
      ? await hydrateParticipantRowsForRatingEvents(runtime.db, match, participantRows)
      : participantRows
  if (
    JSON.stringify(participants.map(p => p.playerId).sort()) !== JSON.stringify(input.expectedRoster) ||
    match.status !== (record.phase === 'reported' ? 'completed' : 'active')
  )
    return reject('The match is still being saved. Check it again shortly.')
  if ((await matchResultToken(match, participants)) !== input.expectedResult)
    return reject('The match changed. Check the result and player list before trying again.')
  const at = Date.now()
  const seasonError = await getSeasonMutationError(
    runtime.db,
    match,
    input.action === 'scrap' && record.phase === 'active' ? 'unreported-cancellation' : 'correction',
    at,
    null,
    true,
  )
  if (seasonError) return reject(seasonError)
  const before = { match, participants, rpRevisions: await readRPRevisions(runtime.db, match, input.expectedRoster) }
  const pending: PendingMatchChange = {
    requestId: input.requestId,
    fingerprint,
    revision: state.revision + 1,
    acceptedAt: at,
    input,
    before,
    after: structuredClone(before),
    authority: moderator ? 'moderator' : 'host',
  }
  const error = await prepareTarget(runtime.db, pending)
  if (error) return reject(error, 400)
  const receipt: Receipt = { requestId: pending.requestId, fingerprint, revision: pending.revision, acceptedAt: at }
  const next = { revision: pending.revision, recent: [...state.recent.slice(-31), receipt], pending }
  if (new TextEncoder().encode(JSON.stringify(next)).byteLength > 94_000)
    return reject('This match is too large to change here.')
  const admission = await admitChange(runtime, pending)
  if ('error' in admission) return reject(admission.error)
  const heldDuringAdmission = await getPendingResultError(runtime.db, match.id)
  if (heldDuringAdmission) {
    await recoverMatchChangeAdmission(runtime)
    return reject(heldDuringAdmission.error)
  }
  let preparedReplay: MatchSessionLifecycleOptions['preparedReplay']
  try {
    if (
      match.status === 'completed' &&
      match.seasonId &&
      input.action !== 'leaders' &&
      (input.action !== 'result' ||
        pending.after.participants.some((row, i) => row.placement !== participants[i]!.placement)) &&
      getStoredGameModeContext(match.gameMode, match.draftData)?.ranked &&
      !(await isMatchTournamentLinked(runtime.db, match.id))
    ) {
      preparedReplay = await prepareSeasonReplay(
        runtime.db,
        match.seasonId,
        input.action === 'scrap'
          ? { matchId: match.id, cancel: true }
          : { matchId: match.id, participants: pending.after.participants },
        at,
      )
      if (!seasonStatementsFit(preparedReplay.queries)) {
        await recoverMatchChangeAdmission(runtime)
        return reject('This rating update is too large to save here.')
      }
    }
  } catch (error) {
    console.error('[match-change] could not prepare rating update', { matchId: match.id }, error)
    await recoverMatchChangeAdmission(runtime)
    return reject('Could not check the ratings for this match.', 503)
  }
  pending.admission = admission
  // The accepted command and its complete old/new values are durable before any D1 or RP effects.
  await runtime.storage.put(MATCH_CHANGES_KEY, next)
  await runtime.storage.delete(MATCH_CHANGE_ADMISSION_KEY)
  // Only this first attempt can reuse the guarded plan. Recovery rebuilds it from the durable command.
  return repairMatchChange({ ...runtime, options: { ...runtime.options, preparedReplay } })
}

async function prepareTarget(db: Database, p: PendingMatchChange): Promise<string | null> {
  const { input, after } = p
  if (input.action === 'scrap') {
    after.match.status = 'cancelled'
    after.participants = after.participants.map(row => ({
      ...row,
      placement: null,
      ratingBeforeMu: null,
      ratingBeforeSigma: null,
      ratingAfterMu: null,
      ratingAfterSigma: null,
    }))
    return null
  }
  if (input.action === 'result') {
    const context = getStoredGameModeContext(after.match.gameMode, after.match.draftData)
    if (!context) return 'This match type is not supported.'
    if (
      context.mode === 'ffa' &&
      input.placements.split(/\r?\n|,/).filter(s => s.trim()).length !== after.participants.length
    )
      return 'Include every player in placement order.'
    const parsed = parseModerationPlacements(context.mode, input.placements, after.participants, {
      permanentAlly: context.permanentAlly,
    })
    if ('error' in parsed) return parsed.error
    after.participants = after.participants.map(row => ({
      ...row,
      placement: parsed.placementsByPlayer.get(row.playerId)!,
    }))
  } else if (input.action === 'leaders') {
    const valid = new Set(
      getRedDeathFromDraftData(after.match.draftData)
        ? allFactionIds
        : getLeaderIds(getLeaderDataVersionFromDraftData(after.match.draftData)),
    )
    for (const [id, leader] of Object.entries(input.leaderAssignments)) {
      const row = after.participants.find(participant => participant.playerId === id)
      if (!row) return 'Choose a player from this match.'
      if (!valid.has(leader)) return 'Choose a leader available for this match.'
      row.civId = leader
    }
  } else {
    if (!after.participants.some(row => row.playerId === input.playerId))
      return 'That player is no longer in this match.'
    if (after.participants.some(row => row.playerId === input.incomingPlayerId))
      return 'The incoming player is already in this match.'
    const [incoming] = await db
      .select({ playerId: players.id, displayName: players.displayName, avatarUrl: players.avatarUrl })
      .from(accountPlayers)
      .innerJoin(players, eq(players.id, accountPlayers.playerId))
      .where(eq(accountPlayers.playerId, input.incomingPlayerId))
      .limit(1)
    if (!incoming) return 'Choose a player with a CivUp account.'
    p.incoming = incoming
    const draft = buildDraftPlayerSubstitution(after.match.draftData, {
      matchId: after.match.id,
      playerId: input.playerId,
      subPlayer: incoming,
    })
    if ('error' in draft) return draft.error
    const rows = buildSubstitutedParticipantRows(after.match.id, after.participants, draft)
    if ('error' in rows) return rows.error
    after.participants = rows.rows
    after.match.draftData = draft.nextDraftData
  }
  return null
}

export async function repairMatchChange(runtime: Runtime): Promise<Response> {
  await recoverMatchChangeAdmission(runtime)
  const state = (await runtime.storage.get<MatchChangesState>(MATCH_CHANGES_KEY)) ?? emptyMatchChanges()
  const p = state.pending
  if (!p) return Response.json({ ok: true, revision: state.revision })
  try {
    // Older accepted scraps recorded the result before cancellation cleared its placements.
    if (p.input.action === 'scrap' && p.after.participants.some(row => row.placement != null)) {
      p.after = {
        ...p.after,
        match: { ...p.after.match, status: 'cancelled' },
        participants: p.after.participants.map(row => ({
          ...row,
          placement: null,
          ratingBeforeMu: null,
          ratingBeforeSigma: null,
          ratingAfterMu: null,
          ratingAfterSigma: null,
        })),
      }
      await runtime.storage.put(MATCH_CHANGES_KEY, { ...state, pending: p })
    }
    await projectAudit(runtime.db, p)
    if (!p.effectsComplete) {
      if (!p.admission) {
        const admission = await admitChange(runtime, p)
        if ('error' in admission) return deferChange(runtime, state, p)
        p.admission = admission
        await runtime.storage.put(MATCH_CHANGES_KEY, { ...state, pending: p })
        await runtime.storage.delete(MATCH_CHANGE_ADMISSION_KEY)
      }
      const outcome = await withinRatingMutation(p.admission.leaseId, () => applyChange(runtime, p))
      if (outcome && 'error' in outcome) {
        console.error('[match-change] accepted effect needs repair', {
          matchId: p.before.match.id,
          revision: p.revision,
          error: outcome.error,
        })
        return deferChange(runtime, state, p)
      }
      p.effectsComplete = true
      await runtime.storage.put(MATCH_CHANGES_KEY, { ...state, pending: p })
    }
    if (p.admission) await releaseRatingMutation(runtime.db, p.admission.leaseId)
    await runtime.commitRoster(p)
    await repairReadModels(runtime, p)
    const appliedAt = Date.now()
    const [match] = await runtime.db.select().from(matches).where(eq(matches.id, p.before.match.id)).limit(1)
    if (!match) throw new Error('Accepted match is missing during correction repair.')
    const rows = await runtime.db
      .select()
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, p.before.match.id))
    const participants = await hydrateParticipantRowsForRatingEvents(runtime.db, match, rows)
    const recipientIds = new Set([...p.before.participants, ...p.after.participants].map(row => row.playerId))
    const rpRevisions = await readRPRevisions(runtime.db, match, [...recipientIds])
    await runAtomicSeasonBatch(runtime.db, [
      runtime.db
        .update(matchChangeAudit)
        .set({ appliedAt, after: JSON.stringify({ match, participants, resultRevision: p.revision, rpRevisions }) })
        .where(and(eq(matchChangeAudit.matchId, p.before.match.id), eq(matchChangeAudit.revision, p.revision))),
      ...notificationQueries(runtime.db, [...recipientIds], p.before.match.id, p.revision, p.acceptedAt),
    ])
    if (p.after.match.status === 'completed') {
      const record = await runtime.read()
      if (!record) throw new Error('Corrected session is unavailable during result notification.')
      await enqueueResultNotifications(runtime.db.$client, {
        matchId: p.before.match.id,
        sessionId: record.id,
        revision: p.revision,
        event: 'result_revised',
        affectedPlayerIds: [...recipientIds],
      })
    }
    await runtime.storage.put(MATCH_CHANGES_KEY, {
      revision: state.revision,
      pending: null,
      recent: state.recent.map(r => ({
        requestId: r.requestId,
        fingerprint: r.fingerprint,
        revision: r.revision,
        acceptedAt: r.acceptedAt,
        appliedAt: r.requestId === p.requestId ? appliedAt : r.appliedAt,
      })),
    })
    return Response.json({ ok: true, revision: p.revision, acceptedAt: p.acceptedAt, appliedAt })
  } catch (error) {
    console.error(
      '[match-change] accepted change needs repair',
      { matchId: p.before.match.id, revision: p.revision },
      error,
    )
    return deferChange(runtime, state, p)
  }
}

async function deferChange(runtime: Runtime, state: MatchChangesState, pending: PendingMatchChange): Promise<Response> {
  const attempts = (pending.attempts ?? 0) + 1
  await runtime.storage.put(MATCH_CHANGES_KEY, {
    ...state,
    pending: {
      ...pending,
      attempts,
      nextRetryAt: Date.now() + Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts - 1, 7)),
    },
  })
  return reject('The change is saved, but the match update still needs to finish. Check it again shortly.', 503)
}

async function admitChange(
  runtime: Runtime,
  pending: PendingMatchChange,
): Promise<{ leaseId: string; acceptedAt: number } | { error: string }> {
  await runtime.arm()
  const leaseId = crypto.randomUUID()
  await runtime.storage.put(MATCH_CHANGE_ADMISSION_KEY, { leaseId })
  const lease = await acquireRatingMutation(runtime.db, `match-change:${pending.before.match.id}`, leaseId)
  if (!lease) {
    await runtime.storage.delete(MATCH_CHANGE_ADMISSION_KEY)
    return { error: 'Season setup is in progress. Please try again shortly.' }
  }
  const [match] = await runtime.db.select().from(matches).where(eq(matches.id, pending.before.match.id)).limit(1)
  const error = !match
    ? 'Match not found.'
    : await getSeasonMutationError(
        runtime.db,
        { ...match, status: pending.before.match.status },
        pending.input.action === 'scrap' && pending.before.match.status === 'active'
          ? 'unreported-cancellation'
          : 'correction',
        pending.acceptedAt,
        null,
        true,
      )
  if (error) {
    await releaseRatingMutation(runtime.db, leaseId)
    await runtime.storage.delete(MATCH_CHANGE_ADMISSION_KEY)
    return { error }
  }
  return { leaseId, acceptedAt: pending.acceptedAt }
}

export async function recoverMatchChangeAdmission(runtime: Runtime): Promise<void> {
  const intent = await runtime.storage.get<{ leaseId: string }>(MATCH_CHANGE_ADMISSION_KEY)
  if (!intent) return
  const state = await runtime.storage.get<MatchChangesState>(MATCH_CHANGES_KEY)
  if (state?.pending?.admission?.leaseId !== intent.leaseId) await releaseRatingMutation(runtime.db, intent.leaseId)
  await runtime.storage.delete(MATCH_CHANGE_ADMISSION_KEY)
}

async function applyChange(runtime: Runtime, p: PendingMatchChange): Promise<{ error: string } | void> {
  const { db, kv } = runtime
  const id = p.before.match.id
  const options: MatchSessionLifecycleOptions = {
    ...runtime.options,
    withinSession: true,
    admittedAt: p.admission!.acceptedAt,
    effectReceipt: {
      isApplied: async () => {
        const [row] = await db
          .select({ at: matchChangeAudit.effectsAppliedAt })
          .from(matchChangeAudit)
          .where(and(eq(matchChangeAudit.matchId, id), eq(matchChangeAudit.revision, p.revision)))
          .limit(1)
        return row?.at != null
      },
      queries: [
        db
          .update(matchChangeAudit)
          .set({ effectsAppliedAt: p.acceptedAt })
          .where(and(eq(matchChangeAudit.matchId, id), eq(matchChangeAudit.revision, p.revision))),
      ],
    },
  }
  const [current] = await db.select().from(matches).where(eq(matches.id, id)).limit(1)
  const rows = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
  const same = (a: ParticipantRow[], b: ParticipantRow[]) =>
    JSON.stringify(a.map(r => [r.playerId, r.civId, r.team, r.placement]).sort()) ===
    JSON.stringify(b.map(r => [r.playerId, r.civId, r.team, r.placement]).sort())
  if (!current) return { error: 'Match not found.' }
  if (p.input.action !== 'leaders' && !same(rows, p.before.participants) && !same(rows, p.after.participants))
    return { error: 'The saved match no longer matches the accepted change. Moderator review is required.' }
  if (
    p.input.action === 'substitute' &&
    current.status === 'completed' &&
    same(rows, p.after.participants) &&
    current.draftData === p.before.match.draftData &&
    current.draftData !== p.after.match.draftData
  ) {
    const context = getStoredGameModeContext(current.gameMode, current.draftData)
    if (context?.ranked && current.seasonId && (await usesIsolatedSeasonRatings(db, current.seasonId)))
      return { error: 'The saved season substitution needs moderator review.' }
    const draft = getDraftStateFromDraftData(p.after.match.draftData)
    if (!draft) return { error: 'The accepted substitute draft is missing.' }
    const bans = buildMatchBanRowsFromDraftState(draft)
    await runAtomicSeasonBatch(db, [
      seasonSourceGuard(
        db,
        sql`EXISTS(SELECT 1 FROM ${matches} WHERE id = ${id} AND status = 'completed' AND draft_data IS ${current.draftData})`,
      ),
      db.delete(matchBans).where(eq(matchBans.matchId, id)),
      ...bans.map(row => db.insert(matchBans).values(row)),
      db.update(matches).set({ draftData: p.after.match.draftData }).where(eq(matches.id, id)),
    ])
    current.draftData = p.after.match.draftData
  }
  if (p.input.action === 'leaders') {
    for (const [playerId, leaderId] of Object.entries(p.input.leaderAssignments)) {
      if (rows.find(row => row.playerId === playerId)?.civId === leaderId) continue
      const result = await correctMatchLeadersByModerator(
        db,
        {
          matchId: id,
          playerId,
          leaderId,
          correctedAt: p.acceptedAt,
        },
        options,
      )
      if ('error' in result) return result
    }
    return
  }
  if (p.input.action === 'substitute' && p.before.match.status === 'active') {
    const result = await substituteMatchPlayerByModerator(
      db,
      kv,
      { matchId: id, playerId: p.input.playerId, subPlayer: p.incoming!, correctedAt: p.acceptedAt },
      options,
    )
    if ('error' in result) return result
    return
  }
  if (p.input.action === 'scrap') {
    const result = await cancelMatchByModerator(
      db,
      kv,
      { matchId: id, cancelledAt: p.acceptedAt, actorId: p.input.actorId, reason: p.input.reason },
      options,
    )
    if ('error' in result) return result
    return
  }
  if (
    current.status === p.after.match.status &&
    same(rows, p.after.participants) &&
    (p.input.action !== 'substitute' || current.draftData === p.after.match.draftData)
  ) {
    // Season corrections commit roster, placements, and RP in one guarded batch, so there is nothing to repair.
    return
  }
  const result =
    p.input.action === 'result'
      ? await resolveMatchByModerator(
          db,
          kv,
          { matchId: id, placements: p.input.placements, resolvedAt: p.acceptedAt },
          options,
        )
      : await substituteMatchPlayerByModerator(
          db,
          kv,
          { matchId: id, playerId: p.input.playerId, subPlayer: p.incoming!, correctedAt: p.acceptedAt },
          options,
        )
  if ('error' in result) return result
}

async function repairReadModels(runtime: Runtime, p: PendingMatchChange): Promise<void> {
  if (p.before.match.status !== 'completed' && p.after.match.status !== 'completed') return
  const { db, kv } = runtime
  const id = p.before.match.id
  await reconcileCivLeaderboardMatchContribution(db, id)
  await reconcilePlayerCivStatMatchContribution(db, id)
  const context = getStoredGameModeContext(p.after.match.gameMode, p.after.match.draftData)
  if (context) await markResultLeaderboardsChanged(db, kv, `match-change:${id}:${p.revision}`, context)
  runtime.deliverRanks?.()
}

async function projectAudit(db: Database, p: PendingMatchChange): Promise<void> {
  await db
    .insert(matchChangeAudit)
    .values({
      matchId: p.before.match.id,
      revision: p.revision,
      requestId: p.requestId,
      actorId: p.input.actorId,
      authority: p.authority,
      action: p.input.action,
      reason: p.input.reason,
      acceptedAt: p.acceptedAt,
      before: JSON.stringify(p.before),
      after: JSON.stringify(p.after),
    })
    .onConflictDoNothing()
}

export async function notifyInitialMatchResult(
  db: Database,
  matchId: string,
  actorId: string | null,
  at: number,
  moderation?: { reason: string },
): Promise<void> {
  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1)
  if (!match || match.status !== 'completed') return
  const rows = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
  const participants = await hydrateParticipantRowsForRatingEvents(db, match, rows)
  const rpRevisions = await readRPRevisions(
    db,
    match,
    participants.map(row => row.playerId),
  )
  await runAtomicSeasonBatch(db, [
    db
      .insert(matchChangeAudit)
      .values({
        matchId,
        revision: 0,
        requestId: 'initial-report',
        actorId,
        authority: moderation ? 'moderator' : 'participant',
        action: 'report',
        reason: moderation?.reason ?? 'Result reported.',
        acceptedAt: at,
        before: JSON.stringify(moderation ? null : { status: 'active' }),
        after: JSON.stringify({ match, participants, resultRevision: 0, rpRevisions }),
        appliedAt: at,
      })
      .onConflictDoNothing(),
    ...notificationQueries(
      db,
      participants.map(row => row.playerId),
      matchId,
      0,
      at,
    ),
  ])
}

export async function matchResultToken(match: MatchRow, participants: ParticipantRow[]): Promise<string> {
  const value = JSON.stringify([
    match.status,
    match.draftData,
    participants.map(row => [row.playerId, row.team, row.civId, row.placement]).sort(),
  ])
  return digestText(value)
}

async function digestText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function retainTerminalScrap(
  db: Database,
  command: { matchId: string; at: number; actorId?: string | null; reason?: string },
  revision: number,
): Promise<void> {
  const [match] = await db.select().from(matches).where(eq(matches.id, command.matchId)).limit(1)
  if (!match) return
  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, match.id))
  await runAtomicSeasonBatch(db, [
    db
      .insert(matchChangeAudit)
      .values({
        matchId: match.id,
        revision,
        requestId: 'terminal-scrap',
        actorId: command.actorId ?? null,
        authority: command.actorId ? 'host-or-moderator' : 'maintenance',
        action: 'scrap',
        reason: command.reason ?? 'Match scrapped.',
        acceptedAt: command.at,
        before: JSON.stringify({ match, participants }),
        after: JSON.stringify({ match: { ...match, status: 'cancelled' }, participants }),
        appliedAt: command.at,
      })
      .onConflictDoNothing(),
    ...notificationQueries(
      db,
      participants.map(row => row.playerId),
      match.id,
      revision,
      command.at,
    ),
  ])
}

function notificationQueries(db: Database, playerIds: string[], matchId: string, revision: number, at: number) {
  return splitValuesForD1InsertLimit(
    [...new Set(playerIds)].map(playerId => ({ playerId, matchId, revision, createdAt: at })),
    5,
  ).map(rows => db.insert(matchChangeNotifications).values(rows).onConflictDoNothing())
}

function readRPRevisions(db: Database, match: MatchRow & { seasonId?: string | null }, playerIds: string[]) {
  const context = getStoredGameModeContext(match.gameMode, match.draftData)
  if (!match.seasonId || !context?.leaderboardMode || !playerIds.length) return Promise.resolve([])
  return db
    .select({
      playerId: seasonRatingStates.playerId,
      mode: seasonRatingStates.mode,
      revision: seasonRatingStates.revision,
    })
    .from(seasonRatingStates)
    .where(
      and(
        eq(seasonRatingStates.seasonId, match.seasonId),
        inArray(seasonRatingStates.playerId, playerIds),
        inArray(seasonRatingStates.mode, [context.leaderboardMode, 'global']),
      ),
    )
}
