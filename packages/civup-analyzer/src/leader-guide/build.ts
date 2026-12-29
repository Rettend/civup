import type {
  LeaderGuideChoice,
  LeaderGuideData,
  LeaderGuideEntry,
  LeaderGuideMode,
  LeaderGuideOpener,
  LeaderGuidePhase,
  LeaderGuideTiming,
} from './types.ts'
import { ALL_LEADERS, inferPaceMode, percentile } from '../pace/benchmarks.ts'
import { LEADER_GUIDE_MINIMUMS, LEADER_GUIDE_OPENERS, LEADER_GUIDE_PHASE_ENDS, LEADER_GUIDE_TIMINGS } from './types.ts'

/** One seat of a raw CivGG game export. */
export interface CivggSeat {
  type: string
  player_index: number
  team: number
  leader_key: string
  stats?: {
    series?: Record<string, (number | null)[]>
    milestones?: { kind: string; key: string; turn: number }[]
    cities?: { turn: number; name?: string; capital?: boolean }[]
    governors?: { turn: number; key: string; event: string }[]
    government?: { turn: number; key: string }[]
    pantheon?: { turn: number; key: string } | null
    religion?: { turn: number } | null
  }
  build_order?: { turn: number; key: string; kind: string; city?: string }[]
}
export interface CivggGame {
  game: { id: string | number; game_speed: string; winner_team: number | null; scrapped?: boolean; hidden?: boolean }
  players: CivggSeat[]
}

const DISTRICT_ORDER_LENGTH = 3
const TOP_CHOICES = 2

interface Choice {
  keys: string[]
  turn: number | null
}
interface Seat {
  leader: string
  mode: LeaderGuideMode | null
  won: boolean | null
  phase: LeaderGuidePhase | null
  openers: Partial<Record<LeaderGuideOpener, Choice>>
  timings: Partial<Record<LeaderGuideTiming, number>>
}

function single(item: { key: string; turn: number } | null | undefined): Choice | undefined {
  return item ? { keys: [item.key], turn: item.turn } : undefined
}

/** The first different districts started in any city, or nothing when one of them is not known by name. */
function districtOrder(started: { key: string; turn: number }[]): Choice | undefined {
  const keys = new Set<string>()
  for (const { key, turn } of started) {
    if (key.startsWith('UNKNOWN_')) return undefined
    keys.add(key)
    if (keys.size === DISTRICT_ORDER_LENGTH) return { keys: [...keys], turn }
  }
  return undefined
}

export function civggSeats({ game, players }: CivggGame): Seat[] {
  if (game.scrapped || game.hidden) return []
  const seats = players.filter(seat => seat.type === 'PLAYER')
  const mode = inferPaceMode(seats.map(seat => seat.team))
  const winner = game.winner_team
  const length = Math.max(0, ...seats.map(seat => seat.stats?.series?.science?.length ?? 0))
  const phase = !length
    ? null
    : length <= LEADER_GUIDE_PHASE_ENDS.early
      ? 'early'
      : length <= LEADER_GUIDE_PHASE_ENDS.mid
        ? 'mid'
        : 'late'
  return seats
    .filter(seat => seat.leader_key?.startsWith('LEADER_'))
    .map(seat => {
      const stats = seat.stats ?? {}
      const districts = (seat.build_order ?? [])
        .filter(item => item.kind === 'districtStart')
        .sort((a, b) => a.turn - b.turn)
      const civic = (key: string) => stats.milestones?.find(item => item.key === key)?.turn
      return {
        leader: seat.leader_key,
        mode,
        won: winner == null || winner < 0 ? null : seat.team === winner,
        phase,
        openers: {
          firstDistrict: single(districts[0]),
          districtOrder: districtOrder(districts),
          pantheon: single(stats.pantheon),
          firstGovernment: single(stats.government?.[0]),
          firstGovernor: single(stats.governors?.find(item => item.event === 'appointed')),
        },
        timings: {
          secondCity: stats.cities?.[1]?.turn,
          pantheon: stats.pantheon?.turn,
          firstDistrict: districts[0]?.turn,
          earlyEmpire: civic('CIVIC_EARLY_EMPIRE'),
          firstGovernment: stats.government?.[0]?.turn,
          politicalPhilosophy: civic('CIVIC_POLITICAL_PHILOSOPHY'),
          governmentPlaza: districts.find(item => item.key === 'DISTRICT_GOVERNMENT')?.turn,
          religion: stats.religion?.turn,
        },
      }
    })
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits
function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted.length ? round(percentile(sorted, 0.5)) : null
}
function record(seats: readonly { won: boolean | null }[]) {
  const decided = seats.filter(seat => seat.won != null)
  return {
    decided: decided.length,
    winRate:
      decided.length >= LEADER_GUIDE_MINIMUMS.winRate
        ? round(decided.filter(seat => seat.won).length / decided.length, 3)
        : null,
  }
}

function openerRows(seats: Seat[]): LeaderGuideEntry['openers'] {
  return LEADER_GUIDE_OPENERS.flatMap(id => {
    const picks = seats.flatMap(seat => (seat.openers[id] ? [{ choice: seat.openers[id]!, won: seat.won }] : []))
    if (picks.length < LEADER_GUIDE_MINIMUMS.opener) return []
    const choices: LeaderGuideChoice[] = [...Map.groupBy(picks, pick => pick.choice.keys.join('>')).values()]
      .filter(group => group.length >= LEADER_GUIDE_MINIMUMS.choice)
      .map(group => ({
        keys: group[0]!.choice.keys,
        n: group.length,
        share: round(group.length / picks.length, 3),
        ...record(group),
        medianTurn: median(group.flatMap(pick => pick.choice.turn ?? [])),
      }))
      .sort((a, b) => b.n - a.n || a.keys.join().localeCompare(b.keys.join()))
      .slice(0, TOP_CHOICES)
    return choices.length ? [{ id, choices }] : []
  })
}

function phaseRows(seats: Seat[]): LeaderGuideEntry['phases'] {
  return (['early', 'mid', 'late'] as const).flatMap(id => {
    const { decided, winRate } = record(seats.filter(seat => seat.phase === id))
    return winRate == null ? [] : [{ id, n: decided, winRate }]
  })
}

function timingRows(seats: Seat[]): LeaderGuideEntry['timings'] {
  return LEADER_GUIDE_TIMINGS.flatMap(id => {
    const turns = seats.flatMap(seat => seat.timings[id] ?? [])
    return turns.length < LEADER_GUIDE_MINIMUMS.timing ? [] : [{ id, n: turns.length, p50: median(turns)! }]
  })
}

/** Openers, results by game length and typical timings per leader. Games at another speed than most are left out. */
export function buildLeaderGuide(games: readonly CivggGame[]): LeaderGuideData {
  const speeds = Map.groupBy(games, game => game.game.game_speed)
  const [speed, played] = [...speeds].sort((a, b) => b[1].length - a[1].length)[0] ?? ['', []]
  const groups = new Map<string, { leader: string; mode: LeaderGuideMode | null; seats: Seat[] }>()
  for (const seat of played.flatMap(civggSeats)) {
    for (const leader of [seat.leader, ALL_LEADERS]) {
      for (const mode of seat.mode ? [seat.mode, null] : [null]) {
        const id = JSON.stringify([leader, mode])
        let group = groups.get(id)
        if (!group) groups.set(id, (group = { leader, mode, seats: [] }))
        group.seats.push(seat)
      }
    }
  }
  const entries = [...groups.values()]
    .map(({ leader, mode, seats }): LeaderGuideEntry => {
      const all = leader === ALL_LEADERS
      return {
        leader,
        mode,
        games: seats.length,
        openers: all ? [] : openerRows(seats),
        phases: all ? [] : phaseRows(seats),
        timings: timingRows(seats),
      }
    })
    .filter(entry => entry.openers.length || entry.timings.length)
    .sort((a, b) => a.leader.localeCompare(b.leader) || String(a.mode).localeCompare(String(b.mode)))
  return { speed, entries }
}
