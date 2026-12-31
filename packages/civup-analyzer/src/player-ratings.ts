import type { CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { ScoreGame, ScoreWeights } from './performance-score.ts'
import type { CivupPostgameReport, PlayerRating } from './postgame-types.ts'
import { inferPaceMode } from './pace/benchmarks.ts'
import { performanceScores } from './performance-score.ts'
import { RATING_PARTS } from './postgame-types.ts'
import { createScoreInputs } from './score-inputs.ts'

export function playerRatings(weights: ScoreWeights, game: ScoreGame): PlayerRating[] {
  return (performanceScores(weights, game) ?? []).map(({ slot, final, finalParts }) => {
    if (final == null || !Number.isFinite(final) || !finalParts) return { slot, score: null, parts: null }
    const score = Math.round(final)
    const raw = { ...finalParts, fighting: finalParts.fighting + finalParts.eliminated, front: finalParts.cover }
    const parts = Object.fromEntries(RATING_PARTS.map(k => [k, Math.floor(raw[k])])) as NonNullable<
      PlayerRating['parts']
    >
    const order = [...RATING_PARTS].sort((a, b) => raw[b] - parts[b] - (raw[a] - parts[a]))
    // Clipped turn scores can leave more than one point per part to distribute.
    const left = score - 50 - RATING_PARTS.reduce((n, k) => n + parts[k], 0)
    if (left < 0) order.reverse()
    for (let i = 0; i < Math.abs(left); i++) parts[order[i % order.length]!] += Math.sign(left)
    return { slot, score, parts }
  })
}

export function collectRatings(weights: ScoreWeights) {
  let inputs: ReturnType<typeof createScoreInputs> | undefined
  function add(snapshot: CivReplayTurnSnapshot) {
    const players = snapshot.observedPlayers
    if (!inputs && players?.length) {
      const ids = players.map(p => p.team)
      const mode = inferPaceMode(ids)
      if (!mode || mode === 'ffa') return
      const size = players.length / new Set(ids).size
      const majors = players.map(p => ({
        slot: p.slot,
        team: p.team!,
        leader: p.leader ?? '',
        profile: p.observedSteamId ?? null,
      }))
      inputs = createScoreInputs(`${size}v${size}`, weights.last, majors)
    }
    inputs?.add(snapshot)
  }
  function finish(report: CivupPostgameReport) {
    const people = report.players.filter(p => p.classification === 'major' && p.identities.some(id => id.isHuman))
    const ratings = inputs ? playerRatings(weights, inputs.finish()) : []
    report.ratings = people.map(p => {
      const ids = new Set(p.identities.map(id => id.observedSteamId).filter(Boolean))
      const rating = ratings.find(r => r.slot === p.slot)
      return ids.size > 1 || !rating ? { slot: p.slot, score: null, parts: null } : rating
    })
  }
  return { add, finish }
}
