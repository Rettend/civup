import type { Seat, SettingRow } from './CivLobbyParts'
import type { GameMode, GameSettingsAgreement, GameSettingsValues } from '@civup/game'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { ALLIANCE_OPTIONS, getGameSettingsPreset, getLeader, getPresetRules, getSettingsAfterPreset } from '@civup/game'
import { ApiError } from '@civup/utils'
import { activityApiGet, activityApiPost } from '../lib/activity-request'
import { connectionStatus, draftStore } from '../stores'
import { subscribeSelectedNotifications } from '../stores/connection-store'
import {
  allianceRows,
  hutRow,
  isVictory,
  SeatRow,
  settingRow,
  SettingTiles,
  swapFor,
  victoryRows,
} from './CivLobbyParts'
import { t } from './i18n'
import { labels } from './MatchGameSettings'

const RETRY_MS = 10_000

interface LobbyContext {
  sessionId: string
  matchId: string
  host: boolean
  seats: {
    playerId: string
    lobbySlot: number
    civSlot?: number
    draftSeat: number
    team: number | null
    displayName: string | null
    leaderName: string | null
  }[]
  civLobby?: { version: number }
}

export interface ChecklistSession {
  sessionId: string
  matchId?: string | null
  mode: GameMode
  version: number
  phase: string
  gameSettings?: GameSettingsAgreement
}

/** The seats and settings to set by hand in Civ, in the order everyone in the match shares. */
export function CivChecklist(props: {
  session: ChecklistSession
  playerId: string | null
  member: boolean
  heading?: boolean
}) {
  const [context, setContext] = createSignal<LobbyContext | null>(null)
  const [pending, setPending] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const path = () => `/api/games/${encodeURIComponent(props.session.sessionId)}`
  let request = 0
  let active = false
  let retry: ReturnType<typeof setTimeout> | undefined
  const load = async () => {
    const current = ++request
    clearTimeout(retry)
    try {
      const value = await activityApiGet<LobbyContext>(`${path()}/lobby-context`)
      if (current === request) setContext(value)
    } catch (error) {
      if (current !== request) return
      console.error('Civ seats failed to load', error)
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500
      if (!refused && active) retry = setTimeout(() => void load(), RETRY_MS)
    }
  }
  const source = createMemo(() =>
    props.member &&
    props.playerId &&
    props.session.phase === 'active' &&
    props.session.gameSettings?.ruleset === 'standard' &&
    connectionStatus() === 'connected'
      ? `${props.playerId}:${props.session.sessionId}:${props.session.version}`
      : null,
  )
  createEffect(source, value => {
    if (!value) return
    active = true
    void load()
    const stop = subscribeSelectedNotifications(props.session.sessionId, message => {
      if (message.type === 'civ-lobby') void load()
    })
    return () => {
      active = false
      request++
      clearTimeout(retry)
      stop()
    }
  })
  const shared = () => {
    const value = context()
    return value?.sessionId === props.session.sessionId && value.matchId === props.session.matchId ? value : null
  }
  const seats = createMemo<Seat[]>(() => {
    const value = shared()
    if (!value) return draftSeats(props.playerId)
    return value.seats
      .map(seat => ({
        lobbySlot: seat.lobbySlot,
        place: seat.civSlot ?? seat.lobbySlot,
        draftSeat: seat.draftSeat,
        team: seat.team,
        player: seat.displayName,
        leader: draftStore.hiddenDraft ? '' : (seat.leaderName ?? ''),
        own: seat.playerId === props.playerId,
      }))
      .sort((a, b) => a.place - b.place)
  })
  const swap = async (a: number, b: number, version: number) => {
    const players = [a, b].map(slot => shared()?.seats.find(seat => seat.lobbySlot === slot)?.playerId)
    if (pending() || !players[0] || !players[1]) return
    const current = ++request
    setPending(true)
    setFailed(false)
    try {
      const value = await activityApiPost<LobbyContext>(`${path()}/civ-lobby`, {
        change: 'swap',
        a: players[0],
        b: players[1],
        version,
      })
      if (current === request) setContext(value)
    } catch (error) {
      console.error('Civ seat swap failed', error)
      setFailed(true)
      void load()
    } finally {
      setPending(false)
    }
  }
  return (
    <CivChecklistView
      seats={seats()}
      settings={settingRows(props.session, seats().length)}
      host={shared()?.host ?? false}
      order={shared()?.civLobby?.version ?? null}
      heading={props.heading}
      busy={pending()}
      failed={failed()}
      onSwap={(a, b, version) => void swap(a, b, version)}
    />
  )
}

export function CivChecklistView(props: {
  seats: Seat[]
  settings: SettingRow[]
  host: boolean
  order: number | null
  heading?: boolean
  busy: boolean
  failed: boolean
  onSwap: (a: number, b: number, version: number) => void
}) {
  const [swapping, setSwapping] = createSignal<{ seat: number; order: number } | null>(null)
  const from = () => (swapping()?.order === props.order ? (swapping()?.seat ?? null) : null)
  const swap = (seat: Seat) => {
    const kind = swapFor(props, from(), seat)
    if (kind === 'finish') props.onSwap(from()!, seat.lobbySlot, props.order!)
    setSwapping(kind === 'start' ? { seat: seat.lobbySlot, order: props.order! } : null)
  }
  return (
    <Show when={props.seats.length || props.settings.length}>
      <section class="civ-lobby civ-checklist" aria-label={t('game_setup')}>
        <Show when={props.heading}>
          <header class="civ-lobby-head">
            <h3>{t('lobby_civ')}</h3>
          </header>
        </Show>
        <Show when={props.seats.length}>
          <div class="civ-lobby-seats" onKeyDown={event => event.key === 'Escape' && setSwapping(null)}>
            <For each={props.seats} keyed={seat => seat.lobbySlot}>
              {seat => (
                <SeatRow
                  seat={seat()}
                  swap={swapFor(props, from(), seat())}
                  busy={props.busy}
                  onSwap={() => swap(seat())}
                />
              )}
            </For>
          </div>
        </Show>
        <Show when={props.failed}>
          <p class="civ-lobby-note" role="alert">
            {t('match_action_failed')}
          </p>
        </Show>
        <Show when={props.settings.length}>
          <SettingTiles rows={props.settings} />
        </Show>
      </section>
    </Show>
  )
}

/** Seats in the same order the server starts with, for moderators and modes without a saved order. */
function draftSeats(playerId: string | null): Seat[] {
  const state = draftStore.state
  return (state?.seats ?? [])
    .map((seat, index) => ({ seat, index, team: seat.team ?? null }))
    .sort((a, b) => (a.team ?? 0) - (b.team ?? 0) || a.index - b.index)
    .map(({ seat, index, team }, place) => ({
      lobbySlot: place,
      place,
      draftSeat: index,
      team,
      player: seat.displayName,
      leader: draftLeader(index),
      own: seat.playerId === playerId,
    }))
}

function draftLeader(index: number) {
  const id = draftStore.state?.picks.find(pick => pick.seatIndex === index)?.civId
  if (!id || draftStore.hiddenDraft) return ''
  try {
    return getLeader(id, draftStore.leaderDataVersion).name
  } catch {
    return ''
  }
}

const LISTS = new Set(['cityStates', 'bannedWonders', 'bannedPantheons'])

export function settingRows(
  session: Pick<ChecklistSession, 'matchId' | 'mode' | 'gameSettings'>,
  playerCount: number,
): SettingRow[] {
  const agreement = session.gameSettings
  if (!agreement) return []
  const values = getSettingsAfterPreset(agreement, {
    mode: session.mode,
    playerCount,
    mapVoteResult: draftStore.state?.matchId === session.matchId ? draftStore.mapVote.result : null,
  })
  const preset = getGameSettingsPreset(agreement.preset?.id)
  const rules = getPresetRules(preset?.id, session.mode)
  return [
    ...(preset ? [settingRow('preset', preset.label)] : []),
    ...(Object.keys(labels) as (keyof GameSettingsValues)[]).flatMap(field => {
      const value = values[field]
      if (value == null || isVictory(field) || field === 'hutTypes') return []
      if (field === 'hutFrequencyMultiplier' && value === 0) return [settingRow('huts', false)]
      return [{ ...settingRow(field, value), wide: LISTS.has(field) }]
    }),
    ...(rules
      ? allianceRows(
          ALLIANCE_OPTIONS.filter(({ id }) => rules.alliances[id] !== rules.mphAlliances.includes(id)).map(
            ({ id }) => ({ id, on: rules.alliances[id] }),
          ),
        )
      : []),
    ...victoryRows(
      (Object.keys(labels) as (keyof GameSettingsValues)[])
        .filter(field => isVictory(field) && values[field] != null)
        .map(field => ({ field, on: values[field] === true })),
    ),
    ...(values.hutTypes ? [hutRow('hutTypes', values.hutTypes)] : []),
  ]
}
