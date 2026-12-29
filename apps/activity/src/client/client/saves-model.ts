import type { CompanionState, SavedGame, SavedGamePlayer, SavedGames } from '../platform/companion'
import type { MessageKey } from './i18n'
import { invoke } from '@tauri-apps/api/core'
import { createEffect, createSignal } from 'solid-js'
import { companionState } from '../platform/companion'
import { t } from './i18n'
import { formatStatistic } from './StatisticsChart'

const PAGE = 20
const COLUMN = 4

export const MAX_ANALYSES = 60

// Saves and Habits share the same index, even when only the first page is visible.
let index: { revision: number; limit: number; request: Promise<SavedGames> } | undefined

export function readGames(revision: number, limit: number) {
  if (index?.revision === revision && index.limit >= limit) return index.request
  const request = invoke<SavedGames>('companion_games', { limit }).then(value => {
    if (!Array.isArray(value?.games)) throw new Error('Saved games response is not a list')
    return value
  })
  if (limit < MAX_ANALYSES) return request
  index = { revision, limit, request }
  void request.catch(() => {
    if (index?.request === request) index = undefined
  })
  return request
}

export interface RosterColumn {
  players: SavedGamePlayer[]
  more: number
}

/** The newest saved games, read again when Rust says they changed. */
export function createSavedGames() {
  const [limit, setLimit] = createSignal(PAGE)
  const [attempt, setAttempt] = createSignal(0)
  const [list, setList] = createSignal<SavedGames | null>(null)
  const [failed, setFailed] = createSignal(false)
  let latest = 0
  createEffect(
    () => {
      const state = companionState()
      return state
        ? `${limit()}:${state.gamesRevision ?? 0}:${attempt()}:${state.analyses?.length ? MAX_ANALYSES : PAGE}`
        : null
    },
    key => {
      if (key === null) return
      const request = ++latest
      const [count, revision, , minimum] = key.split(':').map(Number)
      void readGames(revision!, Math.max(count!, minimum!))
        .then(value => {
          if (request !== latest) return
          setList({ ...value, games: value.games.slice(0, count) })
          setFailed(false)
        })
        .catch(error => {
          if (request !== latest) return
          console.error('Saved games could not be read', error)
          setFailed(true)
        })
    },
  )
  return {
    list,
    failed,
    more: () => setLimit(value => value + PAGE),
    retry: () => setAttempt(value => value + 1),
  }
}

/** "4v4", "FFA 9", or "6 players" while the teams are unknown. */
export function savedModeLabel(game: SavedGame) {
  const count = game.players.length
  if (!count) return ''
  if (count === 1) return t('saves_player')
  const sizes = teamGroups(game).map(players => players.length)
  if (game.players.every(player => player.team != null) && sizes.some(size => size > 1))
    return sizes.sort((a, b) => b - a).join('v')
  if (game.analysis !== 'done') return t('saves_players', { count: formatStatistic(count) })
  return count === 2 ? '1v1' : t('saves_ffa', { count: formatStatistic(count) })
}

/** One column per team, otherwise two columns in seat order. */
export function savedRoster(game: SavedGame): RosterColumn[] {
  const teams = teamGroups(game)
  if (teams.length === 2 && teams.some(players => players.length > 1))
    return teams.map(players => ({ players, more: 0 }))
  const shown = game.players.slice(0, COLUMN * 2)
  return [
    { players: shown.slice(0, COLUMN), more: 0 },
    { players: shown.slice(COLUMN), more: game.players.length - shown.length },
  ].filter(column => column.players.length)
}

function teamGroups(game: SavedGame) {
  const teams = new Map<number, SavedGamePlayer[]>()
  for (const player of game.players) {
    const key = player.team ?? -1 - player.slot
    teams.set(key, [...(teams.get(key) ?? []), player])
  }
  return [...teams.entries()].sort(([a], [b]) => a - b).map(([, players]) => players)
}

export { savedMapName } from '@civup/analyzer/review-values'

/** True while every saved game is still needed, so new saves are refused. */
export function storageFull(state: CompanionState) {
  return state.preferences.record && (state.issues.includes('StorageFull') || state.error?.code === 'storage_full')
}

/** What the line by the title says. "Recording" only while Civ is open and saving every turn for CivUp. */
export function recordingStatus(state: CompanionState): { label: MessageKey; live: boolean; setup: boolean } | null {
  const status = (label: MessageKey, setup = false, live = false) => ({ label, setup, live })
  if (!state.preferences.record) return status('saves_recording_off', true)
  if (storageFull(state)) return null
  if (!state.status.available || !state.status.recording) return status('recording_stopped')
  const options = state.captureOptions
  if (!options) return null
  if (options.logging === null || options.frequency === null) return status('saves_no_settings', true)
  if (options.frequency !== 1) return status('saves_not_every_turn', true)
  if (!options.logging) return status('saves_logs_off', true)
  return options.running ? status('recording_active', false, true) : status('saves_ready')
}
