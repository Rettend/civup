import type { LobbyPreview } from '../platform/companion'
import type { Seat, SettingRow } from './CivLobbyParts'
import type { MessageKey } from './i18n'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { Button, buttonClass } from '~/client/components/ui/Button'
import { Dropdown } from '~/client/components/ui/Dropdown'
import { IconButton } from '~/client/components/ui/IconButton'
import { companion, companionBusy, companionState } from '../platform/companion'
import { differenceRows, SeatRow, SettingTiles, swapFor } from './CivLobbyParts'
import { t } from './i18n'
import { A } from './Link'

export interface CivLobbyActions {
  pair: (key: string) => void
  unpair: (key: string) => void
  apply: (key: string, revision: number) => void
  pick: (key: string, slot: number, seat: number | null) => void
  swap: (a: number, b: number, version: number) => void
  retry: (key: string) => void
}

/** Why there is no Civ lobby to show. */
export type LobbyAbsence = 'lost' | 'closed' | 'choose' | 'none' | 'failed' | 'disconnected'
const ABSENCE: Record<LobbyAbsence, MessageKey> = {
  lost: 'lobby_lost',
  closed: 'lobby_civ_closed',
  choose: 'lobby_choose_game',
  none: 'lobby_none',
  failed: 'lobby_unavailable',
  disconnected: 'bridge_disconnected',
}

const GONE_MS = 5_000
const WAITING_MS = 5_000
/** Long enough to see the last check, and for the next step to start. */
const SETTLE_MS = 700

/** The Civ lobby of one match. The app links and follows it without this page. */
export function useCivLobby(session: () => string | null) {
  const game = () => companionState()?.game
  const current = () => {
    const lobby = game()?.lobby
    return lobby && lobby.sessionId === session() ? lobby : null
  }
  const reported = createMemo(() => Boolean(session() && game()?.lobbyAvailable))
  const [open, setOpen] = createSignal(untrack(reported))
  createEffect(reported, value => {
    if (value) {
      setOpen(true)
      return
    }
    const timer = setTimeout(() => setOpen(false), GONE_MS)
    return () => clearTimeout(timer)
  })
  const lobby = createMemo<LobbyPreview | null>(previous => {
    const value = current()
    if (value) return value
    return open() && previous?.sessionId === session() ? previous : null
  })
  const absence = (): LobbyAbsence => {
    const value = game()
    if (open()) return 'failed'
    if (value?.lost) return 'lost'
    if (companionState()?.captureOptions?.running === false || value?.gameRunning === false) return 'closed'
    if (!value?.connected && value?.error) return 'disconnected'
    if (!value?.connected && (value?.bothVersions || (value?.candidates?.length ?? 0) > 1)) return 'choose'
    return 'none'
  }
  return { open, lobby, absence, loading: () => open() && !lobby() && !game()?.lobby && !game()?.lobbyFailed }
}

export function CivLobby(props: { sessionId: string; state: ReturnType<typeof useCivLobby> }) {
  const game = () => companionState()?.game
  const actions: CivLobbyActions = {
    pair: key => void companion.lobby(props.sessionId, { kind: 'pair', key }),
    unpair: key => void companion.lobby(props.sessionId, { kind: 'unpair', key }),
    apply: (key, revision) => void companion.lobby(props.sessionId, { kind: 'apply', key, revision }),
    pick: (key, slot, seat) => void companion.lobby(props.sessionId, { kind: 'pick', key, slot, seat }),
    swap: (a, b, version) => void companion.lobby(props.sessionId, { kind: 'swap', a, b, version }),
    retry: key => void companion.lobby(props.sessionId, { kind: 'retry', key }),
  }
  return (
    <CivLobbyView
      lobby={props.state.lobby()}
      absence={props.state.loading() ? null : props.state.absence()}
      busy={Boolean(companionBusy() || game()?.pending)}
      retrying={companionBusy()}
      gameBound={Boolean(game()?.bound)}
      pairBlocked={Boolean(game()?.paired && !game()?.owned)}
      pending={Boolean(game()?.pending)}
      differs={['rejected', 'partial', 'error', 'not_editable'].includes(game()?.result?.code ?? '')}
      actions={actions}
    />
  )
}

/** The Civ lobby against the finished draft: who is seated where, and which settings still differ. */
export function CivLobbyView(props: {
  lobby: LobbyPreview | null
  absence: LobbyAbsence | null
  busy: boolean
  retrying: boolean
  /** The game is linked to a recording, so the lobby cannot be unlinked here. */
  gameBound: boolean
  pairBlocked: boolean
  pending: boolean
  differs: boolean
  actions: CivLobbyActions
}) {
  // While Civ takes the changes, the rows and tiles from the click stay in place.
  const [clicked, setClicked] = createSignal<{ lobby: LobbyPreview; rows: SettingRow[]; differs: boolean } | null>(null)
  const held = () => (clicked()?.lobby.sessionId === props.lobby?.sessionId ? clicked() : null)
  const left = createMemo(() => differenceRows(props.lobby?.differences ?? []))
  const rows = () => held()?.rows ?? left()
  const differs = () => held()?.differs ?? (props.differs && (!props.lobby?.applied || left().length > 0))
  const seats = () => {
    const now = props.lobby?.seats ?? []
    return (
      held()?.lobby.seats.map(before => {
        const seat = now.find(other => other.lobbySlot === before.lobbySlot)
        // A computer is gone for a moment when the map changes.
        return seat && (seat.status !== 'missing' || before.status === 'missing') ? seat : before
      }) ?? now
    )
  }
  const apply = (value: LobbyPreview) => {
    setClicked({ lobby: value, rows: left(), differs: differs() })
    props.actions.apply(value.key, value.revision)
  }
  createEffect(
    () => held() !== null && !props.busy && !props.lobby?.follow,
    finished => {
      if (!finished) return
      const timer = setTimeout(() => setClicked(null), SETTLE_MS)
      return () => clearTimeout(timer)
    },
  )
  const [slow, setSlow] = createSignal(false)
  createEffect(
    () => props.pending && !props.lobby?.follow,
    waiting => {
      if (!waiting) return
      const timer = setTimeout(() => setSlow(true), WAITING_MS)
      return () => {
        clearTimeout(timer)
        setSlow(false)
      }
    },
  )
  const people = () => held()?.lobby.people ?? props.lobby?.people ?? []
  const ready = () => seats().filter(seat => seat.status === 'matched').length
  const total = () => seats().length
  const [swapping, setSwapping] = createSignal<{ seat: number; order: number } | null>(null)
  const from = () => (swapping()?.order === props.lobby?.order ? (swapping()?.seat ?? null) : null)
  const swap = (lobby: LobbyPreview, seat: Seat) => {
    const kind = swapFor(lobby, from(), seat)
    if (kind === 'finish') props.actions.swap(from()!, seat.lobbySlot, lobby.order!)
    setSwapping(kind === 'start' ? { seat: seat.lobbySlot, order: lobby.order! } : null)
  }
  return (
    <section class="civ-lobby" aria-label={t('lobby_civ')}>
      <header class="civ-lobby-head">
        <h3>{t('lobby_civ')}</h3>
        <Show when={props.lobby}>
          {lobby => (
            <>
              <span
                class="civ-lobby-count cu-num"
                data-tone={ready() === total() ? 'good' : 'warn'}
                role="img"
                aria-label={t('lobby_matched_count', { ready: String(ready()), total: String(total()) })}
              >
                <span class="i-ph:check-circle-fill" aria-hidden="true" />
                {ready()}/{total()}
              </span>
              <Show
                when={lobby().bound}
                fallback={
                  <Show when={!lobby().link && !props.pending}>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={props.busy || props.gameBound || props.pairBlocked}
                      onClick={() => props.actions.pair(lobby().key)}
                    >
                      {t('lobby_pair')}
                    </Button>
                  </Show>
                }
              >
                <span class="civ-lobby-link">
                  <span class="i-ph:link-simple-bold" aria-hidden="true" />
                  {t('lobby_linked')}
                </span>
                <Show when={!props.gameBound}>
                  <IconButton
                    label={t('bridge_unpair')}
                    size="sm"
                    disabled={props.busy}
                    onClick={() => props.actions.unpair(lobby().key)}
                  >
                    <span class="i-ph:link-break" aria-hidden="true" />
                  </IconButton>
                </Show>
              </Show>
            </>
          )}
        </Show>
        <Show when={!props.lobby && props.absence}>
          {absence => (
            <span class="civ-lobby-absence" role="status">
              {t(ABSENCE[absence()])}
            </span>
          )}
        </Show>
        <div class="civ-lobby-spacer">
          <Show when={slow() && props.lobby}>
            {lobby => (
              <>
                <span class="civ-lobby-waiting" role="status">
                  {t('bridge_waiting')}
                </span>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={props.retrying}
                  onClick={() => props.actions.retry(lobby().key)}
                >
                  {t('retry')}
                </Button>
              </>
            )}
          </Show>
        </div>
        <Show when={!props.lobby && props.absence === 'choose'}>
          <A class={buttonClass('secondary', 'sm')} href="/settings/game">
            {t('settings')}
          </A>
        </Show>
        <Show when={props.lobby}>
          {lobby => (
            <Show when={held() || lobby().host || !lobby().applied}>
              <Button
                class="civ-lobby-apply"
                variant="primary"
                size="sm"
                aria-busy={held() ? 'true' : undefined}
                disabled={Boolean(held()) || props.busy || !lobby().bound || !lobby().editable}
                onClick={() => apply(lobby())}
              >
                <span class="civ-lobby-apply-label">{t('lobby_apply')}</span>
                <Show when={held()}>
                  <span class="civ-lobby-apply-progress i-gg:spinner animate-spin" aria-hidden="true" />
                </Show>
              </Button>
            </Show>
          )}
        </Show>
      </header>
      <Show when={props.lobby}>
        {lobby => (
          <>
            <div class="civ-lobby-seats" onKeyDown={event => event.key === 'Escape' && setSwapping(null)}>
              <For each={seats()} keyed={seat => seat.lobbySlot}>
                {seat => (
                  <SeatRow
                    seat={seat()}
                    swap={swapFor(lobby(), from(), seat())}
                    busy={props.retrying}
                    onSwap={() => swap(lobby(), seat())}
                  />
                )}
              </For>
            </div>
            <Show when={people().length}>
              <div class="civ-lobby-people">
                <For each={people()} keyed={person => person.slot}>
                  {person => (
                    <div class="civ-lobby-person">
                      <span class="cu-num">
                        {t('recording_slot')} {person().slot + 1}
                      </span>
                      <Dropdown
                        ariaLabel={`${t('recording_slot')} ${person().slot + 1}`}
                        disabled={props.retrying}
                        value={String(person().seat ?? '')}
                        options={[
                          { value: '', label: t('lobby_choose_player') },
                          ...lobby()
                            .seats.filter(seat => seat.status === 'missing' || seat.lobbySlot === person().seat)
                            .map(seat => ({ value: String(seat.lobbySlot), label: seat.player ?? t('player') })),
                        ]}
                        onChange={seat =>
                          props.actions.pick(lobby().key, person().slot, seat === '' ? null : Number(seat))
                        }
                      />
                    </div>
                  )}
                </For>
              </div>
            </Show>
            <Show when={rows().length}>
              <SettingTiles rows={rows()} left={held() ? left() : undefined} />
            </Show>
            <Show when={differs()}>
              <p class="civ-lobby-note" role="status">
                {t('bridge_differences')}
              </p>
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}
