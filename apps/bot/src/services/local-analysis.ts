import type { ArchiveAttempt, ArchiveSlot } from './game-archive.ts'
import type { PaceRow } from '@civup/analyzer/pace/benchmarks'
import { PACE_METRICS } from '@civup/analyzer/pace/benchmarks'
import { CIVUP_CSV_LOGS } from '@civup/analyzer/postgame'
import { draftLeaderType } from '@civup/civ6-mod'
import { parseCiv6SaveMetadata, readCiv6SaveTurn } from '@civup/civ6-save-metadata'
import { compactPublicGameAnalysis } from '@civup/session/game-archive'
import { ArchiveError, archiveHash, boundedPostgameReport, buildStoredArchiveReport } from './game-archive.ts'
import { ingestPaceSamples } from './pace-samples.ts'

const mib = 1024 * 1024
function invalid(): never {
  throw new ArchiveError('Choose a complete game recording.')
}
function large(): never {
  throw new ArchiveError('This analysis report is too large.', 413)
}
export async function boundedBytes(stream: ReadableStream<Uint8Array> | null, limit: number) {
  if (!stream) return invalid()
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) {
        await reader.cancel()
        large()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}
function samplesOf(value: unknown, slots: Set<number>, last: number) {
  if (!Array.isArray(value) || value.length > 18000) return invalid()
  const seen = new Set<string>()
  const rows: PaceRow[] = []
  for (const row of value) {
    const key = `${row?.slot}:${row?.turn}`
    if (
      !slots.has(row?.slot) ||
      !Number.isSafeInteger(row.turn) ||
      row.turn < 0 ||
      row.turn > last ||
      seen.has(key) ||
      !row.metrics ||
      typeof row.metrics !== 'object' ||
      Array.isArray(row.metrics) ||
      Object.keys(row).length !== 3
    )
      return invalid()
    seen.add(key)
    const metrics = Object.fromEntries(
      PACE_METRICS.filter(m => Object.hasOwn(row.metrics, m)).map(m => [m, row.metrics[m]]),
    )
    if (
      !Object.keys(metrics).length ||
      Object.keys(metrics).length !== Object.keys(row.metrics).length ||
      Object.values(metrics).some(v => typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e9)
    )
      return invalid()
    rows.push({ turn: row.turn, slot: row.slot, metrics })
  }
  return rows.sort((a, b) => a.turn - b.turn || a.slot - b.slot)
}
export async function decodeAnalysis(bytes: Uint8Array<ArrayBuffer>, mapping: ArchiveSlot[]) {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    const body = JSON.parse(new TextDecoder().decode(await boundedBytes(stream, 24 * mib)))
    if (
      body.version !== 1 ||
      Object.keys(body).length !== 6 ||
      body.report?.schemaVersion !== 2 ||
      !Array.isArray(body.logs) ||
      body.logs.length > 256 ||
      body.logs.some(
        (l: { name: string; text: string }) =>
          typeof l?.text !== 'string' ||
          typeof l.name !== 'string' ||
          !CIVUP_CSV_LOGS.has(l.name) ||
          Object.keys(l).length !== 2,
      )
    )
      return invalid()
    if (JSON.stringify(body.report).length > 4 * mib) large()
    const report = boundedPostgameReport(body.report)
    const last = report.coverage.turns.at(-1)
    if (
      !last ||
      last <= 1 ||
      report.coverage.turns[0] !== 1 ||
      report.coverage.state === 'unavailable' ||
      report.players.some(p => p.identities.some(id => id.playerName !== null || id.observedSteamId !== null)) ||
      !mapping.every(s =>
        report.players.some(
          p =>
            p.slot === s.slot &&
            p.classification === 'major' &&
            p.turns.at(-1)?.turn === last &&
            p.turns.some(point => Object.values(point.values).some(value => value !== null)),
        ),
      )
    )
      return invalid()
    const samples = samplesOf(body.samples, new Set(mapping.map(s => s.slot)), last)
    const boundary = async (value: unknown, turn: number) => {
      if (typeof value !== 'string' || value.length > 8 * mib) return invalid()
      const raw = atob(value)
      const save = new Uint8Array(raw.length)
      for (let i = 0; i < raw.length; i++) save[i] = raw.charCodeAt(i)
      if (readCiv6SaveTurn(save) !== turn) return invalid()
      const hash = await archiveHash(save)
      if (!report.captures.some(c => c.turn === turn && c.sha256 === hash)) return invalid()
      return save
    }
    const first = parseCiv6SaveMetadata(await boundary(body.first, 1))
    await boundary(body.last, last)
    const result = mapping.map(s => {
      const player = report.players.find(p => p.slot === s.slot)!
      const point = player.turns.at(-1)!
      // Older apps send no military strength, which must not make two recordings of one game differ.
      const values = Object.entries({ ...point.values, militaryStrength: null })
      return [s.slot, point.coverage, values.sort(([a], [b]) => a.localeCompare(b))]
    })
    return { report, samples, first, digest: await archiveHash(JSON.stringify([last, result, samples])) }
  } catch (e) {
    if (e instanceof ArchiveError) throw e
    return invalid()
  }
}

async function ingestAccepted(
  db: D1Database,
  id: string,
  data: Pick<Awaited<ReturnType<typeof decodeAnalysis>>, 'report' | 'samples'>,
) {
  await ingestPaceSamples(db, id, data.report, data.samples)
  await db.prepare('UPDATE local_game_analysis SET pace_processed=1 WHERE attempt_id=?').bind(id).run()
}
const accepted = `FROM local_game_analysis a JOIN game_attempts t ON t.id=a.attempt_id AND t.current=1
  JOIN matches m ON m.id=t.match_id AND m.status='completed'
  JOIN season_match_reports r ON r.match_id=m.id AND r.cancelled_at IS NULL
  WHERE a.pace_processed=0 AND a.settings_mismatch=0`

export async function ingestPendingAnalysis(db: D1Database, bucket: R2Bucket) {
  const rows = await db
    .prepare(`SELECT a.attempt_id,a.object_key,t.mapping_json ${accepted} ORDER BY a.created_at LIMIT 4`)
    .bind()
    .all<{ attempt_id: string; object_key: string; mapping_json: string }>()
  for (const row of rows.results) {
    const object = await bucket.get(row.object_key)
    if (!object) continue
    await ingestAccepted(
      db,
      row.attempt_id,
      await decodeAnalysis(new Uint8Array(await object.arrayBuffer()), JSON.parse(row.mapping_json)),
    )
  }
}

const ENDINGS = ['concession', 'science', 'culture', 'domination', 'religious', 'diplomatic', 'score']

/** Never replaces a stored ending, except a concession once another recording has a victory. */
async function saveRecordedEnding(db: D1Database, attempt: ArchiveAttempt, mapping: ArchiveSlot[], ending: string) {
  const [type, ...slots] = ending.split('-')
  if (!ENDINGS.includes(type!)) return
  const winners = mapping.filter(s => slots.includes(String(s.slot))).map(s => s.playerId)
  const victory = type !== 'concession'
  const outcome = {
    ...(victory ? { type: 'victory', victoryType: type } : { type }),
    ...(victory && winners.length && { winners }),
  }
  await db
    .prepare(`UPDATE matches SET draft_data=json_set(coalesce(draft_data,'{}'),'$.outcome',json(?))
      WHERE id=? AND json_valid(coalesce(draft_data,'{}'))
      AND (json_type(coalesce(draft_data,'{}'),'$.outcome') IS NULL
        OR (? AND json_extract(draft_data,'$.outcome.type')='concession'
          AND json_type(draft_data,'$.outcome.winners') IS NULL))`)
    .bind(JSON.stringify(outcome), attempt.match_id, Number(victory))
    .run()
}

export async function receiveAnalysis(
  db: D1Database,
  bucket: R2Bucket,
  attempt: ArchiveAttempt,
  player: string,
  request: Request,
) {
  const mapping = JSON.parse(attempt.mapping_json) as ArchiveSlot[]
  if (!mapping.some(s => s.playerId === player))
    throw new ArchiveError('Only players in this match can send a recording.', 403)
  if (Number(request.headers.get('content-length')) > 12 * mib) large()
  const bytes = await boundedBytes(request.body, 12 * mib)
  const { report, samples, digest, first } = await decodeAnalysis(bytes, mapping)
  const find = () =>
    db
      .prepare('SELECT player_id,digest,object_key FROM local_game_analysis WHERE attempt_id=?')
      .bind(attempt.id)
      .first<{ player_id: string; digest: string; object_key: string }>()
  let stored = await find()
  if (!stored) {
    const players = (
      await db
        .prepare('SELECT player_id,civ_id,team FROM match_participants WHERE match_id=?')
        .bind(attempt.match_id)
        .all<{ player_id: string; civ_id: string | null; team: number | null }>()
    ).results
    if (
      players.length !== mapping.length ||
      !mapping.every(s => players.some(p => p.player_id === s.playerId && p.team === s.team))
    )
      return invalid()
    const settings = await db
      .prepare(`SELECT json_extract(config_json,'$.gameSettings.values.speed') AS speed,
      json_extract(config_json,'$.gameSettings.values.mapSize') AS size FROM session_directory WHERE session_id=? AND match_id=?`)
      .bind(attempt.session_id, attempt.match_id)
      .first<{ speed: string | null; size: string | null }>()
    const mismatch =
      Boolean(
        (settings?.speed && first.gameSpeed !== `GAMESPEED_${settings.speed.toUpperCase()}`) ||
        (settings?.size && first.mapSize !== `MAPSIZE_${settings.size.toUpperCase()}`) ||
        first.gameSpeed !== report.contexts[0]?.gameSpeed ||
        first.mapSize !== report.contexts[0]?.mapSize,
      ) ||
      players.some(p => {
        const slot = mapping.find(s => s.playerId === p.player_id)!.slot
        const leader = p.civ_id && draftLeaderType(p.civ_id)
        return (
          !leader ||
          first.players.find(v => v.slot === slot)?.leader !== leader ||
          report.players.find(v => v.slot === slot)?.identities[0]?.leader !== leader
        )
      })
    const key = `analysis/local/${crypto.randomUUID()}`
    const publicKey = `${key}/public.json`
    const publicReport = JSON.stringify(compactPublicGameAnalysis(await buildStoredArchiveReport(db, report, attempt)))
    await bucket.put(key, bytes)
    try {
      await bucket.put(publicKey, publicReport)
    } catch (error) {
      await bucket.delete(key)
      throw error
    }
    await db
      .prepare(`INSERT INTO local_game_analysis(attempt_id,player_id,digest,object_key,public_key,settings_mismatch,created_at)
      SELECT id,?,?,?,?,?,? FROM game_attempts WHERE id=? AND current=1 ON CONFLICT(attempt_id) DO NOTHING`)
      .bind(player, digest, key, publicKey, Number(mismatch), Date.now(), attempt.id)
      .run()
    stored = await find()
    if (stored?.object_key !== key) await bucket.delete([key, publicKey])
    if (!stored) throw new ArchiveError('The players changed. Check the match again.', 409)
  }
  const ending = new URL(request.url).searchParams.get('ending')
  if (ending) await saveRecordedEnding(db, attempt, mapping, ending)
  const mismatch = stored.digest !== digest
  if (stored.player_id !== player || mismatch) {
    await db
      .prepare(`INSERT INTO analysis_confirmations VALUES(?,?,?,?)
    ON CONFLICT(attempt_id,player_id) DO UPDATE SET mismatch=max(mismatch,excluded.mismatch)`)
      .bind(attempt.id, player, Number(mismatch), Date.now())
      .run()
  }
  if (
    !mismatch &&
    stored.player_id === player &&
    (await db.prepare(`SELECT 1 ${accepted} AND t.id=?`).bind(attempt.id).first())
  )
    await ingestAccepted(db, attempt.id, { report, samples })
  return Response.json({
    artifactId: attempt.id,
    status: mismatch ? 'mismatch' : stored.player_id === player ? 'stored' : 'confirmed',
  })
}
