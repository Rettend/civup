import type { GameMode, Leader } from './types.ts'
import { getLeaderMap } from './leader-registry.ts'
import { civggLeaderStats } from './leader-stats-civgg.ts'

export const TEAM_STAT_KEYS = ['science', 'culture', 'production', 'faith', 'goldNet', 'militaryStrength'] as const
export type TeamStatKey = (typeof TEAM_STAT_KEYS)[number]
export const TEAM_STAT_TURNS = [50, 80] as const
export type TeamStatTurn = (typeof TEAM_STAT_TURNS)[number]

type StatColumns = { [K in `${TeamStatKey}${TeamStatTurn}`]: number | null } & { n50: number; n80: number }

/** Per-leader medians at fixed turns, plus the median across all players. */
export interface LeaderStatsTable {
  source: string
  games: number
  pool: StatColumns
  leaders: Record<string, StatColumns>
}

export const TEAM_TAG_IDS = [
  'strong-frontline',
  'weak-frontline',
  'early-pressure',
  'slow-start',
  'late-scaling',
  'culture-threat',
  'low-culture',
  'tech-lead',
  'science-threat',
  'gold-support',
  'gold-hungry',
  'city-states',
  'diplomacy',
  'faith',
  'great-people',
  'naval',
  'cavalry',
  'defensive',
  'admiral-race',
  'writer-race',
] as const
export type TeamTagId = (typeof TEAM_TAG_IDS)[number]
export type TeamTagPolarity = 'positive' | 'negative'

export interface TeamTag {
  id: TeamTagId
  polarity: TeamTagPolarity
  /** 1 to 3 */
  strength: number
  /** Picked leaders the tag comes from */
  leaderIds: string[]
}

export interface TeamStatValue {
  /** Average of the picked leaders' medians */
  average: number | null
  total: number | null
  /** Average against the median player, 100 = typical */
  index: number | null
  /** Picked leaders with a recorded median */
  leaders: number
  /** Recorded games behind those medians */
  games: number
}

export interface TeamStats {
  byTurn: Record<TeamStatTurn, Record<TeamStatKey, TeamStatValue>>
}

export interface TeamComposition {
  leaderIds: string[]
  /** Seats without a pick yet */
  openSeats: number
  tags: TeamTag[]
  stats: TeamStats
}

export interface TeamCompositionInput {
  mode: GameMode
  /** Picked leader IDs per team (one player per team in FFA), in seat order. Unpicked seats are left out. */
  teams: readonly (readonly string[])[]
  /** Seats per team; defaults to the mode's team size */
  teamSize?: number
  leaders?: ReadonlyMap<string, Pick<Leader, 'id' | 'tags'>>
  stats?: LeaderStatsTable
}

const TEAM_SIZES: Record<GameMode, number> = { 'ffa': 1, '1v1': 1, '2v2': 2, '3v3': 3, '4v4': 4, '5v5': 5, '6v6': 6 }

type Kind = 'duel' | 'team' | 'ffa'

interface Context {
  kind: Kind
  size: number
  stats: LeaderStatsTable
}

interface Member {
  id: string
  tags: Set<string>
  stats: StatColumns | undefined
}

const clampStrength = (value: number) => Math.max(1, Math.min(3, Math.round(value)))

function statAtLeast(member: Member, stats: LeaderStatsTable, key: `${TeamStatKey}${TeamStatTurn}`, ratio: number) {
  const turn = key.endsWith('80') ? 80 : 50
  const value = member.stats?.[key]
  const pool = stats.pool[key]
  if (value == null || pool == null || (member.stats?.[`n${turn}`] ?? 0) < 3) return null
  return value >= pool * ratio
}

/** Several of a kind for teams of three or more, one for smaller teams. */
const groupThreshold = (context: Context) => (context.size >= 3 ? 2 : 1)

/** 3v3 is usually East vs West, with one front. */
function requiredFronts(context: Context) {
  if (context.size <= 3) return 1
  return Math.ceil(context.size / 2)
}

const isFrontline = (m: Member) => m.tags.has('role:frontline')
const isCultureCarry = (m: Member, stats: LeaderStatsTable) =>
  m.tags.has('win:culture') &&
  (m.tags.has('role:backline') || m.tags.has('role:flex') || m.tags.has('other:greatworks')) &&
  statAtLeast(m, stats, 'culture80', 1) !== false
const isScienceLead = (m: Member, stats: LeaderStatsTable) =>
  m.tags.has('win:science') && statAtLeast(m, stats, 'science80', 1.1) !== false
const isBanker = (m: Member) => m.tags.has('other:banker')
const isGoldConsumer = (m: Member) => isFrontline(m) && !isBanker(m) && !m.tags.has('econ:gold')

interface Rule {
  id: TeamTagId
  polarity: TeamTagPolarity
  kinds: readonly Kind[]
  evaluate: (
    team: Member[],
    context: Context,
    others: Member[][],
    openSeats: number,
  ) => {
    leaderIds: string[]
    strength: number
  } | null
}

const ids = (members: Member[]) => members.map(m => m.id)
const found = (members: Member[], strength = members.length) =>
  members.length ? { leaderIds: ids(members), strength } : null

const RULES: Rule[] = [
  {
    id: 'strong-frontline',
    polarity: 'positive',
    kinds: ['team'],
    evaluate: (team, context) => {
      const fronts = team.filter(isFrontline)
      const extra = fronts.length - requiredFronts(context)
      return extra >= 1 ? found(fronts, extra) : null
    },
  },
  {
    id: 'weak-frontline',
    polarity: 'negative',
    kinds: ['team'],
    evaluate: (team, context, _others, openSeats) => {
      const fronts = team.filter(isFrontline)
      const flexWar = team.filter(m => !isFrontline(m) && m.tags.has('role:flex') && m.tags.has('win:domination'))
      const uncovered = requiredFronts(context) - fronts.length - flexWar.length / 2 - openSeats
      return uncovered > 0 ? { leaderIds: [], strength: Math.ceil(uncovered) } : null
    },
  },
  {
    id: 'early-pressure',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const early = team.filter(m => m.tags.has('spike:early'))
      const threshold = context.kind === 'team' ? Math.ceil(context.size / 3) : 1
      return early.length >= threshold ? found(early, early.length - threshold + 1) : null
    },
  },
  {
    id: 'slow-start',
    polarity: 'negative',
    kinds: ['duel', 'team'],
    evaluate: (team, context, _others, openSeats) => {
      if (openSeats > 0) return null
      if (context.kind === 'duel')
        return found(team.filter(m => m.tags.has('spike:late') && !m.tags.has('spike:early')))
      return team.some(m => m.tags.has('spike:early') || isFrontline(m)) ? null : { leaderIds: [], strength: 1 }
    },
  },
  {
    id: 'late-scaling',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const late = team.filter(m => m.tags.has('spike:late'))
      return late.length >= groupThreshold(context) ? found(late) : null
    },
  },
  {
    id: 'culture-threat',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const carries = team.filter(m => isCultureCarry(m, context.stats))
      return found(carries)
    },
  },
  {
    id: 'low-culture',
    polarity: 'negative',
    kinds: ['team'],
    evaluate: (team, context, _others, openSeats) => {
      if (openSeats > 0 || team.some(m => isCultureCarry(m, context.stats))) return null
      return { leaderIds: [], strength: 1 }
    },
  },
  {
    id: 'tech-lead',
    polarity: 'positive',
    kinds: ['duel', 'team'],
    evaluate: (team, context) => found(team.filter(m => isScienceLead(m, context.stats))),
  },
  {
    id: 'science-threat',
    polarity: 'positive',
    kinds: ['ffa'],
    evaluate: (team, context) => found(team.filter(m => isScienceLead(m, context.stats))),
  },
  {
    id: 'gold-support',
    polarity: 'positive',
    kinds: ['team'],
    evaluate: team => found(team.filter(isBanker)),
  },
  {
    id: 'gold-hungry',
    polarity: 'negative',
    kinds: ['team'],
    evaluate: team => {
      const consumers = team.filter(isGoldConsumer)
      const bankers = team.filter(isBanker).length
      const excess = consumers.length - bankers - 1
      return consumers.length >= 2 && excess >= 1 ? found(consumers, excess) : null
    },
  },
  {
    id: 'city-states',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: team => found(team.filter(m => m.tags.has('other:citystates'))),
  },
  {
    id: 'diplomacy',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const diplomats = team.filter(m => m.tags.has('other:diplo'))
      return diplomats.length >= groupThreshold(context) ? found(diplomats) : null
    },
  },
  {
    id: 'faith',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const faith = team.filter(m => m.tags.has('econ:faith'))
      return faith.length >= groupThreshold(context) ? found(faith) : null
    },
  },
  {
    id: 'great-people',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const people = team.filter(m => m.tags.has('other:greatpeople'))
      return people.length >= groupThreshold(context) ? found(people) : null
    },
  },
  {
    id: 'naval',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const naval = team.filter(m => m.tags.has('other:naval'))
      return naval.length >= groupThreshold(context) ? found(naval) : null
    },
  },
  {
    id: 'cavalry',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const cavalry = team.filter(m => m.tags.has('other:cavalry'))
      return cavalry.length >= groupThreshold(context) ? found(cavalry) : null
    },
  },
  {
    id: 'defensive',
    polarity: 'positive',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, context) => {
      const defense = team.filter(m => m.tags.has('other:defense'))
      return defense.length >= groupThreshold(context) ? found(defense) : null
    },
  },
  {
    id: 'admiral-race',
    polarity: 'negative',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, _context, others) => race(team, others, 'other:greatadmirals'),
  },
  {
    id: 'writer-race',
    polarity: 'negative',
    kinds: ['duel', 'team', 'ffa'],
    evaluate: (team, _context, others) => race(team, others, 'other:greatwriters'),
  },
]

function race(team: Member[], others: Member[][], tag: string) {
  const own = team.filter(m => m.tags.has(tag))
  if (!own.length) return null
  const rivals = others.flat().filter(m => m.tags.has(tag)).length + own.length - 1
  return rivals >= 1 ? found(own, rivals) : null
}

function teamStats(members: Member[], stats: LeaderStatsTable): TeamStats {
  const byTurn = {} as TeamStats['byTurn']
  for (const turn of TEAM_STAT_TURNS) {
    const values = {} as Record<TeamStatKey, TeamStatValue>
    for (const key of TEAM_STAT_KEYS) {
      const column = `${key}${turn}` as const
      const rows = members.flatMap(m => (m.stats?.[column] == null ? [] : [m.stats]))
      const known = rows.map(row => row[column]!)
      const total = known.length ? known.reduce((sum, v) => sum + v, 0) : null
      const average = total == null ? null : total / known.length
      const pool = stats.pool[column]
      values[key] = {
        average: average == null ? null : Math.round(average * 10) / 10,
        total: total == null ? null : Math.round(total * 10) / 10,
        index: average == null || !pool ? null : Math.round((average / pool) * 100),
        leaders: known.length,
        games: rows.reduce((sum, row) => sum + row[`n${turn}`], 0),
      }
    }
    byTurn[turn] = values
  }
  return { byTurn }
}

function contextFor(input: TeamCompositionInput, stats: LeaderStatsTable): Context {
  const kind: Kind = input.mode === 'ffa' ? 'ffa' : input.mode === '1v1' ? 'duel' : 'team'
  return { kind, size: kind === 'ffa' ? 1 : (input.teamSize ?? TEAM_SIZES[input.mode]), stats }
}

/** Team tags and combined leader stats for each team; works on partial drafts. */
export function analyzeTeamComposition(input: TeamCompositionInput): TeamComposition[] {
  const stats = input.stats ?? civggLeaderStats
  const leaders = input.leaders ?? getLeaderMap('live')
  const context = contextFor(input, stats)
  const teams: Member[][] = input.teams.map(team =>
    team.flatMap(id => {
      const leader = leaders.get(id)
      return leader ? [{ id, tags: new Set(leader.tags), stats: stats.leaders[id] }] : []
    }),
  )

  return teams.map((team, index) => {
    const others = teams.filter((_, i) => i !== index)
    const openSeats = Math.max(0, context.size - input.teams[index]!.length)
    const tags: TeamTag[] = []
    if (team.length) {
      for (const rule of RULES) {
        if (!rule.kinds.includes(context.kind)) continue
        const result = rule.evaluate(team, context, others, openSeats)
        if (!result) continue
        tags.push({
          id: rule.id,
          polarity: rule.polarity,
          strength: clampStrength(result.strength),
          leaderIds: result.leaderIds,
        })
      }
    }
    return { leaderIds: team.map(m => m.id), openSeats, tags, stats: teamStats(team, stats) }
  })
}
