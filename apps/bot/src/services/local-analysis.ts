import type { ArchiveAttempt, ArchiveSlot } from './game-archive.ts'
import type { PaceRow } from '@civup/analyzer/pace/benchmarks'
import { PACE_METRICS } from '@civup/analyzer/pace/benchmarks'
import { compactPostgameReport, GAME_DETAIL_LOGS } from '@civup/analyzer/postgame'
import { draftLeaderType } from '@civup/civ6-mod'
import { parseCiv6SaveMetadata, readCiv6SaveTurn } from '@civup/civ6-save-metadata'
import { compactPublicGameAnalysis } from '@civup/session/game-archive'
import { ArchiveError, archiveHash, boundedPostgameReport, buildStoredArchiveReport } from './game-archive.ts'
import { preparePaceSamples } from './pace-samples.ts'

const mib = 1024 * 1024
function invalid(): never {
  throw new ArchiveError('Choose a recording of this match.')
}
function large(): never {
  throw new ArchiveError('The game details are too large.', 413)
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
      Object.keys(body).some(k => !['version', 'report', 'logs', 'samples', 'first', 'last'].includes(k)) ||
      body.report?.schemaVersion !== 2 ||
      !Array.isArray(body.logs) ||
      body.logs.length > 256 ||
      body.logs.some(
        (l: { name: string; text: string }) =>
          typeof l?.text !== 'string' || typeof l.name !== 'string' || Object.keys(l).length !== 2,
      )
    )
      return invalid()
    if (new TextEncoder().encode(JSON.stringify(body.report)).length > 4 * mib) large()
    const report = boundedPostgameReport(body.report)
    const start = report.coverage.turns[0]
    const last = report.coverage.turns.at(-1)
    if (
      !last ||
      !start ||
      last <= start ||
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
    const boundary = async (value: unknown, turn: number) => {
      if (typeof value !== 'string' || value.length > 8 * mib) return invalid()
      const raw = atob(value)
      const save = new Uint8Array(raw.length)
      for (let i = 0; i < raw.length; i++) save[i] = raw.charCodeAt(i)
      if (readCiv6SaveTurn(save) !== turn) return invalid()
      const hash = await archiveHash(save)
      if (!report.captures.some(c => c.turn === turn && c.duplicateOf === null && c.sha256 === hash)) return invalid()
      return save
    }
    const first = parseCiv6SaveMetadata(await boundary(body.first, start))
    const slots = new Set(mapping.map(s => s.slot))
    const samples = samplesOf(body.samples, new Set(first.players.map(p => p.slot)), last).filter(row =>
      slots.has(row.slot),
    )
    if (body.last !== undefined) {
      const end = parseCiv6SaveMetadata(await boundary(body.last, last))
      if (
        end.gameRandomSeed !== first.gameRandomSeed ||
        end.mapRandomSeed !== first.mapRandomSeed ||
        !first.players.every(
          p => !slots.has(p.slot) || end.players.some(q => q.slot === p.slot && q.leader === p.leader),
        )
      )
        return invalid()
    }
    const logs = body.logs.filter((log: { name: string }) => GAME_DETAIL_LOGS.has(log.name))
    const payload = { version: 1, report: compactPostgameReport(report), samples, logs, first: body.first }
    const result = mapping.map(s => {
      const player = report.players.find(p => p.slot === s.slot)!
      const point = player.turns.at(-1)!
      // Older apps send no military strength, which must not make two recordings of one game differ.
      const values = Object.entries({ ...point.values, militaryStrength: null })
      return [s.slot, point.coverage, values.sort(([a], [b]) => a.localeCompare(b))]
    })
    return { report, samples, first, payload, digest: await archiveHash(JSON.stringify([last, result, samples])) }
  } catch (e) {
    if (e instanceof ArchiveError && e.status === 413) large()
    return invalid()
  }
}

const accepted = `FROM local_game_analysis a JOIN game_attempts t ON t.id=a.attempt_id AND t.current=1
  JOIN matches m ON m.id=t.match_id AND m.status='completed'
  JOIN season_match_reports r ON r.match_id=m.id AND r.cancelled_at IS NULL
  WHERE a.pace_processed=0 AND a.settings_mismatch=0`

async function paceWrites(db: D1Database, id: string, key: string, data: Awaited<ReturnType<typeof decodeAnalysis>>) {
  const plan = await preparePaceSamples(db, id, data.report, data.samples, key)
  if (!plan) return []
  return [
    ...plan.statements,
    db.prepare('UPDATE local_game_analysis SET pace_processed=1 WHERE attempt_id=? AND object_key=?').bind(id, key),
  ]
}

export async function ingestPendingAnalysis(db: D1Database, bucket: R2Bucket) {
  const rows = await db
    .prepare(`SELECT a.attempt_id,a.object_key,t.mapping_json ${accepted} ORDER BY a.created_at LIMIT 4`)
    .bind()
    .all<{ attempt_id: string; object_key: string; mapping_json: string }>()
  for (const row of rows.results) {
    const object = await bucket.get(row.object_key)
    if (!object) continue
    const data = await decodeAnalysis(new Uint8Array(await object.arrayBuffer()), JSON.parse(row.mapping_json))
    const writes = await paceWrites(db, row.attempt_id, row.object_key, data)
    if (writes.length) {
      await db.batch(writes)
    } else {
      await db
        .prepare('UPDATE local_game_analysis SET pace_processed=1 WHERE attempt_id=? AND object_key=?')
        .bind(row.attempt_id, row.object_key)
        .run()
    }
  }
}

const ENDINGS = new Set(['concession', 'science', 'culture', 'domination', 'religious', 'diplomatic', 'score'])

/** Never replaces a stored ending, except a concession once another recording has a victory. */
async function saveRecordedEnding(db: D1Database, attempt: ArchiveAttempt, mapping: ArchiveSlot[], ending: string) {
  const [type, ...slots] = ending.split('-')
  if (!ENDINGS.has(type!)) return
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
  const data = await decodeAnalysis(bytes, mapping)
  const { report, first, digest } = data
  const players = (
    await db
      .prepare('SELECT player_id,civ_id,team FROM match_participants WHERE match_id=?')
      .bind(attempt.match_id)
      .all<{ player_id: string; civ_id: string | null; team: number | null }>()
  ).results
  const context = report.contexts[0]
  if (
    !context ||
    report.contexts.some(c => c.gameRandomSeed !== first.gameRandomSeed || c.mapRandomSeed !== first.mapRandomSeed) ||
    players.length !== mapping.length ||
    !mapping.every(s => {
      const participant = players.find(p => p.player_id === s.playerId && p.team === s.team)
      const leader = participant?.civ_id && draftLeaderType(participant.civ_id)
      return (
        leader &&
        first.players.find(p => p.slot === s.slot)?.leader === leader &&
        report.players.find(p => p.slot === s.slot)?.identities[0]?.leader === leader
      )
    })
  )
    return invalid()
  const settings = await db
    .prepare(`SELECT json_extract(config_json,'$.gameSettings.values.speed') AS speed,
    json_extract(config_json,'$.gameSettings.values.mapSize') AS size FROM session_directory WHERE session_id=? AND match_id=?`)
    .bind(attempt.session_id, attempt.match_id)
    .first<{ speed: string | null; size: string | null }>()
  const settingsMismatch = Boolean(
    first.gameSpeed !== context.gameSpeed ||
    first.mapSize !== context.mapSize ||
    (settings?.speed && first.gameSpeed !== `GAMESPEED_${settings.speed.toUpperCase()}`) ||
    (settings?.size && first.mapSize !== `MAPSIZE_${settings.size.toUpperCase()}`),
  )
  const turns = report.coverage.turns
  const usePace = !settingsMismatch && turns[0] === 1 && data.samples.length > 0
  const key = `analysis/local/${crypto.randomUUID()}`
  const publicKey = `${key}/public.json`
  const remove = (keys: string[]) => bucket.delete(keys).catch(error => console.warn('[game-details:cleanup]', error))
  let staged = false
  let status: 'stored' | 'confirmed' | 'mismatch' | 'retained' = 'stored'
  for (;;) {
    const old = await db
      .prepare('SELECT player_id,digest,object_key,public_key FROM local_game_analysis WHERE attempt_id=?')
      .bind(attempt.id)
      .first<{ player_id: string; digest: string; object_key: string; public_key: string }>()
    if (old) {
      const object = await bucket.get(old.public_key)
      if (!object) {
        if (
          await db
            .prepare('SELECT 1 FROM local_game_analysis WHERE attempt_id=? AND public_key<>?')
            .bind(attempt.id, old.public_key)
            .first()
        )
          continue
        throw new ArchiveError('Game details are unavailable right now.', 503)
      }
      const previous = (await new Response(object.body).json<{ coverage: { turns: number[] } }>()).coverage.turns
      if (turns.length <= previous.length) {
        if (staged) await remove([key, publicKey])
        if (turns.length !== previous.length || turns.some((turn, i) => turn !== previous[i])) {
          status = 'retained'
          break
        }
        const mismatch = old.digest !== digest
        if (old.player_id !== player || mismatch) {
          await db
            .prepare(`INSERT INTO analysis_confirmations
            SELECT attempt_id,?,?,? FROM local_game_analysis WHERE attempt_id=? AND object_key=?
            ON CONFLICT(attempt_id,player_id) DO UPDATE SET mismatch=max(mismatch,excluded.mismatch)`)
            .bind(player, Number(mismatch), Date.now(), attempt.id, old.object_key)
            .run()
        }
        status = mismatch ? 'mismatch' : old.player_id === player ? 'stored' : 'confirmed'
        break
      }
    }

    const pace = usePace ? await paceWrites(db, attempt.id, key, data) : []
    if (!staged) {
      const output = JSON.stringify(compactPublicGameAnalysis(await buildStoredArchiveReport(db, report, attempt)))
      const stored = new Blob([JSON.stringify(data.payload)]).stream().pipeThrough(new CompressionStream('gzip'))
      const compressed = await boundedBytes(stored, 12 * mib)
      try {
        await bucket.put(key, compressed)
        await bucket.put(publicKey, output)
        staged = true
      } catch (error) {
        await remove([key, publicKey])
        throw error
      }
    }
    // Publish both immutable objects and their samples together, only if the compared version still owns the attempt.
    const owns = 'EXISTS(SELECT 1 FROM local_game_analysis WHERE attempt_id=? AND object_key=?)'
    const [result] = await db
      .batch([
        db
          .prepare(`INSERT INTO local_game_analysis(attempt_id,player_id,digest,object_key,public_key,settings_mismatch,pace_processed,created_at)
        SELECT t.id,?,?,?,?,?,?,? FROM game_attempts t JOIN matches m ON m.id=t.match_id
        WHERE t.id=? AND t.current=1 AND m.status IN ('active','completed')
        ON CONFLICT(attempt_id) DO UPDATE SET player_id=excluded.player_id,digest=excluded.digest,
        object_key=excluded.object_key,public_key=excluded.public_key,settings_mismatch=excluded.settings_mismatch,
        pace_processed=excluded.pace_processed,created_at=excluded.created_at
        WHERE local_game_analysis.object_key=? RETURNING object_key`)
          .bind(
            player,
            digest,
            key,
            publicKey,
            Number(settingsMismatch),
            Number(!usePace),
            Date.now(),
            attempt.id,
            old?.object_key ?? null,
          ),
        db
          .prepare(`DELETE FROM analysis_confirmations WHERE attempt_id=? AND ${owns}`)
          .bind(attempt.id, attempt.id, key),
        db.prepare(`DELETE FROM pace_sets WHERE match_id=? AND ${owns}`).bind(attempt.match_id, attempt.id, key),
        ...pace,
      ])
      .catch(async error => {
        // A lost response can also mean the batch committed. Check ownership before removing anything.
        const current = await db
          .prepare('SELECT object_key FROM local_game_analysis WHERE attempt_id=?')
          .bind(attempt.id)
          .first<{ object_key: string }>()
        if (current?.object_key !== key) await remove([key, publicKey])
        throw error
      })
    if (result?.results.length) {
      if (old) await remove([old.object_key, old.public_key])
      break
    }
    if (
      !(await db
        .prepare(`SELECT 1 FROM game_attempts t JOIN matches m ON m.id=t.match_id
      WHERE t.id=? AND t.current=1 AND m.status IN ('active','completed')`)
        .bind(attempt.id)
        .first())
    ) {
      await remove([key, publicKey])
      throw new ArchiveError('This match recording is no longer current.', 409)
    }
  }
  const ending = new URL(request.url).searchParams.get('ending')
  if (ending) await saveRecordedEnding(db, attempt, mapping, ending)
  return Response.json({ artifactId: attempt.id, status })
}
