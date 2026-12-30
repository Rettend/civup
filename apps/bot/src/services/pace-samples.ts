import type { PaceMetrics, PaceRow, RankBand } from '@civup/analyzer/pace/benchmarks'
import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import type { GameCaptureSlot } from '@civup/session/game-archive'
import { PACE_METRICS } from '@civup/analyzer/pace/benchmarks'
import { draftLeaderType } from '@civup/civ6-mod'
import { parseGameMode, toLeaderboardMode } from '@civup/game'

const bands = new Map<string, RankBand>([
  ['tier1', 'elite'],
  ['tier2', 'legion'],
  ['tier3', 'gladiator'],
  ['tier4', 'squire'],
])

export async function startRankBands(db: D1Database, matchId: string) {
  const { results } = await db
    .prepare('SELECT player_id,tier FROM pace_start_ranks WHERE match_id=?')
    .bind(matchId)
    .all<{ player_id: string; tier: string | null }>()
  return new Map(results.map(row => [row.player_id, bands.get(row.tier ?? '') ?? null]))
}

export const acceptedPaceMatch = `FROM game_attempts t JOIN matches m ON m.id=t.match_id
  JOIN season_match_reports r ON r.match_id=m.id AND r.cancelled_at IS NULL
  WHERE t.current=1 AND m.status='completed'`

export async function preparePaceSamples(
  db: D1Database,
  attemptId: string,
  report: CivupPostgameReport,
  rows: readonly PaceRow[],
  objectKey?: string,
) {
  const speed = report.contexts[0]?.gameSpeed
  if (!Array.isArray(rows) || !rows.length || rows.length > 18000 || !speed || !/^[a-z0-9_]{1,64}$/i.test(speed))
    return null
  const game = await db
    .prepare(`SELECT t.mapping_json,m.id,m.game_mode,r.opponent_tiers ${acceptedPaceMatch} AND t.id=?`)
    .bind(attemptId)
    .first<{ mapping_json: string; id: string; game_mode: string; opponent_tiers: string }>()
  const gameMode = parseGameMode(game?.game_mode)
  const mode = gameMode && toLeaderboardMode(gameMode)
  if (!game || !mode) return null
  const mapping = JSON.parse(game.mapping_json) as GameCaptureSlot[]
  const tiers = JSON.parse(game.opponent_tiers) as Record<string, string>
  const participants = (
    await db
      .prepare(`SELECT p.player_id,p.team,p.civ_id,s.match_id snapshot,s.tier
    FROM match_participants p LEFT JOIN pace_start_ranks s ON s.match_id=p.match_id AND s.player_id=p.player_id
    WHERE p.match_id=?`)
      .bind(game.id)
      .all<{
        player_id: string
        team: number | null
        civ_id: string | null
        snapshot: string | null
        tier: string | null
      }>()
  ).results
  if (mapping.length !== participants.length) return null
  const samples = []
  const bySlot = Map.groupBy(rows, r => r?.slot)
  let complete = true
  const last = report.coverage.turns.at(-1)
  if (last == null) return null
  for (const seat of mapping) {
    const player = participants.find(p => p.player_id === seat.playerId && p.team === seat.team)
    if (!player) return null
    const identity = report.players.find(p => p.slot === seat.slot && p.classification === 'major')?.identities[0]
    const leader = player.civ_id && draftLeaderType(player.civ_id)
    if (!leader || identity?.isHuman !== true || identity.leader !== leader) {
      complete = false
      continue
    }
    const tier = player.snapshot ? player.tier : tiers[player.player_id]
    const rank = bands.get(tier ?? '') ?? null
    const turns = new Set<number>()
    for (const { turn, metrics } of bySlot.get(seat.slot) ?? []) {
      if (!Number.isSafeInteger(turn) || turn < 0 || turn > last || turns.has(turn)) continue
      const values: PaceMetrics = {}
      for (const key of PACE_METRICS) {
        const value = metrics?.[key]
        if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e9) values[key] = value
      }
      if (!Object.keys(values).length) continue
      turns.add(turn)
      samples.push({ player: player.player_id, leader, rank, turn, values })
    }
    if (!report.coverage.turns.every(turn => turns.has(turn))) complete = false
  }
  if (!samples.length) return null
  const token = crypto.randomUUID()
  const source = objectKey
    ? 'EXISTS(SELECT 1 FROM local_game_analysis WHERE attempt_id=t.id AND object_key=?)'
    : 'NOT EXISTS(SELECT 1 FROM local_game_analysis WHERE attempt_id=t.id)'
  const statements = [
    db
      .prepare(`INSERT INTO pace_sets(match_id,attempt_id,token,complete,row_count,mode,speed,bbg_version)
      SELECT m.id,t.id,?,?,?,?,?,? ${acceptedPaceMatch} AND t.id=? AND m.id=? AND ${source}
      ON CONFLICT(match_id) DO UPDATE SET attempt_id=excluded.attempt_id,token=excluded.token,
      complete=excluded.complete,row_count=excluded.row_count,mode=excluded.mode,speed=excluded.speed,bbg_version=excluded.bbg_version
      WHERE pace_sets.attempt_id<>excluded.attempt_id OR
        (pace_sets.complete=0 AND (excluded.complete=1 OR excluded.row_count>pace_sets.row_count))`)
      .bind(
        token,
        Number(complete),
        samples.length,
        mode,
        speed,
        report.contexts[0]?.bbgVersion ?? null,
        attemptId,
        game.id,
        ...(objectKey ? [objectKey] : []),
      ),
    db
      .prepare(
        'DELETE FROM pace_samples WHERE match_id=? AND EXISTS(SELECT 1 FROM pace_sets WHERE match_id=? AND token=?)',
      )
      .bind(game.id, game.id, token),
  ]
  for (let i = 0; i < samples.length; i += 500) {
    statements.push(
      db
        .prepare(`INSERT INTO pace_samples(match_id,player_id,leader,rank_band,turn,metrics)
      SELECT s.match_id,j.value->>'$.player',j.value->>'$.leader',j.value->>'$.rank',j.value->>'$.turn',j.value->'$.values'
      FROM pace_sets s,json_each(?) j WHERE s.match_id=? AND s.token=?`)
        .bind(JSON.stringify(samples.slice(i, i + 500)), game.id, token),
    )
  }
  return { statements, token, matchId: game.id }
}

export async function ingestPaceSamples(
  db: D1Database,
  attemptId: string,
  report: CivupPostgameReport,
  rows: readonly PaceRow[],
) {
  const plan = await preparePaceSamples(db, attemptId, report, rows)
  if (!plan) return 'skipped'
  const { statements, token, matchId } = plan
  await db.batch(statements)
  const stored = await db
    .prepare('SELECT token FROM pace_sets WHERE match_id=? AND attempt_id=?')
    .bind(matchId, attemptId)
    .first<{ token: string }>()
  return stored?.token === token ? 'stored' : stored ? 'retained' : 'skipped'
}
