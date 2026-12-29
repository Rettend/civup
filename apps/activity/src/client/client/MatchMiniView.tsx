import type { MatchBarState, MiniSeat, MiniViewMode } from './match-bar'
import { useLocation, useNavigate } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { getLeader } from '@civup/game'
import { Button } from '../components/ui/Button'
import { IconButton } from '../components/ui/IconButton'
import { resolveAssetUrl } from '../lib/asset-url'
import { openExternalLink } from '../platform/external-links'
import { connectionStatus, draftNow, draftStore, setGridOpen } from '../stores'
import { account } from './account'
import { t } from './i18n'
import { A } from './Link'
import {
  deriveMatchBar,
  deriveMiniSeats,
  isMatchPage,
  MINI_VIEW_PREFERENCE,
  miniSeatColumns,
  parseMiniViewMode,
} from './match-bar'
import { useMatches } from './MatchProvider'
import { readPreference, writePreference } from './preferences'
import { resultsPath } from './results'
import './match-mini-view.css'

const statusKeys = {
  lobby: 'lobby_title',
  your_bans: 'match_bar_your_bans',
  your_pick: 'match_bar_your_pick',
  picking: 'match_bar_picking',
  banning: 'match_bar_banning',
  submitted: 'match_bar_submitted',
  reveal: 'match_bar_reveal',
  map_vote: 'map_vote',
  vote_saved: 'match_bar_vote_saved',
  draft_complete: 'match_bar_draft_complete',
  swaps_open: 'match_bar_swaps_open',
  waiting_host: 'match_bar_waiting_host',
  game_lobby: 'match_bar_game_lobby',
  result_reported: 'result_reported',
  finalizing: 'match_bar_finalizing',
  reconnecting: 'reconnecting',
  draft: 'draft',
  match_scrapped: 'match_scrapped',
} as const

const actions = {
  open_match: { key: 'open_match', icon: 'i-ph-arrow-right-bold' },
  choose_bans: { key: 'match_bar_choose_bans', icon: 'i-ph-prohibit-bold' },
  choose_leader: { key: 'match_bar_choose_leader', icon: 'i-ph-crown-simple-bold' },
  vote: { key: 'match_bar_vote', icon: 'i-ph-map-trifold-bold' },
  checklist: { key: 'match_bar_checklist', icon: 'i-ph-list-checks-bold' },
  join_game: { key: 'match_bar_join_game', icon: 'i-ph-game-controller-bold' },
  results: { key: 'match_bar_results', icon: 'i-ph-trophy-bold' },
  retry: { key: 'retry', icon: 'i-ph-arrow-clockwise-bold' },
} as const

/** Floating view of the selected match for every page except the match's own. */
export default function MatchMiniView() {
  const matches = useMatches()
  const navigate = useNavigate()
  const location = useLocation()
  const [now, setNow] = createSignal(Date.now())
  const [dismissed, setDismissed] = createSignal<{ owner: string; sessionId: string } | null>(null)
  const [joinFailed, setJoinFailed] = createSignal(false)
  const [mode, setMode] = createSignal<MiniViewMode>(parseMiniViewMode(readPreference(MINI_VIEW_PREFERENCE)))
  const hidden = () => {
    const session = matches.selected()?.session
    return !session || isMatchPage(location.pathname, session)
  }
  const bar = createMemo(() =>
    deriveMatchBar({
      selected: matches.selected(),
      playerId: account()?.playerId ?? null,
      connection: connectionStatus(),
      draft: draftStore,
      now: draftNow(now()),
      dismissed: dismissed()?.owner === account()?.accountId ? dismissed()?.sessionId : null,
    }),
  )
  const state = () => (hidden() ? null : bar())
  const seats = createMemo(() =>
    hidden()
      ? []
      : deriveMiniSeats({
          selected: matches.selected(),
          playerId: account()?.playerId ?? null,
          draft: { state: draftStore.state, hiddenDraft: draftStore.hiddenDraft, previews: draftStore.previews },
        }),
  )
  const deadline = createMemo(() => state()?.deadline ?? null)
  createEffect(deadline, value => {
    if (value === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  })
  const collapsed = () => mode() === 'collapsed'
  const toggle = () => {
    const next = collapsed() ? 'expanded' : 'collapsed'
    setMode(next)
    writePreference(MINI_VIEW_PREFERENCE, next)
  }
  const dismiss = () => {
    const owner = account()?.accountId
    const value = state()
    if (owner && value?.dismissible) setDismissed({ owner, sessionId: value.sessionId })
  }
  /** A reported match opens its results screen; a scrapped one stays on the match page. */
  const results = () => {
    const session = matches.selected()?.session
    return session?.phase === 'reported' && session.matchId && session.sessionId === state()?.sessionId
      ? resultsPath(session.matchId)
      : null
  }
  const href = () => {
    const value = state()
    return (
      results() ??
      `/match/${encodeURIComponent(value?.sessionId ?? '')}/${value?.phase === 'lobby' ? 'draft' : (value?.phase ?? 'draft')}`
    )
  }
  const run = async () => {
    const value = state()
    if (!value?.action) return
    const path = `/match/${encodeURIComponent(value.sessionId)}`
    setJoinFailed(false)
    switch (value.action.kind) {
      case 'reconnect':
        await matches.reconnect()
        return
      case 'join': {
        const link = draftStore.steamLobbyLink
        const owner = account()?.accountId
        if (
          link &&
          !(await openExternalLink(link)) &&
          owner === account()?.accountId &&
          value.sessionId === state()?.sessionId
        )
          setJoinFailed(true)
        return
      }
      case 'choose':
      case 'vote':
        navigate(`${path}/draft`)
        onSettled(() => {
          const current = bar()
          if (current?.sessionId === value.sessionId && ['choose', 'vote'].includes(current.action?.kind ?? ''))
            setGridOpen(true)
        })
        return
      case 'game':
        navigate(`${path}/game`)
        return
      case 'result':
        navigate(results() ?? `${path}/result`)
        dismiss()
        return
      default:
        navigate(href())
    }
  }
  return (
    <Show when={state()}>
      {value => (
        <MatchMiniCard
          state={value()}
          seats={seats()}
          collapsed={collapsed()}
          href={href()}
          joinFailed={joinFailed()}
          onOpen={dismiss}
          onDismiss={dismiss}
          onToggle={toggle}
          onAction={() => void run()}
        />
      )}
    </Show>
  )
}

export interface MatchMiniCardProps {
  state: MatchBarState
  seats: MiniSeat[]
  collapsed: boolean
  href: string
  joinFailed?: boolean
  onOpen?: () => void
  onDismiss: () => void
  onToggle: () => void
  onAction: () => void
}

export function MatchMiniCard(props: MatchMiniCardProps) {
  const status = () => {
    const value = props.state
    const text = t(statusKeys[value.label])
    if (value.count !== undefined) return props.collapsed ? `${text} ${value.count}/${value.total}` : text
    if (value.actor)
      return `${'name' in value.actor ? value.actor.name : `${t('stats_team')} ${value.actor.team + 1}`}, ${text}`
    return text
  }
  const format = () => {
    const value = props.state
    return value.phase === 'lobby'
      ? [value.format, value.playType && t(value.playType === 'ranked' ? 'ranked' : 'normal')]
          .filter(Boolean)
          .join(', ')
      : t(({ lobby: 'lobby_title', draft: 'draft', game: 'game', result: 'result' } as const)[value.phase])
  }
  const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  return (
    <section
      class="match-mini"
      data-collapsed={props.collapsed || undefined}
      data-tone={props.state.tone}
      aria-label={t('home_your_match')}
    >
      <div class="match-mini-header">
        <A
          href={props.href}
          class="match-mini-status"
          aria-label={`${status()}, ${t('open_match')}`}
          onClick={() => props.onOpen?.()}
        >
          <span class="match-mini-dot" aria-hidden="true" />
          <span class="match-mini-text">
            <Show when={!props.collapsed}>
              <span class="match-mini-format">{format()}</span>
            </Show>
            <strong>{status()}</strong>
          </span>
        </A>
        <Show when={props.state.seconds !== undefined}>
          <span class="match-mini-time" aria-label={t('match_bar_time')}>
            {clock(props.state.seconds!)}
          </span>
        </Show>
        <Show when={props.state.dismissible}>
          <IconButton size="sm" side="top" label={t('match_bar_dismiss')} onClick={() => props.onDismiss()}>
            <span class="i-ph-x-bold" aria-hidden="true" />
          </IconButton>
        </Show>
        <IconButton
          size="sm"
          side="top"
          label={props.collapsed ? t('expand') : t('minimize')}
          aria-expanded={props.collapsed ? 'false' : 'true'}
          onClick={() => props.onToggle()}
        >
          <span class={props.collapsed ? 'i-ph-caret-up-bold' : 'i-ph-caret-down-bold'} aria-hidden="true" />
        </IconButton>
      </div>
      <Show when={!props.collapsed}>
        <Show when={props.seats.length}>
          <div class="match-mini-seats">
            <For each={miniSeatColumns(props.seats)} keyed={false}>
              {column => (
                <ul class="match-mini-column">
                  <For each={column()} keyed={seat => seat.key}>
                    {seat => <MiniSeatRow seat={seat()} />}
                  </For>
                </ul>
              )}
            </For>
          </div>
        </Show>
        <Show when={props.state.action}>
          {action => (
            <Button
              class="match-mini-action"
              variant={['open', 'result', 'reconnect'].includes(action().kind) ? 'secondary' : 'primary'}
              onClick={() => props.onAction()}
            >
              <span class={actions[action().label].icon} aria-hidden="true" />
              {t(actions[action().label].key)}
            </Button>
          )}
        </Show>
      </Show>
      <Show when={props.joinFailed}>
        <p role="alert" class="match-mini-error">
          {t('match_workspace_join_failed')}
        </p>
      </Show>
    </section>
  )
}

function MiniSeatRow(props: { seat: MiniSeat }) {
  const leader = () => {
    if (!props.seat.leaderId) return null
    try {
      return getLeader(props.seat.leaderId, draftStore.leaderDataVersion)
    } catch {
      return null
    }
  }
  const portrait = () => {
    const url = leader()?.portraitUrl
    return url ? (resolveAssetUrl(url) ?? url) : null
  }
  return (
    <li
      class="match-mini-seat"
      data-own={props.seat.own || undefined}
      data-open={props.seat.playerId === null || undefined}
      data-acting={props.seat.acting || undefined}
    >
      <Show
        when={props.seat.avatarUrl}
        fallback={
          <span class="match-mini-avatar" aria-hidden="true">
            <span class="i-ph-user-bold" />
          </span>
        }
      >
        {url => <img class="match-mini-avatar" src={url()} alt="" referrerpolicy="no-referrer" />}
      </Show>
      <span class="match-mini-name">{props.seat.name ?? t('open_seat')}</span>
      <Show
        when={portrait()}
        fallback={
          <Show when={props.seat.acting}>
            <span class="match-mini-acting" aria-hidden="true" />
          </Show>
        }
      >
        {url => (
          <img
            class="match-mini-leader"
            data-preview={props.seat.preview || undefined}
            src={url()}
            alt={leader()?.name ?? ''}
          />
        )}
      </Show>
    </li>
  )
}
