import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import type {
  ExternalGameContribution,
  PublicExternalGame,
  PublicExternalGameAnalysis,
} from '@civup/session/game-archive'
import { selectPace, CIVUP_ANALYSIS_METRICS } from '@civup/analyzer/postgame'
import { ArchiveError, archiveText, publicArchiveEventDetails } from './game-archive-policy.ts'

export interface ExternalGameRow {
  id: string
  uploader_player_id: string
  uploader_account_id: string | null
  command_key: string
  completion_kind: 'uploader-attested'
  completion_attested_at: number
  created_at: number
}

// Alias a is the candidate artifact. A canonical binding is never republished
// through an external contribution, including a fresh upload of the same source.
// Another uploader's unverified hash is not proof and cannot block unrelated files.
export function externalSourceIsSeparate(sha256: string, contributor: string): string {
  // Keep the lookups separate: an OR inside one subquery can scan all canonical artifacts.
  // Arguments are internal SQL expressions/placeholders, never request values.
  return `(NOT EXISTS (SELECT 1 FROM game_artifacts canonical WHERE canonical.attempt_id IS NOT NULL AND canonical.verified_sha256 IS NOT NULL AND canonical.verified_sha256=${sha256}) AND NOT EXISTS (SELECT 1 FROM game_artifacts canonical WHERE canonical.attempt_id IS NOT NULL AND canonical.expected_sha256=${sha256} AND canonical.contributed_by=${contributor}))`
}

export const EXTERNAL_SOURCE_IS_SEPARATE = externalSourceIsSeparate('a.expected_sha256', 'a.contributed_by')

export async function hasCanonicalArchiveBinding(db: D1Database, uploadId: string, sha256: string, playerId: string) {
  return Boolean(
    await db
      .prepare(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM game_artifacts WHERE attempt_id IS NOT NULL AND upload_id=?) OR NOT ${externalSourceIsSeparate('?', '?')}`,
      )
      .bind(uploadId, sha256, sha256, playerId)
      .first(),
  )
}

export async function loadExternalGame(db: D1Database, gameId: string): Promise<ExternalGameRow> {
  const game = await db
    .prepare(`SELECT * FROM external_games WHERE id=? AND completion_kind='uploader-attested'`)
    .bind(gameId)
    .first<ExternalGameRow>()
  if (!game) throw new ArchiveError('Uploaded game not found.', 404)
  return game
}

export function publicExternalGame(game: ExternalGameRow): PublicExternalGame {
  return { archiveKind: 'external', gameId: game.id, completion: 'uploader-attested', contributedAt: game.created_at }
}

/** The action itself attests completion and public contribution. No result or player rows are created. */
export async function createExternalGame(
  db: D1Database,
  playerId: string,
  accountId: string | null,
  input: Record<string, unknown>,
): Promise<ExternalGameContribution> {
  if (
    input.action !== 'upload-finished-game' ||
    !archiveText(input.commandKey) ||
    Object.keys(input).some(key => !['action', 'commandKey'].includes(key))
  )
    throw new ArchiveError('Choose Upload finished game to contribute this recording.')
  const now = Date.now()
  await db
    .prepare(
      `INSERT INTO external_games (id,uploader_player_id,uploader_account_id,command_key,completion_kind,completion_attested_at,created_at) VALUES (?,?,?,?,'uploader-attested',?,?) ON CONFLICT(uploader_player_id,command_key) DO NOTHING`,
    )
    .bind(crypto.randomUUID(), playerId, accountId, input.commandKey, now, now)
    .run()
  const game = await db
    .prepare('SELECT * FROM external_games WHERE uploader_player_id=? AND command_key=?')
    .bind(playerId, input.commandKey)
    .first<ExternalGameRow>()
  if (!game) throw new ArchiveError('Could not start this game upload.', 503)
  return {
    archiveKind: 'external',
    gameId: game.id,
    accountId,
    playerId,
    completion: 'uploader-attested',
    publication: 'public-after-verification',
    uploadMode: 'manual-only',
  }
}

export async function registerExternalGameUpload(
  db: D1Database,
  playerId: string,
  gameId: string,
  input: Record<string, unknown>,
) {
  const game = await loadExternalGame(db, gameId)
  if (game.uploader_player_id !== playerId) throw new ArchiveError('You cannot add files to this game upload.', 403)
  if (
    !archiveText(input.uploadId) ||
    typeof input.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.sha256) ||
    !archiveText(input.captureVersion) ||
    Object.keys(input).some(key => !['uploadId', 'sha256', 'captureVersion'].includes(key))
  )
    throw new ArchiveError('Choose a recording for this game upload.')
  const upload = await db
    .prepare('SELECT uploader_user_id,status,file_size_bytes,uploaded_at FROM autosave_uploads WHERE id=?')
    .bind(input.uploadId)
    .first<{ uploader_user_id: string; status: string; file_size_bytes: number; uploaded_at: number }>()
  if (!upload || upload.uploader_user_id !== playerId) throw new ArchiveError('Choose your own saved-game upload.', 403)
  if (await hasCanonicalArchiveBinding(db, input.uploadId, input.sha256, playerId))
    throw new ArchiveError('This recording is already linked to a CivUp match.', 409)
  const existing = await db
    .prepare('SELECT id,external_game_id,expected_sha256,capture_version FROM game_artifacts WHERE upload_id=?')
    .bind(input.uploadId)
    .first<{ id: string; external_game_id: string | null; expected_sha256: string; capture_version: string }>()
  if (existing) {
    if (
      existing.external_game_id !== game.id ||
      existing.expected_sha256 !== input.sha256 ||
      existing.capture_version !== input.captureVersion
    )
      throw new ArchiveError('That upload is already linked to another recording.', 409)
    return { artifactId: existing.id, idempotent: true }
  }
  if (upload.status !== 'pending_upload' || upload.uploaded_at < game.created_at)
    throw new ArchiveError('Start a new upload to contribute this game.', 409)
  const id = crypto.randomUUID()
  // Registration and upload completion race on this statement: only a still-pending,
  // owned fresh upload can opt in. If registration wins, completion sees
  // the artifact; if completion wins, this insert rejects the upload.
  await db
    .prepare(
      `INSERT INTO game_artifacts (id,external_game_id,upload_id,contributed_by,expected_sha256,byte_length,source_kind,capture_version,created_at) SELECT ?,?,u.id,u.uploader_user_id,?,u.file_size_bytes,'autosave-zip',?,? FROM autosave_uploads u WHERE u.id=? AND u.uploader_user_id=? AND u.status='pending_upload' AND u.uploaded_at>=? AND ${externalSourceIsSeparate('?', '?')} ON CONFLICT(upload_id) DO NOTHING`,
    )
    .bind(
      id,
      game.id,
      input.sha256,
      input.captureVersion,
      Date.now(),
      input.uploadId,
      playerId,
      game.created_at,
      input.sha256,
      input.sha256,
      playerId,
    )
    .run()
  const stored = await db
    .prepare('SELECT id,external_game_id,expected_sha256,capture_version FROM game_artifacts WHERE upload_id=?')
    .bind(input.uploadId)
    .first<{ id: string; external_game_id: string | null; expected_sha256: string; capture_version: string }>()
  if (!stored) {
    if (await hasCanonicalArchiveBinding(db, input.uploadId, input.sha256, playerId))
      throw new ArchiveError('This recording is already linked to a CivUp match.', 409)
    throw new ArchiveError('Start a new upload to contribute this game.', 409)
  }
  if (
    stored.external_game_id !== game.id ||
    stored.expected_sha256 !== input.sha256 ||
    stored.capture_version !== input.captureVersion
  )
    throw new ArchiveError('That upload is already linked to another recording.', 409)
  if (stored.id !== id) return { artifactId: stored.id, idempotent: true }
  return { artifactId: stored.id, publication: 'public-after-verification', uploadMode: 'manual-only' }
}

/** Unverified save slots remain slots: no names, Steam IDs, account/profile links or result authority. */
export function publicExternalGameReport(
  report: CivupPostgameReport,
  game: ExternalGameRow,
): PublicExternalGameAnalysis {
  const slots = report.players
    .filter(player => player.slot <= 61 && ['major', 'unknown'].includes(player.classification))
    .map(player => {
      const teams = player.identities.map(identity => identity.team)
      const team =
        teams.length && teams.every(value => value !== null && value >= 0 && value <= 61 && value === teams[0])
          ? teams[0]!
          : null
      return {
        slot: player.slot,
        team,
        identity: 'unverified' as const,
        turns: player.turns.map(point => ({ turn: point.turn, coverage: point.coverage, values: point.values })),
      }
    })
  const allowed = new Set(slots.map(slot => slot.slot))
  const hasMetrics = slots.some(slot =>
    slot.turns.some(point => Object.values(point.values).some(value => value !== null)),
  )
  return {
    ...publicExternalGame(game),
    schemaVersion: 1,
    status: 'completed',
    analysisVersion: report.analysisVersion,
    metrics: CIVUP_ANALYSIS_METRICS,
    coverage: {
      state: hasMetrics ? 'partial' : 'unavailable',
      wholeMatch: report.coverage.wholeMatch,
      turns: report.coverage.turns,
      gaps: report.coverage.gaps,
      failedCaptures: report.coverage.failed.length,
    },
    slots,
    events: report.events
      .filter(event => allowed.has(event.slot))
      .map(event => ({
        type: event.type,
        turn: event.turn,
        previousTurn: event.previousTurn,
        slot: event.slot,
        evidence: event.evidence,
        details: publicArchiveEventDetails(event.details),
      })),
    goldTransfers:
      report.goldTransfers
        ?.filter(transfer => allowed.has(transfer.from) && allowed.has(transfer.to))
        .map(({ turn, from, to, amount, duration }) => ({ turn, from, to, amount, duration })) ?? null,
    ...(report.pace && { pace: selectPace(report.pace, allowed) }),
    performance: { status: 'unavailable', reason: 'not-calibrated' },
  }
}
