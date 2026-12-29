// Synthetic guide data: one leader with everything, and the rest with only the all-leader fallbacks.
import type { LeaderFigures } from '../components/leader-guide/leader-guide-data'
import type { LeaderGuideChoice, LeaderGuideData } from '@civup/analyzer/leader-guide'
import type { Benchmark, BenchmarkCohort } from '@civup/analyzer/pace/benchmarks'

const choice = (
  key: string,
  n: number,
  share: number,
  winRate: number | null,
  medianTurn: number,
): LeaderGuideChoice => ({ keys: key.split('>'), n, share, decided: n, winRate, medianTurn })

export const LEADER_GUIDE_FIXTURE: LeaderGuideData = {
  speed: 'GAMESPEED_ONLINE',
  entries: [
    {
      leader: 'LEADER_GITARJA',
      mode: 'squad',
      games: 48,
      openers: [
        {
          id: 'firstDistrict',
          choices: [choice('DISTRICT_HARBOR', 43, 0.896, 0.579, 22), choice('DISTRICT_HOLY_SITE', 5, 0.104, 0.6, 18)],
        },
        {
          id: 'districtOrder',
          choices: [
            choice('DISTRICT_HARBOR>DISTRICT_GOVERNMENT>DISTRICT_CAMPUS', 13, 0.27, 0.62, 33),
            choice('DISTRICT_HARBOR>DISTRICT_CAMPUS>DISTRICT_GOVERNMENT', 9, 0.19, 0.44, 31),
          ],
        },
        {
          id: 'pantheon',
          choices: [
            choice('BELIEF_RELIGIOUS_SETTLEMENTS', 32, 0.667, 0.571, 12),
            choice('BELIEF_GOD_OF_THE_SEA', 11, 0.229, 0.6, 13),
          ],
        },
        {
          id: 'firstGovernment',
          choices: [
            choice('GOVERNMENT_AUTOCRACY', 34, 0.708, 0.6, 31),
            choice('GOVERNMENT_CLASSICAL_REPUBLIC', 10, 0.208, 0.44, 31),
          ],
        },
        {
          id: 'firstGovernor',
          choices: [
            choice('GOVERNOR_THE_CARDINAL', 39, 0.813, 0.588, 23),
            choice('GOVERNOR_THE_RESOURCE_MANAGER', 3, 0.063, null, 25),
          ],
        },
      ],
      phases: [
        { id: 'early', n: 18, winRate: 0.61 },
        { id: 'mid', n: 20, winRate: 0.55 },
        { id: 'late', n: 10, winRate: 0.44 },
      ],
      timings: [
        { id: 'secondCity', n: 48, p50: 14 },
        { id: 'pantheon', n: 48, p50: 12 },
        { id: 'firstDistrict', n: 48, p50: 22 },
        { id: 'earlyEmpire', n: 46, p50: 23 },
        { id: 'firstGovernment', n: 48, p50: 31 },
        { id: 'politicalPhilosophy', n: 44, p50: 34 },
        { id: 'governmentPlaza', n: 40, p50: 28 },
        { id: 'religion', n: 21, p50: 46 },
      ],
    },
    {
      leader: '*',
      mode: 'squad',
      games: 640,
      openers: [],
      phases: [],
      timings: [
        { id: 'secondCity', n: 640, p50: 15 },
        { id: 'pantheon', n: 640, p50: 14 },
        { id: 'firstDistrict', n: 640, p50: 24 },
        { id: 'earlyEmpire', n: 610, p50: 25 },
        { id: 'firstGovernment', n: 632, p50: 33 },
        { id: 'politicalPhilosophy', n: 590, p50: 36 },
        { id: 'governmentPlaza', n: 540, p50: 34 },
        { id: 'religion', n: 210, p50: 47 },
      ],
    },
  ],
}

const CURVES = [
  ['cities', 1, 0.14, 1],
  ['population', 2, 0.6, 1],
  ['science', 3, 0.35, 1.45],
  ['culture', 2, 0.3, 1.35],
  ['production', 6, 0.9, 1.3],
  ['food', 5, 0.8, 1.15],
  ['gold', 5, 0.3, 1.35],
  ['faith', 1, 0.2, 1.3],
] as const

function curves(cohort: BenchmarkCohort, n: number, scale: number): Benchmark[] {
  return CURVES.map(([metric, start, step, shape]) => ({
    cohort,
    metric,
    points: Array.from({ length: 90 }, (_, index) => {
      const turn = index + 1
      const p50 = Math.round((start + step * turn ** shape) * scale * 10) / 10
      const games = turn <= 60 ? n : Math.max(0, n - (turn - 60))
      return { turn, n: games, p25: p50 * 0.8, p50, p75: p50 * 1.22 }
    }),
  }))
}

export function leaderGuideBenchmarks(leader: string): Benchmark[] {
  const cohort = { mode: 'squad', rankBand: null, speed: 'GAMESPEED_ONLINE', source: 'civup' } as const
  return [
    ...(leader === 'LEADER_GITARJA'
      ? [...curves({ ...cohort, leader, rankBand: 'gladiator' }, 48, 1), ...curves({ ...cohort, leader }, 90, 1.05)]
      : []),
    ...curves({ ...cohort, leader: '*' }, 640, 0.95),
  ]
}

const FIGURES: Record<string, LeaderFigures> = {
  'indonesia-gitarja': { picks: 48, winRate: 56.3, pickRate: 30, medianPickRate: 12 },
  'greece-pericles': { picks: 6, winRate: 33.3, pickRate: 4, medianPickRate: 12 },
}
export const leaderGuideFigures = (id: string) => FIGURES[id] ?? null
