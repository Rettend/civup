export interface ScoreSeat {
  slot: number
  team: number
  leader: string
  profile?: number | string | null
  lastAlive: number
  /** Turn-indexed from one. Use NaN for missing observations and cumulative totals for events. */
  col: Record<Measure | 'contactOut' | 'contactIn' | 'captured' | 'lost', ArrayLike<number>>
}

export interface ScoreGame {
  mode: string
  turns: number
  seats: readonly ScoreSeat[]
}

const FIRST = 12,
  SHOWN_FROM = 20,
  LAST = 120,
  KNOT = 10,
  SMOOTH = 5
const FINAL_FROM = 30,
  MIN_TURNS = 40,
  OUT_POINTS = 20

const log = (c: number) => (v: number) => Math.log(Math.max(v, 0) + c)
const MEASURES = {
  production: log(5),
  food: log(5),
  science: log(3),
  culture: log(3),
  gold: log(5),
  faith: log(5),
  cities: (v: number) => v,
  population: (v: number) => v,
  improvedTiles: Math.sqrt,
  techs: (v: number) => v,
  civics: (v: number) => v,
  districts: (v: number) => v,
  militaryStrength: log(40),
}
type Measure = keyof typeof MEASURES

const PARTS = ['economy', 'expansion', 'timing', 'fighting'] as const
type Part = (typeof PARTS)[number]
const INSIDE: Record<Part, Partial<Record<Measure, number>>> = {
  economy: { production: 2, food: 1, science: 1, culture: 1, gold: 1, faith: 1 },
  expansion: { cities: 1, population: 1, improvedTiles: 1 },
  timing: { techs: 1, civics: 1, districts: 1 },
  fighting: { militaryStrength: 1 },
}
const POINTS: Record<Part, number> = { economy: 10, expansion: 2, timing: 4, fighting: 3 }
const CITY_POINTS = 2,
  CITY_CAP = 3
const COVER = 12,
  COVER_CAP = 24,
  COVER_K = 5

export interface ScoreWeights {
  /** Constant, linear and quadratic terms in log side size, every ten turns from T20. */
  size: Record<Part, [number[], number[], number[]]>
  last: number
  base: Record<Measure, [number[], number[]]>
  leaders: Record<string, { n: number; off: Partial<Record<Measure, number[]>> }>
  partSd: Record<Part, number[]>
}
const knots = Math.floor((LAST - FIRST) / KNOT) + 1
export function validScoreWeights(weights: ScoreWeights): boolean {
  for (const key of PARTS) {
    const terms = weights.size?.[key]
    if (!Array.isArray(terms) || terms.length !== 3) return false
    if (!terms.every(a => Array.isArray(a) && a.length === 8 && a.every(Number.isFinite))) return false
  }
  const measures = Object.keys(MEASURES) as Measure[]
  const end = weights.last
  if (!Number.isInteger(end) || end < MIN_TURNS || end > LAST) return false
  const length = end - FIRST + 1
  const series = (values: number[] | undefined, positive = false) =>
    Array.isArray(values) &&
    values.length >= length &&
    values.every((v, i) => Number.isFinite(v) && (!positive || i >= length || v > 0))
  const leaders = weights.leaders
  return (
    measures.every(key => {
      const pair = weights.base?.[key]
      return Array.isArray(pair) && pair.length === 2 && series(pair[0]) && series(pair[1], true)
    }) &&
    PARTS.every(key => series(weights.partSd?.[key], true)) &&
    !!leaders &&
    !Array.isArray(leaders) &&
    Object.keys(leaders).length > 0 &&
    Object.values(leaders).every(
      row =>
        Number.isInteger(row?.n) &&
        row.n >= 0 &&
        measures.every(key => {
          const values = row.off?.[key]
          return Array.isArray(values) && values.length === knots && values.every(Number.isFinite)
        }),
    )
  )
}

const atKnot = (a: number[] | undefined, t: number, start = FIRST) => {
  if (!a) return 0
  const x = Math.min(a.length - 1, Math.max(0, (t - start) / KNOT)),
    i = Math.floor(x),
    f = x - i
  return a[i]! * (1 - f) + a[Math.min(a.length - 1, i + 1)]! * f
}
const clip = (x: number, m: number) => Math.max(-m, Math.min(m, x))

function z(w: ScoreWeights, leader: string, m: Measure, t: number, v: number) {
  const [mean, sd] = w.base[m],
    i = t - FIRST
  const off = w.leaders[leader]?.off[m]
  return clip((MEASURES[m](v) - mean[i]!) / sd[i]! - atKnot(off, t), 3)
}
function partRaw(w: ScoreWeights, s: ScoreSeat, p: Part, t: number): number | null {
  let sum = 0,
    have = 0,
    all = 0
  for (const m in INSIDE[p]) {
    const k = INSIDE[p][m as Measure]!
    all += k
    const v = s.col[m as Measure][t]!
    if (Number.isFinite(v)) {
      sum += k * z(w, s.leader, m as Measure, t, v)
      have += k
    }
  }
  return have >= (all * 2) / 3 ? sum / have : null
}
function coverShare(game: ScoreGame, t: number): Map<number, number> {
  const out = new Map<number, number>()
  for (const team of Map.groupBy(
    game.seats.filter(s => s.lastAlive >= t),
    s => s.team,
  ).values()) {
    if (team.length < 2) continue
    const c = team.map(s => s.col.contactOut[t]! + s.col.contactIn[t]!)
    if (!c.every(Number.isFinite)) {
      for (const s of team) out.set(s.slot, NaN)
      continue
    }
    const mean = c.reduce((a, b) => a + b, 0) / c.length
    team.forEach((s, i) => out.set(s.slot, (c[i]! - mean) / (mean + COVER_K)))
  }
  return out
}
interface TurnRating {
  turn: number
  rating: number
  parts: Record<Part | 'cover', number>
}
type FinalParts = Record<Part | 'cover' | 'eliminated', number>
interface SeatRating {
  slot: number
  missing: string[]
  turns: TurnRating[]
  final: number | null
  finalParts: FinalParts | null
  why: string | null
}

export function performanceScores(w: ScoreWeights | null, game: ScoreGame): SeatRating[] | null {
  if (!w || !/^([1-6])v\1$/.test(game.mode)) return null
  const size = Math.log(Number(game.mode[0])),
    end = Math.min(game.turns, w.last)
  const keys = [...PARTS, 'cover'] as const
  const raw = new Map(game.seats.map(s => [s.slot, [] as (TurnRating['parts'] | null)[]]))
  const noArmy = new Set<number>()
  for (let t = FIRST; t <= end; t++) {
    const share = coverShare(game, t)
    for (const s of game.seats) {
      const v = {} as Record<Part | 'cover', number>
      let ok =
        t <= s.lastAlive &&
        Number.isFinite(share.get(s.slot) ?? 0) &&
        Number.isFinite(s.col.captured[t]! - s.col.lost[t]!)
      for (const p of PARTS) {
        const r = ok ? partRaw(w, s, p, t) : null
        // Without army data the fighting part stays at 0 and is listed as missing. The other parts are required.
        if (r == null && p !== 'fighting') {
          ok = false
          break
        }
        if (r == null) noArmy.add(s.slot)
        v[p] = r == null ? 0 : POINTS[p] * clip(r / w.partSd[p][t - FIRST]!, 3)
      }
      if (ok) {
        v.fighting += CITY_POINTS * clip(s.col.captured[t]! - s.col.lost[t]!, CITY_CAP)
        v.cover = clip(COVER * (share.get(s.slot) ?? 0), COVER_CAP)
      }
      raw.get(s.slot)!.push(ok ? v : null)
    }
  }
  return game.seats.map(s => {
    const r = raw.get(s.slot)!,
      turns: TurnRating[] = []
    r.forEach((v, i) => {
      if (!v || FIRST + i < SHOWN_FROM) return
      const seen = r.slice(Math.max(0, i - SMOOTH + 1), i + 1).filter(x => x != null)
      const parts = Object.fromEntries(
        keys.map(k => [k, seen.reduce((a, x) => a + x[k], 0) / seen.length]),
      ) as TurnRating['parts']
      const term = (a: number[]) => atKnot(a, FIRST + i, SHOWN_FROM)
      for (const key of PARTS) {
        const [a, b, c] = w.size[key]
        parts[key] += term(a) + size * (term(b) + size * term(c))
      }
      const magnitude = Math.abs(keys.reduce((sum, k) => sum + parts[k], 0))
      if (magnitude > 50) for (const k of keys) parts[k] *= 50 / magnitude
      turns.push({
        turn: FIRST + i,
        parts,
        rating: Math.max(0, Math.min(100, 50 + keys.reduce((a, k) => a + parts[k], 0))),
      })
    })
    const used = turns.filter(x => x.turn >= FINAL_FROM),
      expected = Math.max(0, Math.min(end, s.lastAlive) - FINAL_FROM + 1)
    let why: string | null = null
    const shared = s.profile != null && game.seats.some(other => other !== s && other.profile === s.profile)
    if (game.turns < MIN_TURNS) why = `game ended before turn ${MIN_TURNS}`
    else if ((used.length < 10 && s.lastAlive >= FINAL_FROM + 10) || used.length < expected * 0.7)
      why = 'too many turns missing'
    const reason = shared ? 'one account played two seats' : why
    if (why) {
      return {
        slot: s.slot,
        missing: noArmy.has(s.slot) ? ['fighting'] : [],
        turns,
        final: null,
        finalParts: null,
        why: reason,
      }
    }
    const out = Math.max(0, end - Math.max(s.lastAlive, FINAL_FROM - 1)),
      n = used.length + out
    const finalParts = {
      ...Object.fromEntries(keys.map(k => [k, used.reduce((a, x) => a + x.parts[k], 0) / n])),
      eliminated: (out * (OUT_POINTS - 50)) / n,
    } as FinalParts
    return {
      slot: s.slot,
      missing: noArmy.has(s.slot) ? ['fighting'] : [],
      turns,
      final: shared ? null : (used.reduce((a, x) => a + x.rating, 0) + out * OUT_POINTS) / n,
      finalParts,
      why: reason,
    }
  })
}
