import type { Benchmark, BenchmarkMode, RankBand } from '../../client/pace/types'
import type { LeaderPage, PublicRead } from '../../client/public-data'
import type { LeaderGuideData } from '@civup/analyzer/leader-guide'
import { createEffect, createSignal } from 'solid-js'
import { loadBenchmarks } from '../../client/benchmarks'
import { readLeaders, statisticsQuery } from '../../client/public-data'
import { CIV_ICON_FILES } from '../icons/civ-icon-manifest'
import { districtType, governmentType, GOVERNOR_ICON, governorType, wonderType } from '../stats/game-types'

export interface LeaderFigures {
  picks: number
  /** Percentages from 0 to 100. */
  winRate: number | null
  pickRate: number | null
  /** The middle leader's pick rate, to compare with. */
  medianPickRate: number | null
}

let bundled: Promise<LeaderGuideData> | undefined
/** Openers and timings built by `packages/civup-analyzer/scripts/leader-guide.ts`. */
export function loadLeaderGuide(): Promise<LeaderGuideData> {
  bundled ??= import('virtual:civup/leader-guide')
    .then(file => file.default)
    .catch(error => {
      bundled = undefined
      throw error
    })
  return bundled
}

export function createLeaderGuideRead(override: () => LeaderGuideData | undefined) {
  const [state, setState] = createSignal<PublicRead<LeaderGuideData>>({ status: 'loading' })
  createEffect(override, value => {
    if (value) {
      setState({ status: 'ready', data: value })
      return
    }
    let active = true
    loadLeaderGuide().then(
      data => active && setState({ status: 'ready', data }),
      error => {
        console.error('Leader guide failed to load', error)
        if (active) setState({ status: 'error' })
      },
    )
    return () => {
      active = false
    }
  })
  return state
}

export interface TargetQuery {
  leader: string
  mode: BenchmarkMode | null
  rankBand: RankBand | null
  speed: string
}
/** Comparison curves for a leader, or undefined while they load. */
export function createLeaderBenchmarks(query: () => TargetQuery | null, override: () => Benchmark[] | undefined) {
  const [state, setState] = createSignal<Benchmark[] | undefined>(undefined)
  createEffect(
    () => ({ target: query(), given: override() }),
    ({ target, given }) => {
      setState(given)
      if (!target || given) return
      let active = true
      loadBenchmarks(target).then(
        rows => active && setState(rows),
        error => {
          console.error('Leader targets failed to load', error)
          if (active) setState([])
        },
      )
      return () => {
        active = false
      }
    },
  )
  return state
}

const statsCache = new Map<string, Promise<LeaderPage['items'] | null>>()

/** The leaders page rows for a mode; FFA has no board of its own and uses all modes. */
export function leaderStatsScope(mode: BenchmarkMode | null) {
  return mode && mode !== 'ffa' ? mode : 'all'
}

async function readLeaderRows(scope: string): Promise<LeaderPage['items'] | null> {
  const result = await readLeaders(
    `/leaders${statisticsQuery({ scope, sort: 'picks', limit: '200' })}`,
    new AbortController().signal,
  )
  if (result.status !== 'ready') return null
  return result.data.ready ? result.data.items : []
}

export async function loadLeaderFigures(scope: string, leaderId: string): Promise<LeaderFigures | null> {
  let request = statsCache.get(scope)
  if (!request) statsCache.set(scope, (request = readLeaderRows(scope)))
  const rows = await request
  if (!rows) statsCache.delete(scope)
  const row = rows?.find(candidate => candidate.leaderId === leaderId)
  if (!rows || !row?.picks) return null
  const rates = rows.flatMap(candidate => candidate.pickRate ?? []).sort((a, b) => a - b)
  return {
    picks: row.picks,
    winRate: row.firstPlaceRate,
    pickRate: row.pickRate,
    medianPickRate: rates[Math.floor(rates.length / 2)] ?? null,
  }
}

const SMALL_WORDS = new Set(['of', 'the', 'and', 'a', 'to', 'in', 'on'])
function humanize(key: string) {
  return key
    .replace(/^[A-Z]+_/, '')
    .toLowerCase()
    .split('_')
    .map((word, index) => (index > 0 && SMALL_WORDS.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
}

/** Name and `CivIcon` id for a game type key from the guide data. */
export function guideItem(key: string): { name: string; icon: string } {
  const governor = governorType(key)
  if (governor) return { name: governor.name, icon: governor.icon }
  const known = districtType(key) ?? governmentType(key) ?? wonderType(key)
  const icon = `ICON_${key}`
  const fallback = key.startsWith('GOVERNOR_')
    ? GOVERNOR_ICON
    : key.startsWith('DISTRICT_')
      ? 'ICON_DISTRICT'
      : 'ICON_PRODUCTION'
  return { name: known?.name ?? humanize(key), icon: icon in CIV_ICON_FILES ? icon : (known?.icon ?? fallback) }
}
