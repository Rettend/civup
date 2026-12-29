import type { Benchmark, LivePace, BenchmarkMode, RankBand } from './types'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createEffect, createMemo, createSignal, onSettled } from 'solid-js'
import { isDesktop } from '../../platform/desktop-platform'
import { loadBenchmarks } from '../benchmarks'
import { useArmyGroup } from './army-group'

const [livePace, setLivePace] = createSignal<LivePace | null>(null)
let watching = false

export { livePace }

/** The comparisons for the running game, with the mode and rank they were loaded for. */
export function usePaceBenchmarks(mode: () => BenchmarkMode | null, rankBand: () => RankBand | null) {
  const [loaded, setLoaded] = createSignal<LoadedBenchmarks | null>(null)
  // Memos keep one turn's repeated updates from starting the load again.
  const leader = createMemo(() => livePace()?.leader)
  const speed = createMemo(() => livePace()?.speed)
  const wantedMode = createMemo(() => mode())
  const wantedRank = createMemo(() => rankBand())
  const group = useArmyGroup(livePace, wantedMode)
  const selectedArmy = createMemo(() => {
    const value = group.value()
    return value === 'all' ? undefined : value
  })
  const turn = createMemo(() => livePace()?.rows.at(-1)?.turn)
  createEffect(
    () => ({
      leader: leader(),
      speed: speed(),
      mode: wantedMode(),
      rankBand: wantedRank(),
      turn: turn(),
      army: selectedArmy(),
    }),
    ({ leader, speed, mode, rankBand, army }) => {
      if (!leader || !speed) return
      let current = true
      // Every turn asks again, so a failed read is made up for. The loader's cache spares the server.
      void loadBenchmarks({ leader, speed, mode, rankBand, army })
        .then(rows => {
          if (!current) return
          const next = { leader, speed, mode, rankBand, army, rows }
          setLoaded(shown => (shown && lostServerRows(shown, next) ? shown : next))
        })
        .catch(error => console.error('Pace comparisons failed', error))
      return () => {
        current = false
      }
    },
  )
  // Another group, mode or rank in the same game replaces the comparison only once it has loaded.
  return createMemo(() => {
    const value = loaded()
    const comparison =
      value && value.leader === leader() && value.speed === speed()
        ? value
        : { mode: wantedMode(), rankBand: wantedRank(), army: selectedArmy(), rows: [] }
    return {
      ...comparison,
      group: comparison.mode
        ? {
            value: comparison.army ?? ('all' as const),
            auto: group.locked() !== (comparison.army ?? 'all'),
            onChange: group.choose,
          }
        : undefined,
    }
  })
}

interface LoadedBenchmarks {
  army?: Benchmark['cohort']['army']
  leader: string
  speed: string
  mode: BenchmarkMode | null
  rankBand: RankBand | null
  rows: Benchmark[]
}

/** A failed read gives only the shipped rows, which must not replace the server's for the same comparison. */
function lostServerRows(shown: LoadedBenchmarks, next: LoadedBenchmarks) {
  const served = (value: LoadedBenchmarks) => value.rows.some(row => row.cohort.source === 'civup')
  const same = (['leader', 'speed', 'mode', 'rankBand', 'army'] as const).every(key => shown[key] === next[key])
  return same && served(shown) && !served(next)
}

export function watchLivePace() {
  if (watching || !isDesktop()) return
  watching = true
  let received = false
  void listen<LivePace>('live-pace', event => {
    received = true
    setLivePace(event.payload)
  }).catch(error => console.error('Live pace listener failed', error))
  void invoke<LivePace | null>('live_pace')
    .then(value => {
      if (value && !received) setLivePace(value)
    })
    .catch(error => console.error('Live pace read failed', error))
}

export function openPaceOverlay() {
  void invoke<void>('pace_overlay').catch(error => console.error('Pace overlay failed to open', error))
}

const MATCH_KEY = 'civup:pace-match'
/** A match that is older than any game belongs to an earlier one. */
const MATCH_AGE_MS = 12 * 60 * 60_000

interface PaceMatch {
  gameId?: string | null
  sessionId: string
  leader: string
  mode: BenchmarkMode | null
  rankBand: RankBand | null
  at: number
}

/** Tells the overlay, which has its own window, what the match page compares the player with. */
export function useSharePaceMatch(
  mode: () => BenchmarkMode | null,
  rankBand: () => RankBand | null,
  session: () => string,
) {
  const leader = createMemo(() => livePace()?.leader)
  const gameId = createMemo(() => livePace()?.gameId)
  let sharedGame: Pick<PaceMatch, 'sessionId' | 'gameId'> | undefined
  const linkedSession = createMemo(() => livePace()?.sessionId)
  const wantedMode = createMemo(() => mode())
  const wantedRank = createMemo(() => rankBand())
  createEffect(
    () => ({
      leader: leader(),
      gameId: gameId(),
      sessionId: session(),
      linked: linkedSession(),
      mode: wantedMode(),
      rankBand: wantedRank(),
    }),
    ({ linked, ...match }) => {
      if (!match.leader || (linked && linked !== match.sessionId) || (!linked && !match.gameId)) return
      if (!linked && sharedGame?.sessionId === match.sessionId && sharedGame.gameId !== match.gameId) return
      if (match.gameId) sharedGame = { sessionId: match.sessionId, gameId: match.gameId }
      localStorage.setItem(MATCH_KEY, JSON.stringify({ ...match, at: Date.now() }))
    },
  )
}

export function useSharedPaceMatch() {
  const [match, setMatch] = createSignal(readPaceMatch())
  onSettled(() => {
    const read = () => setMatch(readPaceMatch())
    window.addEventListener('storage', read)
    return () => window.removeEventListener('storage', read)
  })
  return () => {
    const current = livePace()
    const native = current?.match
    const shared = match()
    if (!current || !shared || shared.leader !== current.leader || Date.now() - shared.at >= MATCH_AGE_MS) return native
    if (current.sessionId && current.sessionId !== shared.sessionId) return native
    if (current.gameId && current.gameId !== shared.gameId) return native
    if (!current.gameId && !current.sessionId) return native
    if (native?.mode && shared.mode && native.mode !== shared.mode) return native
    return { mode: native?.mode ?? shared.mode, rankBand: native?.rankBand ?? shared.rankBand }
  }
}

function readPaceMatch(): PaceMatch | null {
  try {
    return JSON.parse(localStorage.getItem(MATCH_KEY) ?? 'null') as PaceMatch | null
  } catch {
    return null
  }
}
