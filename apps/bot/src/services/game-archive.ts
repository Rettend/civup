import type { SessionRecord } from '../session-runtime/session-record.ts'
import type { CivLobbyStore } from './civ-lobby.ts'
import type { PaceRow } from '@civup/analyzer/pace/benchmarks'
import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import type { GameCaptureContext, GameCaptureSlot, PublicGameAnalysis } from '@civup/session/game-archive'
import {
  selectPace,
  CIVUP_ANALYSIS_METRICS,
  CIVUP_REPORT_IMPORT_LIMITS,
  compactPostgameReport,
  PARTICIPANT_SUMMARY_VERSION,
  parsePostgameReport,
  summarizeParticipants,
} from '@civup/analyzer/postgame'
import { draftLeaderType } from '@civup/civ6-mod'
import { createDb } from '@civup/db'
import { compactPublicExternalGameAnalysis, compactPublicGameAnalysis } from '@civup/session/game-archive'
import { lobbyContext } from './civ-lobby.ts'
import {
  EXTERNAL_SOURCE_IS_SEPARATE,
  externalSourceIsSeparate,
  hasCanonicalArchiveBinding,
  loadExternalGame,
  publicExternalGameReport,
} from './external-game-archive.ts'
import {
  ArchiveError,
  archiveHash,
  archiveText,
  publicArchiveEventDetails,
  SELECTED_ANALYSIS_ORDER,
} from './game-archive-policy.ts'
import { mapSaveSlots } from './game-archive-slots.ts'
import { getCompletedAtFromDraftData } from './match/draft-data.ts'
import { ingestPaceSamples, startRankBands } from './pace-samples.ts'
import { refreshPlayerSummariesForMatch } from './player-summary/projection.ts'

export { ArchiveError, archiveHash, archiveText } from './game-archive-policy.ts'

// These bounds apply before the browser-safe parser, which is not a resource limiter. Workers send the
// compact report form, which keeps a 250-turn, 12-player game well under this size.
export const MAX_ARCHIVE_REPORT_BYTES = 4 * 1024 * 1024
export const ARCHIVE_PARSER_VERSION = 'postgame-v1'
export const ARCHIVE_LEASE_MS = 15 * 60_000
export const CAPTURE_CONTEXT_TTL_MS = 2 * 60_000
const RELINK_SLACK_MS = 5 * 60_000
const MAX_ANALYSIS_ATTEMPTS = 3
const MAX_TURNS = 1500
const MAX_EVENTS = CIVUP_REPORT_IMPORT_LIMITS.events

export type ArchiveSlot = GameCaptureSlot
export interface ArchiveAttempt {
  id: string
  session_id: string
  match_id: string
  ordinal: number
  current: number
  session_version: number
  settings_revision: number
  roster_hash: string
  settings_hash: string
  previous_attempt_id: string | null
  mapping_json: string
  approved_by: string
  command_key: string
  command_hash: string
  created_at: number
}
export interface ArchiveJob {
  match_status?: string | null
  id: string
  artifact_id: string
  parser_version: string
  generation: number
  state: string
  lease_token: string | null
  lease_until: number | null
  attempts: number
  attempt_id: string | null
  external_game_id: string | null
  upload_id: string
  contributed_by: string
  expected_sha256: string
  byte_length: number
  r2_key: string
  source_kind: string
}

export async function currentAttempt(db: D1Database, sessionId: string): Promise<ArchiveAttempt | null> {
  return db
    .prepare('SELECT * FROM game_attempts WHERE session_id = ? AND current = 1')
    .bind(sessionId)
    .first<ArchiveAttempt>()
}

async function recordHashes(record: SessionRecord) {
  return {
    roster: await archiveHash(JSON.stringify(record.roster.slots)),
    settings: await archiveHash(JSON.stringify(record.config)),
  }
}

const linkedAutomatically = (attempt: ArchiveAttempt) => attempt.command_key.startsWith('automatic:')

/** The leaders the host's app saw in the seats it confirmed, when it saw all of them. */
function seenByHost(attempt: ArchiveAttempt) {
  return !linkedAutomatically(attempt) && (JSON.parse(attempt.mapping_json) as ArchiveSlot[]).every(slot => slot.leader)
}

/** A confirmation with leaders picks out its game by itself, so it keeps the earlier turns. */
async function linkStart(db: D1Database, attempt: ArchiveAttempt): Promise<number> {
  if (attempt.ordinal === 1) return 0
  if (!seenByHost(attempt)) return attempt.created_at
  const previous = await db
    .prepare('SELECT * FROM game_attempts WHERE id=?')
    .bind(attempt.previous_attempt_id)
    .first<ArchiveAttempt>()
  return previous ? linkStart(db, previous) : attempt.created_at
}

/** Read only under SessionDO serialization, using server-resolved identity, never URL/body player IDs. */
export async function gameCaptureContext(
  db: D1Database,
  record: SessionRecord | null,
  playerId: string,
  accountId: string | null,
  now = Date.now(),
  automatic = false,
): Promise<GameCaptureContext> {
  if (!record) throw new ArchiveError('Match not found.', 404)
  if (!record.roster.slots.includes(playerId)) throw new ArchiveError('Only a match player can record this game.', 403)
  const base = {
    schemaVersion: 1 as const,
    accountId,
    playerId,
    sessionId: record.id,
    sessionVersion: record.version,
    expiresAt: now + CAPTURE_CONTEXT_TTL_MS,
  }
  if (record.phase === 'cancelled') return { ...base, status: 'unavailable', reason: 'closed' }
  if (!record.matchId || !['active', 'reported'].includes(record.phase))
    return { ...base, status: 'unavailable', reason: 'not-started' }
  const match = await db
    .prepare('SELECT status,draft_data,completed_at FROM matches WHERE id=?')
    .bind(record.matchId)
    .first<{ status: string; draft_data: string | null; completed_at: number | null }>()
  if (!match || !['active', 'completed'].includes(match.status))
    return { ...base, status: 'unavailable', reason: 'closed' }
  const participants = (
    await db
      .prepare('SELECT player_id,team,civ_id FROM match_participants WHERE match_id=?')
      .bind(record.matchId)
      .all<{ player_id: string; team: number | null; civ_id: string | null }>()
  ).results
  if (!participants.some(player => player.player_id === playerId))
    throw new ArchiveError('Only a match player can record this game.', 403)
  if (record.phase === 'reported' && match.status !== 'completed')
    return { ...base, status: 'unavailable', reason: 'match-changing' }
  const attempt = await currentAttempt(db, record.id)
  const draftCompletedAt = getCompletedAtFromDraftData(match.draft_data)
  const window =
    draftCompletedAt && draftCompletedAt > 0
      ? { after: draftCompletedAt, before: match.status === 'completed' ? match.completed_at : null }
      : undefined
  const awaiting = (reason: 'not-confirmed' | 'players-changed' | 'settings-changed'): GameCaptureContext =>
    match.status === 'active' || (automatic && !attempt && window?.before != null)
      ? { ...base, status: 'awaiting-host', reason, currentAttemptId: attempt?.id ?? null, saveWindow: window }
      : { ...base, status: 'unavailable', reason: 'mapping-changed' }
  if (!attempt || attempt.match_id !== record.matchId) return awaiting('not-confirmed')
  const hashes = await recordHashes(record)
  const slots = JSON.parse(attempt.mapping_json) as ArchiveSlot[]
  if (
    attempt.roster_hash !== hashes.roster ||
    slots.length !== participants.length ||
    !slots.every(slot => participants.some(player => player.player_id === slot.playerId && player.team === slot.team))
  )
    return awaiting('players-changed')
  if (attempt.settings_hash !== hashes.settings) return awaiting('settings-changed')
  const drafted = linkedAutomatically(attempt)
  const seen = seenByHost(attempt)
  return {
    ...base,
    status: 'associated',
    matchId: attempt.match_id,
    attemptId: attempt.id,
    revision: attempt.session_version,
    settingsRevision: attempt.settings_revision,
    phase: match.status === 'completed' ? 'reported' : 'active',
    slots: slots.map(({ leader, ...slot }) => {
      const civ = participants.find(player => player.player_id === slot.playerId)?.civ_id
      return { ...slot, leader: drafted ? (civ && draftLeaderType(civ)) || undefined : seen ? leader : undefined }
    }),
    settings: record.config.gameSettings ?? null,
    publication: 'public-after-match',
    saveWindow: window && { ...window, after: Math.max(window.after, await linkStart(db, attempt)) },
  }
}

async function insertArchiveAttempt(
  db: D1Database,
  record: SessionRecord,
  actor: string,
  current: ArchiveAttempt | null,
  hashes: Awaited<ReturnType<typeof recordHashes>>,
  mapping: ArchiveSlot[],
  commandKey: string,
  commandHash: string,
  firstAutomatic = false,
  createdAt = Date.now(),
) {
  const insert = db
    .prepare(
      `INSERT INTO game_attempts (id,session_id,match_id,ordinal,previous_attempt_id,current,session_version,settings_revision,roster_hash,settings_hash,mapping_json,approved_by,command_key,command_hash,created_at) VALUES (?,?,?,?,?,1,?,?,?,?,?,?,?,?,?)${firstAutomatic ? ' ON CONFLICT DO NOTHING' : ''}`,
    )
    .bind(
      crypto.randomUUID(),
      record.id,
      record.matchId,
      (current?.ordinal ?? 0) + 1,
      current?.id ?? null,
      record.version,
      record.config.gameSettings?.revision ?? 0,
      hashes.roster,
      hashes.settings,
      JSON.stringify(mapping),
      actor,
      commandKey,
      commandHash,
      createdAt,
    )
  if (current) {
    await db.batch([
      db.prepare('UPDATE game_attempts SET current = 0 WHERE session_id = ? AND current = 1').bind(record.id),
      insert,
    ])
  } else {
    await insert.run()
  }
}

// Called only inside SessionDO's existing serialized command queue. Client actor fields
// are never forwarded here; the HTTP route supplies the authenticated canonical player.
export async function gameArchiveCommand(
  db: D1Database,
  record: SessionRecord | null,
  actor: string,
  input: Record<string, unknown>,
  civLobby?: CivLobbyStore,
) {
  if (input.type === 'lobby-context') return lobbyContext(db, record, actor, input.accountId, civLobby)
  if (input.type === 'lobby-change') return lobbyContext(db, record, actor, input.accountId, civLobby, input)
  if (input.type === 'capture-context') {
    return gameCaptureContext(
      db,
      record,
      actor,
      typeof input.accountId === 'string' ? input.accountId : null,
      Date.now(),
      input.automatic === true,
    )
  }
  if (!record?.matchId) throw new ArchiveError('Match not found.', 404)
  if (!['active', 'reported'].includes(record.phase))
    throw new ArchiveError('Record saves after the draft has finished.', 409)
  const hashes = await recordHashes(record)
  const current = await currentAttempt(db, record.id)
  if (input.type === 'automatic-attempt') {
    const accountId = typeof input.accountId === 'string' ? input.accountId : null
    const now = Date.now()
    const context = await gameCaptureContext(db, record, actor, accountId, now, true)
    if (context.status === 'unavailable') return context
    // A rehost can seat the leaders differently. Only a link made here is replaced here.
    const previous =
      context.status === 'associated' && context.phase === 'active' && current && linkedAutomatically(current)
        ? current
        : null
    if (!previous && (current || context.status !== 'awaiting-host' || context.reason !== 'not-confirmed'))
      return context
    if (input.expectedVersion !== record.version || !context.saveWindow) return context
    const savedAt = input.savedAt
    if (
      typeof savedAt !== 'number' ||
      !Number.isSafeInteger(savedAt) ||
      // Saves older than the one that made the link, kept by the slack below, must not undo it.
      savedAt <=
        (previous
          ? Math.max(previous.created_at, Number(previous.command_key.split(':')[1]) || 0)
          : context.saveWindow.after) ||
      savedAt > Math.min(context.saveWindow.before ?? now, now)
    )
      return context
    const participants = (
      await db
        .prepare('SELECT player_id,team,civ_id FROM match_participants WHERE match_id=?')
        .bind(record.matchId)
        .all<{ player_id: string; team: number | null; civ_id: string | null }>()
    ).results
    const roster = new Set(record.roster.slots.filter(id => id != null))
    const participantIds = new Set(participants.map(player => player.player_id))
    if (
      participants.length !== roster.size ||
      participantIds.size !== roster.size ||
      !participants.every(player => roster.has(player.player_id))
    )
      return context
    const mapping = mapSaveSlots(participants, input.slots)
    if (!mapping || JSON.stringify(mapping) === previous?.mapping_json) return context
    // Host confirmation can replace any attempt using the existing workflow.
    const commandKey = `automatic:${savedAt}:${crypto.randomUUID()}`
    await insertArchiveAttempt(
      db,
      record,
      actor,
      previous,
      hashes,
      mapping,
      commandKey,
      await archiveHash(commandKey),
      !previous,
      // Players write their first save of a new game at slightly different times.
      previous ? Math.max(previous.created_at, savedAt - RELINK_SLACK_MS) : undefined,
    )
    return gameCaptureContext(db, record, actor, accountId)
  }
  if (input.type === 'approve-attempt') {
    if (record.phase !== 'active')
      throw new ArchiveError('This match has finished. You cannot start another game recording for it.', 409)
    if (actor !== record.hostId) throw new ArchiveError('Only the host can confirm the game players.', 403)
    const match = await db
      .prepare('SELECT status FROM matches WHERE id=?')
      .bind(record.matchId)
      .first<{ status: string }>()
    if (match?.status !== 'active')
      throw new ArchiveError('This match is no longer accepting new game recordings.', 409)
    if (!archiveText(input.commandKey)) throw new ArchiveError('Could not confirm the game players.')
    const commandHash = await archiveHash(
      JSON.stringify({
        expectedVersion: input.expectedVersion,
        previousAttemptId: input.previousAttemptId ?? null,
        slots: input.slots,
      }),
    )
    const previous = await db
      .prepare('SELECT * FROM game_attempts WHERE session_id = ? AND command_key = ?')
      .bind(record.id, input.commandKey)
      .first<ArchiveAttempt>()
    if (previous) {
      if (
        previous.command_hash !== commandHash ||
        !previous.current ||
        previous.roster_hash !== hashes.roster ||
        previous.settings_hash !== hashes.settings
      )
        throw new ArchiveError('The game players changed. Confirm the current player list.', 409)
      return { attempt: previous, idempotent: true }
    }
    if (input.expectedVersion !== record.version)
      throw new ArchiveError('The lobby changed. Check it and confirm the players again.', 409)
    if ((input.previousAttemptId ?? null) !== (current?.id ?? null))
      throw new ArchiveError('The game changed. Check the current game before continuing.', 409)
    const slots = input.slots
    const roster = record.roster.slots.filter((id): id is string => id !== null)
    if (!Array.isArray(slots) || slots.length !== roster.length || slots.length < 2 || slots.length > 12)
      throw new ArchiveError('Choose a game slot for every player.')
    const participants = (
      await db
        .prepare('SELECT player_id, team FROM match_participants WHERE match_id = ?')
        .bind(record.matchId)
        .all<{ player_id: string; team: number | null }>()
    ).results
    const mapping: ArchiveSlot[] = slots
      .map(value => {
        const item = value as Record<string, unknown> | null
        if (
          !item ||
          !Number.isSafeInteger(item.slot) ||
          Number(item.slot) < 0 ||
          Number(item.slot) > 61 ||
          typeof item.playerId !== 'string' ||
          !roster.includes(item.playerId) ||
          (item.leader !== undefined &&
            (typeof item.leader !== 'string' || !/^LEADER_[A-Z0-9_]{1,121}$/.test(item.leader)))
        )
          throw new ArchiveError('Choose a game slot for every player.')
        const participant = participants.find(player => player.player_id === item.playerId)
        if (!participant) throw new ArchiveError('The match players changed. Check the player list.', 409)
        const leader = item.leader as string | undefined
        return { slot: item.slot as number, playerId: item.playerId, team: participant.team, ...(leader && { leader }) }
      })
      .sort((a, b) => a.slot - b.slot)
    if (
      new Set(mapping.map(item => item.slot)).size !== mapping.length ||
      new Set(mapping.map(item => item.playerId)).size !== mapping.length ||
      participants.length !== mapping.length
    )
      throw new ArchiveError('Choose a different game slot for each player.')
    await insertArchiveAttempt(db, record, actor, current, hashes, mapping, input.commandKey, commandHash)
    return { attempt: await currentAttempt(db, record.id) }
  }
  if (!current || input.attemptId !== current.id)
    throw new ArchiveError('This recording belongs to an earlier game. Choose the current game.', 409)
  if (!record.roster.slots.includes(actor)) throw new ArchiveError('Only a match player can contribute saves.', 403)
  if (
    input.expectedVersion !== record.version ||
    current.roster_hash !== hashes.roster ||
    current.settings_hash !== hashes.settings
  )
    throw new ArchiveError('The lobby changed. Ask the host to confirm the game players again.', 409)
  const participants = (
    await db
      .prepare('SELECT player_id,team FROM match_participants WHERE match_id=?')
      .bind(record.matchId)
      .all<{ player_id: string; team: number | null }>()
  ).results
  if (!participants.some(player => player.player_id === actor))
    throw new ArchiveError('Only a match player can contribute saves.', 403)
  const mapping = JSON.parse(current.mapping_json) as ArchiveSlot[]
  if (
    participants.length !== mapping.length ||
    !mapping.every(slot => participants.some(player => player.player_id === slot.playerId && player.team === slot.team))
  )
    throw new ArchiveError('The match players changed. Ask the host to confirm the game players again.', 409)
  if (
    input.type !== 'register-upload' ||
    !archiveText(input.uploadId) ||
    typeof input.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.sha256) ||
    !archiveText(input.captureVersion)
  )
    throw new ArchiveError('Choose a completed recording to upload.')
  const upload = await db
    .prepare('SELECT * FROM autosave_uploads WHERE id = ?')
    .bind(input.uploadId)
    .first<{ uploader_user_id: string; status: string; file_size_bytes: number; uploaded_at: number }>()
  // Register BEFORE completion: legacy files cannot be opted into publication accidentally.
  if (!upload || upload.uploader_user_id !== actor) throw new ArchiveError('Choose your own saved-game upload.', 403)
  const existing = await db
    .prepare('SELECT id, attempt_id, expected_sha256, capture_version FROM game_artifacts WHERE upload_id = ?')
    .bind(input.uploadId)
    .first<{ id: string; attempt_id: string | null; expected_sha256: string; capture_version: string }>()
  if (existing) {
    if (
      existing.attempt_id !== current.id ||
      existing.expected_sha256 !== input.sha256 ||
      existing.capture_version !== input.captureVersion
    )
      throw new ArchiveError('That upload is already linked to another recording.', 409)
    return { artifactId: existing.id, idempotent: true }
  }
  if (upload.status !== 'pending_upload' || upload.uploaded_at < current.created_at)
    throw new ArchiveError('Start a new upload to contribute saves to this game.', 409)
  const id = crypto.randomUUID()
  await db
    .prepare(
      `INSERT INTO game_artifacts (id,attempt_id,upload_id,contributed_by,expected_sha256,byte_length,source_kind,capture_version,created_at) SELECT ?,?,u.id,u.uploader_user_id,?,u.file_size_bytes,'autosave-zip',?,? FROM autosave_uploads u WHERE u.id=? AND u.uploader_user_id=? AND u.status='pending_upload' AND u.uploaded_at>=? ON CONFLICT(upload_id) DO NOTHING`,
    )
    .bind(id, current.id, input.sha256, input.captureVersion, Date.now(), input.uploadId, actor, current.created_at)
    .run()
  const stored = await db
    .prepare('SELECT id, attempt_id, expected_sha256, capture_version FROM game_artifacts WHERE upload_id = ?')
    .bind(input.uploadId)
    .first<{ id: string; attempt_id: string | null; expected_sha256: string; capture_version: string }>()
  if (!stored) throw new ArchiveError('Start a new upload to contribute saves to this game.', 409)
  if (
    stored.attempt_id !== current.id ||
    stored.expected_sha256 !== input.sha256 ||
    stored.capture_version !== input.captureVersion
  )
    throw new ArchiveError('That upload is already linked to another recording.', 409)
  if (stored.id !== id) return { artifactId: stored.id, idempotent: true }
  return {
    artifactId: id,
    publication: 'public-after-match',
    message: 'Uploading contributes this game and its saves to the public archive after the match.',
  }
}

export async function enqueueArchiveJob(db: D1Database, artifactId: string, actor: string, reparse = false) {
  const artifact = await db
    .prepare(
      `SELECT a.*, u.status AS upload_status, t.current FROM game_artifacts a JOIN autosave_uploads u ON u.id=a.upload_id LEFT JOIN game_attempts t ON t.id=a.attempt_id LEFT JOIN matches m ON m.id=t.match_id LEFT JOIN external_games x ON x.id=a.external_game_id WHERE a.id=? AND ((a.attempt_id IS NOT NULL AND m.status IN ('active','completed')) OR (a.external_game_id IS NOT NULL AND x.completion_kind='uploader-attested' AND ${EXTERNAL_SOURCE_IS_SEPARATE}))`,
    )
    .bind(artifactId)
    .first<{ contributed_by: string; upload_status: string; current: number | null; attempt_id: string | null }>()
  if (!artifact || artifact.contributed_by !== actor) throw new ArchiveError('Recording not found.', 404)
  if (artifact.attempt_id && !artifact.current)
    throw new ArchiveError('This recording belongs to an earlier game.', 409)
  if (artifact.upload_status !== 'uploaded')
    throw new ArchiveError('Finish uploading the saves before starting analysis.', 409)
  const id = crypto.randomUUID()
  await db.batch([
    db
      .prepare(
        `INSERT INTO game_analysis_jobs (id,artifact_id,parser_version,created_at) VALUES (?,?,?,?) ON CONFLICT(artifact_id,parser_version) DO NOTHING`,
      )
      .bind(id, artifactId, ARCHIVE_PARSER_VERSION, Date.now()),
    db.prepare(`UPDATE game_artifacts SET state='queued' WHERE id=? AND state='uploading'`).bind(artifactId),
    ...(reparse
      ? [
          db
            .prepare(
              `UPDATE game_analysis_jobs SET state='pending',generation=generation+1,attempts=0,lease_token=NULL,lease_until=NULL,retry_at=0,failure_code=NULL WHERE artifact_id=? AND parser_version=? AND state IN ('completed','failed')`,
            )
            .bind(artifactId, ARCHIVE_PARSER_VERSION),
        ]
      : []),
  ])
  return db
    .prepare(
      'SELECT id,state,generation,attempts,failure_code FROM game_analysis_jobs WHERE artifact_id=? AND parser_version=?',
    )
    .bind(artifactId, ARCHIVE_PARSER_VERSION)
    .first()
}

const jobJoin = `SELECT j.*, a.attempt_id, a.external_game_id, a.upload_id, a.contributed_by, a.expected_sha256, a.byte_length, a.source_kind, u.r2_key, m.status AS match_status FROM game_analysis_jobs j JOIN game_artifacts a ON a.id=j.artifact_id JOIN autosave_uploads u ON u.id=a.upload_id LEFT JOIN game_attempts t ON t.id=a.attempt_id LEFT JOIN matches m ON m.id=t.match_id`

/** Queue one completed, registered upload; without an upload ID, recover the oldest missing job. */
export async function enqueueCompletedUploadAnalysis(db: D1Database, uploadId?: string): Promise<void> {
  const uploadFilter = uploadId === undefined ? '' : ' AND a.upload_id=?'
  const uploadParams = uploadId === undefined ? [] : [uploadId]
  await db.batch([
    db
      .prepare(`
      INSERT INTO game_analysis_jobs (id, artifact_id, parser_version, created_at)
      SELECT lower(hex(randomblob(16))), a.id, ?, u.uploaded_at
      FROM game_artifacts a
      JOIN autosave_uploads u ON u.id=a.upload_id
      WHERE a.state='uploading' AND u.status='uploaded'${uploadFilter}
        AND NOT EXISTS (SELECT 1 FROM game_analysis_jobs j WHERE j.artifact_id=a.id AND j.parser_version=?)
      ORDER BY a.created_at, a.id LIMIT 1
      ON CONFLICT(artifact_id, parser_version) DO NOTHING
    `)
      .bind(ARCHIVE_PARSER_VERSION, ...uploadParams, ARCHIVE_PARSER_VERSION),
    db
      .prepare(`
      UPDATE game_artifacts AS a SET state='queued'
      WHERE a.state='uploading'${uploadFilter}
        AND EXISTS (SELECT 1 FROM game_analysis_jobs j WHERE j.artifact_id=a.id AND j.parser_version=?)
    `)
      .bind(...uploadParams, ARCHIVE_PARSER_VERSION),
  ])
}

export async function claimArchiveJob(db: D1Database, now = Date.now()): Promise<ArchiveJob | null> {
  await enqueueCompletedUploadAnalysis(db).catch(error => {
    console.warn('[game-archive] could not recover missing analysis jobs', error)
  })
  await db
    .prepare(
      `UPDATE game_analysis_jobs SET state='failed',lease_until=NULL,failure_code='canonical-recording' WHERE state IN ('pending','running') AND artifact_id IN (SELECT a.id FROM game_artifacts a WHERE a.external_game_id IS NOT NULL AND NOT (${EXTERNAL_SOURCE_IS_SEPARATE}))`,
    )
    .bind()
    .run()
  // A crashed processor also consumes an attempt. Exhausted leases fail durably
  // rather than being reclaimed forever; explicit reparse starts a new generation.
  await db
    .prepare(
      `UPDATE game_analysis_jobs SET state='failed',lease_until=NULL,failure_code='processing-interrupted' WHERE parser_version=? AND state IN ('pending','running') AND attempts>=? AND (state='pending' OR lease_until<=?)`,
    )
    .bind(ARCHIVE_PARSER_VERSION, MAX_ANALYSIS_ATTEMPTS, now)
    .run()
  const token = crypto.randomUUID()
  const claimed = await db
    .prepare(
      `UPDATE game_analysis_jobs SET state='running',lease_token=?,lease_until=?,attempts=attempts+1,failure_code=NULL WHERE id=(SELECT j.id FROM game_analysis_jobs j JOIN game_artifacts a ON a.id=j.artifact_id JOIN autosave_uploads u ON u.id=a.upload_id LEFT JOIN game_attempts t ON t.id=a.attempt_id LEFT JOIN matches m ON m.id=t.match_id LEFT JOIN external_games x ON x.id=a.external_game_id WHERE ((a.attempt_id IS NOT NULL AND t.current=1 AND m.status IN ('active','completed')) OR (a.external_game_id IS NOT NULL AND x.completion_kind='uploader-attested' AND ${EXTERNAL_SOURCE_IS_SEPARATE})) AND u.status='uploaded' AND j.parser_version=? AND j.attempts<? AND ((j.state='pending' AND j.retry_at<=?) OR (j.state='running' AND j.lease_until<=?)) ORDER BY j.created_at,j.id LIMIT 1) RETURNING id`,
    )
    .bind(token, now + ARCHIVE_LEASE_MS, ARCHIVE_PARSER_VERSION, MAX_ANALYSIS_ATTEMPTS, now, now)
    .first<{ id: string }>()
  return claimed ? db.prepare(`${jobJoin} WHERE j.id=?`).bind(claimed.id).first<ArchiveJob>() : null
}

export async function leasedArchiveJob(
  db: D1Database,
  id: string,
  token: unknown,
  generation: unknown,
  now = Date.now(),
) {
  const job = await db
    .prepare(`${jobJoin} WHERE j.id=? AND j.state='running' AND j.lease_token=? AND j.generation=? AND j.lease_until>?`)
    .bind(id, typeof token === 'string' ? token : '', typeof generation === 'number' ? generation : -1, now)
    .first<ArchiveJob>()
  if (!job) throw new ArchiveError('This analysis task has changed. Claim it again.', 409)
  return job
}

export async function failArchiveJob(db: D1Database, job: ArchiveJob, retry: boolean, verifiedSha256?: unknown) {
  const canonicalConflict = Boolean(
    job.external_game_id &&
    (await hasCanonicalArchiveBinding(db, job.upload_id, job.expected_sha256, job.contributed_by)),
  )
  const verified = !canonicalConflict && verifiedSha256 === job.expected_sha256
  await db.batch([
    db
      .prepare(
        `UPDATE game_analysis_jobs SET state=?,lease_until=NULL,retry_at=?,failure_code=? WHERE id=? AND lease_token=? AND generation=? AND state='running'`,
      )
      .bind(
        !canonicalConflict && retry && job.attempts < MAX_ANALYSIS_ATTEMPTS ? 'pending' : 'failed',
        Date.now() + 60_000,
        canonicalConflict ? 'canonical-recording' : 'parse-failed',
        job.id,
        job.lease_token,
        job.generation,
      ),
    db
      .prepare(
        `UPDATE game_artifacts SET state=CASE WHEN ?=1 OR state='verified' THEN 'verified' ELSE 'failed' END,verified_sha256=COALESCE(?,verified_sha256) WHERE id=? AND (attempt_id IS NOT NULL OR ${externalSourceIsSeparate('game_artifacts.expected_sha256', 'game_artifacts.contributed_by')}) AND EXISTS (SELECT 1 FROM game_analysis_jobs WHERE id=? AND lease_token=? AND generation=? AND state IN ('pending','failed')) AND NOT EXISTS (SELECT 1 FROM game_analysis_jobs WHERE artifact_id=? AND state='completed')`,
      )
      .bind(
        verified ? 1 : 0,
        verified ? job.expected_sha256 : null,
        job.artifact_id,
        job.id,
        job.lease_token,
        job.generation,
        job.artifact_id,
      ),
  ])
}

export function boundedPostgameReport(value: unknown): CivupPostgameReport {
  // Count the entire tree first, including untrusted detail fields, before parser work.
  let nodes = 0
  function visit(node: unknown, depth: number): void {
    if (++nodes > 2_000_000 || depth > 20) throw new ArchiveError('This analysis report is too large.', 413)
    if (typeof node === 'string' && node.length > 2048)
      throw new ArchiveError('This analysis report is too large.', 413)
    if (node && typeof node === 'object') for (const child of Object.values(node)) visit(child, depth + 1)
  }
  visit(value, 0)
  const raw = value as { events?: unknown }
  const events = Array.isArray(raw?.events) ? raw.events : (raw?.events as { rows?: unknown } | undefined)?.rows
  if (Array.isArray(events) && events.length > MAX_EVENTS)
    throw new ArchiveError('This analysis report is too large.', 413)
  let report: CivupPostgameReport
  try {
    report = parsePostgameReport(value, { ignoreUnknownFields: true })
  } catch {
    throw new ArchiveError('Choose a supported CivUp analysis report.')
  }
  if (
    report.players.length > 64 ||
    report.teams.length > 64 ||
    report.coverage.turns.length > MAX_TURNS ||
    report.events.length > MAX_EVENTS ||
    report.captures.length > 2000 ||
    report.players.some(player => player.turns.length > MAX_TURNS || player.identities.length > 32) ||
    report.coverage.turns.some(turn => turn > 10_000)
  )
    throw new ArchiveError('This analysis report is too large.', 413)
  return report
}

function publicTurns(report: CivupPostgameReport, slots: Set<number>) {
  const logged = new Map(report.pace?.players.map(p => [p.slot, new Map(p.log.map(r => [r.turn, r.metrics]))]))
  const incomplete = new Set<number>()
  for (const player of report.players) {
    if (!slots.has(player.slot)) continue
    for (const point of player.turns)
      if (point.values.science != null && !logged.get(player.slot)?.has(point.turn)) incomplete.add(point.turn)
  }
  return (slot: number) =>
    (report.players.find(p => p.slot === slot)?.turns ?? []).map(({ turn, coverage, values }) => {
      const row = logged.get(slot)?.get(turn)
      if (!row || incomplete.has(turn) || (coverage !== 'observed' && coverage !== 'partial'))
        return { turn, coverage, values }
      const result = { ...values }
      for (const key of ['production', 'science', 'culture', 'food', 'population', 'cities'] as const)
        result[key] = row[key] ?? result[key]
      result.faithIncome = row.faith ?? result.faithIncome
      return { turn, coverage, values: result }
    })
}

/** Private until publicArchiveAttempt verifies completion and the current player mapping at read time. */
export async function buildStoredArchiveReport(
  db: D1Database,
  report: CivupPostgameReport,
  attempt: ArchiveAttempt,
): Promise<PublicGameAnalysis> {
  const ranks = await startRankBands(db, attempt.match_id)
  const mapping = JSON.parse(attempt.mapping_json) as ArchiveSlot[]
  const bySlot = new Map(mapping.map(item => [item.slot, item]))
  const turns = publicTurns(report, new Set(bySlot.keys()))
  const players = mapping.map(item => ({
    slot: item.slot,
    playerId: item.playerId,
    team: item.team,
    rankBand: ranks.get(item.playerId) ?? null,
    turns: turns(item.slot),
  }))
  const hasMetrics = players.some(player =>
    player.turns.some(point => Object.values(point.values).some(value => value !== null)),
  )
  return {
    schemaVersion: 1 as const,
    status: 'completed' as const,
    matchId: attempt.match_id,
    attemptId: attempt.id,
    settingsRevision: attempt.settings_revision,
    analysisVersion: report.analysisVersion,
    metrics: CIVUP_ANALYSIS_METRICS,
    coverage: {
      state: hasMetrics ? ('partial' as const) : ('unavailable' as const),
      wholeMatch: report.coverage.wholeMatch,
      turns: report.coverage.turns,
      gaps: report.coverage.gaps,
      failedCaptures: report.coverage.failed.length,
    },
    players,
    events: report.events
      .filter(event => bySlot.has(event.slot))
      .map(event => {
        const details: Record<string, number | boolean | string> = publicArchiveEventDetails(event.details)
        if (
          event.type === 'cityOwnerChanged' &&
          typeof event.details.name === 'string' &&
          event.details.name.length <= 128
        )
          details.name = event.details.name
        return {
          type: event.type,
          turn: event.turn,
          previousTurn: event.previousTurn,
          playerId: bySlot.get(event.slot)!.playerId,
          evidence: event.evidence,
          details,
        }
      }),
    goldTransfers:
      report.goldTransfers
        ?.filter(transfer => bySlot.has(transfer.from) && bySlot.has(transfer.to))
        .map(transfer => ({
          turn: transfer.turn,
          fromPlayerId: bySlot.get(transfer.from)!.playerId,
          toPlayerId: bySlot.get(transfer.to)!.playerId,
          amount: transfer.amount,
          duration: transfer.duration,
        })) ?? null,
    ...(report.pace && { pace: selectPace(report.pace, new Set(bySlot.keys())) }),
    ...(report.military && {
      military: {
        players: report.military.players
          .filter(p => bySlot.has(p.slot))
          .map(player =>
            Object.assign({}, player, { opponents: player.opponents.filter(other => bySlot.has(other.slot)) }),
          ),
      },
    }),
    ...(report.frontContacts && {
      frontContacts: report.frontContacts.filter(row => bySlot.has(row.slot) && bySlot.has(row.enemy)),
    }),
    ...(report.starts && { starts: report.starts.filter(start => bySlot.has(start.seat)) }),
    performance: { status: 'unavailable' as const, reason: 'not-calibrated' as const },
  }
}

export type PublicArchiveReport = PublicGameAnalysis

export async function completeArchiveJob(
  db: D1Database,
  bucket: R2Bucket,
  job: ArchiveJob,
  report: CivupPostgameReport,
  verifiedSha256: unknown,
  pace: readonly PaceRow[] = [],
) {
  if (
    verifiedSha256 !== job.expected_sha256 ||
    report.source.sha256 !== verifiedSha256 ||
    report.source.byteLength !== job.byte_length
  )
    throw new ArchiveError('The recording does not match the uploaded file.', 409)
  const attempt = job.attempt_id
    ? await db
        .prepare('SELECT * FROM game_attempts WHERE id=? AND current=1')
        .bind(job.attempt_id)
        .first<ArchiveAttempt>()
    : null
  if (job.attempt_id && !attempt) throw new ArchiveError('This recording belongs to an earlier game.', 409)
  const external = job.external_game_id ? await loadExternalGame(db, job.external_game_id) : null
  if (external && (await hasCanonicalArchiveBinding(db, job.upload_id, job.expected_sha256, job.contributed_by)))
    throw new ArchiveError('This recording is already linked to a CivUp match.', 409)
  if (!attempt && !external) throw new ArchiveError('Recording not found.', 404)
  // The local-unverified attempt ID and observed Steam identities are intentionally ignored.
  const output = attempt
    ? await buildStoredArchiveReport(db, report, attempt)
    : publicExternalGameReport(report, external!)
  const subjects = 'players' in output ? output.players : output.slots
  const observedTurnCount = new Set(
    subjects.flatMap(player =>
      player.turns.filter(point => Object.values(point.values).some(value => value !== null)).map(point => point.turn),
    ),
  ).size
  const previous = await db
    .prepare('SELECT report_key,public_key FROM game_analysis_jobs WHERE id=?')
    .bind(job.id)
    .first<{ report_key: string | null; public_key: string | null }>()
  const prefix = `game-analysis/${job.id}/${job.generation}/${job.lease_token}`
  const publicKey = `${prefix}/public.json`
  const reportKey = `${prefix}/source.json`
  // Both objects use the compact form; readers expand it and still accept the original form.
  await bucket.put(
    reportKey,
    JSON.stringify({ ...compactPostgameReport(report), ...(attempt && pace.length ? { paceSamples: pace } : {}) }),
    {
      httpMetadata: { contentType: 'application/json' },
    },
  )
  await bucket.put(
    publicKey,
    JSON.stringify('players' in output ? compactPublicGameAnalysis(output) : compactPublicExternalGameAnalysis(output)),
    { httpMetadata: { contentType: 'application/json' } },
  )
  // Version 2 adds each match player's build, standing curve and play-style inputs, keyed by
  // player ID, so player summaries never have to load the report from R2.
  const participants =
    'players' in output
      ? summarizeParticipants(
          report,
          output.players.map(player => player.slot),
        )
      : null
  const summary = JSON.stringify({
    version: 2,
    coverage: { ...output.coverage, turns: undefined, gaps: undefined },
    ...('players' in output
      ? {
          playerIds: output.players.map(player => player.playerId),
          participantVersion: PARTICIPANT_SUMMARY_VERSION,
          participants: Object.fromEntries(
            output.players.map(player => [player.playerId, participants!.get(player.slot)!]),
          ),
        }
      : { slots: output.slots.map(slot => slot.slot) }),
    firstTurn: output.coverage.turns[0] ?? null,
    lastTurn: output.coverage.turns.at(-1) ?? null,
  })
  // Conditional completion fences an expired worker and concurrent reparse. R2 objects
  // are immutable lease-specific outputs; stale work can never overwrite a published key.
  const destinationFence = attempt
    ? 'EXISTS(SELECT 1 FROM game_attempts WHERE id=? AND current=1)'
    : `EXISTS(SELECT 1 FROM external_games WHERE id=? AND completion_kind='uploader-attested') AND ${externalSourceIsSeparate('?', '?')}`
  const destinationBindings = attempt
    ? [attempt.id]
    : [external!.id, job.expected_sha256, job.expected_sha256, job.contributed_by]
  const results = await db.batch([
    db
      .prepare(
        `UPDATE game_analysis_jobs SET state='completed',report_key=?,public_key=?,summary_json=?,turn_count=?,completed_at=?,lease_until=NULL WHERE id=? AND state='running' AND lease_token=? AND generation=? AND lease_until>? AND ${destinationFence}`,
      )
      .bind(
        reportKey,
        publicKey,
        summary,
        observedTurnCount,
        Date.now(),
        job.id,
        job.lease_token,
        job.generation,
        Date.now(),
        ...destinationBindings,
      ),
    db
      .prepare(
        `UPDATE game_artifacts SET state='verified',verified_sha256=? WHERE id=? AND EXISTS(SELECT 1 FROM game_analysis_jobs WHERE id=? AND state='completed' AND public_key=?)`,
      )
      .bind(verifiedSha256, job.artifact_id, job.id, publicKey),
    db
      .prepare(
        `INSERT INTO game_analysis_sources (attempt_id,external_game_id,sha256,parser_version,job_id) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM game_analysis_jobs WHERE id=? AND state='completed' AND public_key=?) ON CONFLICT DO NOTHING`,
      )
      .bind(job.attempt_id, job.external_game_id, verifiedSha256, job.parser_version, job.id, job.id, publicKey),
  ])
  // D1 test adapters do not always return changes for batch; inspect the committed key.
  void results
  const completed = await db
    .prepare("SELECT public_key FROM game_analysis_jobs WHERE id=? AND state='completed'")
    .bind(job.id)
    .first<{ public_key: string }>()
  if (completed?.public_key !== publicKey) {
    await bucket.delete([publicKey, reportKey])
    throw new ArchiveError('This analysis task has changed. Claim it again.', 409)
  }
  const replacedKeys = [previous?.report_key, previous?.public_key].filter((key): key is string =>
    Boolean(key && key !== reportKey && key !== publicKey),
  )
  if (replacedKeys.length) {
    await bucket
      .delete(replacedKeys)
      .catch(error => console.error('[game-archive:replaced-output-cleanup]', { jobId: job.id }, error))
  }
  // Completion queued the match for its player rows; show the build without waiting for maintenance.
  if (attempt) {
    await ingestPaceSamples(db, attempt.id, report, pace).catch(error =>
      console.error('[game-archive:pace]', { jobId: job.id }, error),
    )
    await refreshPlayerSummariesForMatch(createDb(db), attempt.match_id)
  }
  return { ok: true }
}

export async function publicArchiveReport(db: D1Database, bucket: R2Bucket | undefined, matchId: string) {
  const attempt = await publicArchiveAttempt(db, matchId)
  const local = () =>
    db
      .prepare('SELECT public_key FROM local_game_analysis WHERE attempt_id=?')
      .bind(attempt.id)
      .first<{ public_key: string }>()
  const source = await local()
  if (source) {
    let object = await bucket?.get(source.public_key)
    if (!object) {
      // A replacement may have retired this object between the D1 and R2 reads.
      const current = await local()
      if (current && current.public_key !== source.public_key) object = await bucket?.get(current.public_key)
    }
    if (!object) throw new ArchiveError('Game details are unavailable right now.', 503)
    return { attempt, body: object.body }
  }
  const job = await db
    .prepare(
      `SELECT j.public_key FROM game_analysis_sources s JOIN game_analysis_jobs j ON j.id=s.job_id JOIN game_artifacts a ON a.id=j.artifact_id AND a.attempt_id=s.attempt_id WHERE s.attempt_id=? AND j.state='completed' ORDER BY ${SELECTED_ANALYSIS_ORDER} LIMIT 1`,
    )
    .bind(attempt.id)
    .first<{ public_key: string }>()
  if (!job) return { attempt, body: null }
  const object = await bucket?.get(job.public_key)
  if (!object) throw new ArchiveError('Game details are unavailable right now.', 503)
  return { attempt, body: object.body }
}

/** Publication uses actual persisted match status and current canonical participants. */
export async function publicArchiveAttempt(db: D1Database, matchId: string) {
  const attempt = await db
    .prepare(
      `SELECT t.* FROM game_attempts t JOIN matches m ON m.id=t.match_id WHERE t.match_id=? AND t.current=1 AND m.status='completed'`,
    )
    .bind(matchId)
    .first<ArchiveAttempt>()
  if (!attempt) throw new ArchiveError('Completed game recording not found.', 404)
  const players = (
    await db
      .prepare('SELECT player_id,team FROM match_participants WHERE match_id=?')
      .bind(matchId)
      .all<{ player_id: string; team: number | null }>()
  ).results
  const mapping = JSON.parse(attempt.mapping_json) as ArchiveSlot[]
  if (
    players.length !== mapping.length ||
    !mapping.every(item => players.some(player => player.player_id === item.playerId && player.team === item.team))
  )
    throw new ArchiveError('The players in this match have changed.', 404)
  return attempt
}
