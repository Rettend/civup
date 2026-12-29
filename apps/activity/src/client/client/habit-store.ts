// Reads the player's recorded games on this computer and keeps their goals here too. Nothing is sent to the server.
import type { AcceptedGoal, DismissedGoal, Goal, OwnGame } from './habit-model'
import type { BenchmarkData } from './pace-review'
import { invoke } from '@tauri-apps/api/core'
import { createSignal } from 'solid-js'
import { unpackPace } from '@civup/analyzer/postgame'
import { account } from './account'
import { benchmarkReferences, loadBenchmarks } from './benchmarks'
import { distinctGames, measureId, ownGame } from './habit-model'
import { readPreference, writePreference } from './preferences'
import { MAX_ANALYSES, readGames } from './saves-model'

interface SavedHabits {
  goals: AcceptedGoal[]
  dismissed: DismissedGoal[]
}

const EMPTY: SavedHabits = { goals: [], dismissed: [] }
const storageKey = () => `habits.${account()?.playerId ?? 'local'}`

function readSaved(key: string): SavedHabits {
  try {
    const value = JSON.parse(readPreference(key) ?? '{}') as Partial<SavedHabits>
    return {
      goals: Array.isArray(value.goals) ? value.goals : [],
      dismissed: Array.isArray(value.dismissed) ? value.dismissed : [],
    }
  } catch {
    return EMPTY
  }
}

const [version, setVersion] = createSignal(0)

export function savedHabits(): SavedHabits {
  version()
  return readSaved(storageKey())
}

function save(change: (value: SavedHabits) => SavedHabits) {
  const key = storageKey()
  writePreference(key, JSON.stringify(change(readSaved(key))))
  setVersion(value => value + 1)
}

export const acceptGoal = (goal: Goal, games: readonly OwnGame[]) =>
  save(value => ({
    ...value,
    goals: [...value.goals, { ...goal, acceptedAt: Date.now(), before: games.map(game => game.key) }],
  }))

export const dismissGoal = (goal: Goal) =>
  save(value => ({
    ...value,
    dismissed: [
      ...value.dismissed.filter(
        entry => entry.id !== measureId(goal) || entry.mode !== goal.mode || entry.speed !== goal.speed,
      ),
      { id: measureId(goal), mode: goal.mode, speed: goal.speed, at: Date.now() },
    ],
  }))

export const removeGoal = (goal: AcceptedGoal) =>
  save(value => ({
    ...value,
    goals: value.goals.filter(entry => entry.acceptedAt !== goal.acceptedAt || measureId(entry) !== measureId(goal)),
  }))

export function recordedGame(id: string, at: number, report: unknown, self: number | null): OwnGame | null {
  if (self == null) return null
  const section = unpackPace((report as { pace?: unknown }).pace)
  return section ? ownGame(id, at, section, self) : null
}

const read = new Map<string, OwnGame | null>()
let latest: { key: string; games: Promise<OwnGame[]> } | undefined

export function loadRecordedGames(analyses: readonly { id: string; at: number }[], revision: number) {
  const wanted = analyses.slice(0, MAX_ANALYSES)
  const key = JSON.stringify([revision, wanted])
  if (latest?.key === key) return latest.games
  const games = load(wanted, revision)
  latest = { key, games }
  void games.catch(() => {
    if (latest?.games === games) latest = undefined
  })
  return games
}

async function load(wanted: { id: string; at: number }[], revision: number) {
  if (!wanted.length) return []
  let list = await readGames(revision, MAX_ANALYSES)
  // Newer games without an analysis can push the oldest review past the first batch.
  if (list.total > list.games.length && wanted.some(({ id }) => !list.games.some(game => game.reviewId === id))) {
    list = await readGames(revision, Math.min(1000, list.total))
  }
  const slots = new Map(list.games.map(game => [game.reviewId, game.self]))
  const found: OwnGame[] = []
  for (const { id, at } of wanted) {
    const self = slots.get(id)
    if (self == null) continue
    const key = `${id}:${at}:${self}`
    if (!read.has(key)) {
      try {
        const { report } = JSON.parse(await invoke<string>('companion_analysis', { id }))
        read.set(key, recordedGame(id, at, report, self))
      } catch (error) {
        console.error('A recorded game could not be read', error)
        continue
      }
    }
    const game = read.get(key)
    if (game) found.push(game)
  }
  return distinctGames(found)
}

export async function habitBenchmarks(games: readonly OwnGame[]): Promise<(game: OwnGame) => BenchmarkData> {
  const references = await benchmarkReferences()
  const kind = (game: OwnGame) => `${game.leader}|${game.mode}|${game.speed}`
  const kinds = new Map(games.map(game => [kind(game), game]))
  const entries = await Promise.all(
    [...kinds].map(async ([key, { leader, mode, speed }]) => {
      const benchmarks = await loadBenchmarks({ leader, mode, speed, rankBand: null })
      return [key, { benchmarks, references }] as const
    }),
  )
  const data = new Map(entries)
  return game => data.get(kind(game)) ?? { benchmarks: [], references }
}
