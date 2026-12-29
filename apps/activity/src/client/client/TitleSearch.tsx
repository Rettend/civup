import type { PublicMatch } from './public-data'
import type { SearchAction, SearchLeader, SearchPlayer } from './title-search'
import type { GameMode } from '@civup/game'
import type { JSX } from '@solidjs/web'
import { useNavigate } from '@solidjs/router'
import { createEffect, createMemo, createSignal, createUniqueId, For, onSettled, Show } from 'solid-js'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import { modeLine, timeAgo } from '../components/stats/format'
import { LeaderPortrait, PlayerAvatar } from '../components/stats/Identity'
import { isDesktop } from '../platform/desktop-platform'
import { account } from './account'
import { t } from './i18n'
import { useMatches } from './MatchProvider'
import { lobbyPreset } from './preferences'
import {
  isUsernameQuery,
  matchActions,
  matchIdFromQuery,
  matchLeaders,
  mergePlayers,
  useSearchServices,
} from './title-search'

/** Wait this long after typing before asking the server. */
const DEBOUNCE_MS = 200
const PLAYER_MINIMUM = 2

interface SearchOption {
  id: string
  content: () => JSX.Element
  select: () => void
}

interface SearchGroup {
  key: string
  label: string
  options: SearchOption[]
}

interface Lookup<T> {
  query: string
  done: boolean
  value: T
}

/** The title-bar search: players, leaders, a match by ID and a few actions in one keyboard-driven list. */
export function TitleSearch() {
  const id = createUniqueId()
  const navigate = useNavigate()
  const matches = useMatches()
  const services = useSearchServices()
  const [query, setQuery] = createSignal('')
  const [open, setOpen] = createSignal(false)
  const [active, setActive] = createSignal(0)
  const [players, setPlayers] = createSignal<Lookup<SearchPlayer[]>>({ query: '', done: true, value: [] })
  const [match, setMatch] = createSignal<Lookup<PublicMatch | 'unknown' | null>>({ query: '', done: true, value: null })
  let input: HTMLInputElement | undefined
  let list: HTMLDivElement | undefined
  const trimmed = () => query().trim()

  createEffect(trimmed, value => {
    if (value.length < PLAYER_MINIMUM) {
      setPlayers({ query: value, done: true, value: [] })
      return
    }
    setPlayers(previous => ({ query: value, done: false, value: previous.value }))
    const controller = new AbortController()
    const signedIn = !!account()
    const timer = setTimeout(() => {
      void Promise.all([
        services.players(value, controller.signal).catch(() => []),
        signedIn && isUsernameQuery(value) ? services.socialPlayers(value, controller.signal) : [],
      ]).then(([found, social]) => {
        if (!controller.signal.aborted) setPlayers({ query: value, done: true, value: mergePlayers(found, social) })
      })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  })

  createEffect(
    () => matchIdFromQuery(trimmed()),
    matchId => {
      if (!matchId) {
        setMatch({ query: '', done: true, value: null })
        return
      }
      setMatch({ query: matchId, done: false, value: null })
      const controller = new AbortController()
      const timer = setTimeout(() => {
        void services.match(matchId, controller.signal).then(result => {
          if (controller.signal.aborted) return
          // A missing match is no result; any other failure still offers to open it.
          const value = result.status === 'ready' ? result.data : result.status === 'missing' ? null : 'unknown'
          setMatch({ query: matchId, done: true, value })
        })
      }, DEBOUNCE_MS)
      return () => {
        clearTimeout(timer)
        controller.abort()
      }
    },
  )

  const go = (href: string) => navigate(href)
  const createLobby = async (mode: GameMode) => {
    const actor = account()
    const result = await matches.create(mode, {
      ...createDefaultGameSettingsAgreement({ presetId: lobbyPreset() }),
      playType: 'normal',
    })
    const same = actor?.playerId === account()?.playerId
    // A failed create explains itself on the lobby overview.
    if (result?.isCurrent() && same) navigate(`/match/${encodeURIComponent(result.sessionId)}`)
    else if (same) navigate('/overview')
  }
  const actions = (): SearchAction[] => {
    const signedIn = account()
    return [
      ...(signedIn
        ? (
            [
              ['1v1', 'search_create_1v1', 'duel'],
              ['2v2', 'search_create_2v2', 'duo'],
              ['4v4', 'search_create_4v4', 'squad'],
              ['ffa', 'search_create_ffa', 'free for all'],
            ] as const
          ).map(([mode, label, keywords]) => ({
            id: `create-${mode}`,
            label: t(label),
            icon: 'i-ph:plus-circle',
            keywords: `new ${keywords}`,
            run: () => void createLobby(mode),
          }))
        : []),
      { id: 'lobbies', label: t('search_open_lobbies'), icon: 'i-ph:users-three', run: () => go('/overview') },
      {
        id: 'leaderboards',
        label: t('search_open_leaderboards'),
        icon: 'i-ph:ranking',
        keywords: 'ladder rank',
        run: () => go('/leaderboards'),
      },
      ...(signedIn
        ? [
            {
              id: 'profile',
              label: t('search_open_profile'),
              icon: 'i-ph:user-circle',
              keywords: 'me matches history',
              run: () => go(`/p/${encodeURIComponent(signedIn.playerId)}`),
            },
          ]
        : []),
      ...(isDesktop()
        ? [{ id: 'saves', label: t('nav_saves'), icon: 'i-ph:floppy-disk', keywords: 'open', run: () => go('/saves') }]
        : []),
      {
        id: 'settings',
        label: t('search_open_settings'),
        icon: 'i-ph:gear-six',
        keywords: 'options preferences',
        run: () => go('/settings'),
      },
    ]
  }

  const groups = createMemo((): SearchGroup[] => {
    const value = trimmed()
    const found: SearchGroup[] = []
    const lookup = match()
    if (lookup.value && lookup.query === matchIdFromQuery(value)) {
      const target = lookup.value
      found.push({
        key: 'match',
        label: t('match'),
        options: [
          {
            id: `match-${lookup.query}`,
            content: () => <MatchOption id={lookup.query} match={target === 'unknown' ? null : target} />,
            select: () => go(`/match/${encodeURIComponent(lookup.query)}`),
          },
        ],
      })
    }
    const people = players()
    if (value.length >= PLAYER_MINIMUM && people.query === value && people.value.length) {
      found.push({
        key: 'players',
        label: t('players'),
        options: people.value.map(player => ({
          id: `player-${player.playerId}`,
          content: () => <PlayerOption player={player} />,
          select: () => go(`/p/${encodeURIComponent(player.playerId)}`),
        })),
      })
    }
    const leaders = matchLeaders(value)
    if (leaders.length) {
      found.push({
        key: 'leaders',
        label: t('leaders'),
        options: leaders.map(leader => ({
          id: `leader-${leader.id}`,
          content: () => <LeaderOption leader={leader} />,
          select: () => go(`/leaders/${encodeURIComponent(leader.id)}`),
        })),
      })
    }
    const commands = matchActions(actions(), value)
    if (commands.length) {
      found.push({
        key: 'actions',
        label: t('search_actions'),
        options: commands.map(action => ({
          id: `action-${action.id}`,
          content: () => (
            <>
              <span class={['client-search-icon', action.icon]} aria-hidden="true" />
              <span class="client-search-label">{action.label}</span>
            </>
          ),
          select: action.run,
        })),
      })
    }
    return found
  })
  const options = () => groups().flatMap(group => group.options)
  const optionId = (option: SearchOption) => `${id}-${option.id}`
  const searching = () => {
    const value = trimmed()
    return (
      (value.length >= PLAYER_MINIMUM && (players().query !== value || !players().done)) ||
      (!!matchIdFromQuery(value) && !match().done)
    )
  }
  const status = () => {
    if (options().length || !trimmed()) return null
    return searching() ? t('search_searching') : `${t('search_nothing_found')} “${trimmed()}”.`
  }

  createEffect(
    () =>
      options()
        .map(option => option.id)
        .join('|'),
    () => {
      setActive(0)
    },
  )
  createEffect(
    () => (open() ? options()[active()] : undefined),
    option => {
      if (option) list?.querySelector(`[id="${CSS.escape(optionId(option))}"]`)?.scrollIntoView?.({ block: 'nearest' })
    },
  )

  const close = () => setOpen(false)
  const choose = (option: SearchOption | undefined) => {
    if (!option) return
    close()
    setQuery('')
    input?.blur()
    option.select()
  }
  const keyDown = (event: KeyboardEvent) => {
    const count = options().length
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open()) {
        setOpen(true)
        return
      }
      if (count) setActive(index => (index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count)
    } else if (event.key === 'Home' && open() && count) {
      event.preventDefault()
      setActive(0)
    } else if (event.key === 'End' && open() && count) {
      event.preventDefault()
      setActive(count - 1)
    } else if (event.key === 'Enter') {
      if (!open()) return
      event.preventDefault()
      choose(options()[active()])
    } else if (event.key === 'Escape') {
      event.stopPropagation()
      if (open()) close()
      else if (query()) setQuery('')
      else input?.blur()
    }
  }

  onSettled(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
      event.preventDefault()
      input?.focus()
      input?.select()
      setOpen(true)
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  })

  const expanded = () => open() && (options().length > 0 || status() != null)
  return (
    <div class="client-search">
      <span class="client-search-glass i-ph-magnifying-glass" aria-hidden="true" />
      <input
        ref={input}
        class="client-search-input"
        type="text"
        role="combobox"
        autocomplete="off"
        spellcheck="false"
        aria-label={t('search_everything')}
        aria-autocomplete="list"
        aria-expanded={expanded() ? 'true' : 'false'}
        aria-controls={`${id}-list`}
        aria-activedescendant={expanded() && options()[active()] ? optionId(options()[active()]!) : undefined}
        placeholder={t('search_everything')}
        value={query()}
        onInput={event => {
          setQuery(event.currentTarget.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={close}
        onKeyDown={keyDown}
      />
      <Show when={!query()}>
        <kbd aria-hidden="true">Ctrl K</kbd>
      </Show>
      <div class="client-search-popup" hidden={!expanded()}>
        <div ref={list} id={`${id}-list`} role="listbox" aria-label={t('search_everything')}>
          <For each={groups()}>
            {group => (
              <div role="group" aria-labelledby={`${id}-group-${group.key}`}>
                <div class="client-search-group" id={`${id}-group-${group.key}`} role="presentation">
                  {group.label}
                </div>
                <For each={group.options}>
                  {option => (
                    <div
                      id={optionId(option)}
                      class="client-search-option"
                      role="option"
                      aria-selected={options()[active()]?.id === option.id ? 'true' : 'false'}
                      onPointerMove={() => setActive(options().findIndex(value => value.id === option.id))}
                      // Keep focus in the field so the list stays open and the keyboard keeps working.
                      onMouseDown={event => event.preventDefault()}
                      onClick={() => choose(option)}
                    >
                      {option.content()}
                    </div>
                  )}
                </For>
              </div>
            )}
          </For>
        </div>
        <Show when={status()}>
          <p class="client-search-status" role="status">
            {status()}
          </p>
        </Show>
      </div>
    </div>
  )
}

function PlayerOption(props: { player: SearchPlayer }) {
  return (
    <>
      <PlayerAvatar player={props.player} size={20} />
      <span class="client-search-label">{props.player.displayName}</span>
      <Show when={props.player.username}>
        <span class="client-search-detail">@{props.player.username}</span>
      </Show>
    </>
  )
}

function LeaderOption(props: { leader: SearchLeader }) {
  return (
    <>
      <LeaderPortrait leaderId={props.leader.id} size={20} plain />
      <span class="client-search-label">{props.leader.name}</span>
      <Show when={props.leader.civilization && !props.leader.name.includes(props.leader.civilization)}>
        <span class="client-search-detail">{props.leader.civilization}</span>
      </Show>
    </>
  )
}

function MatchOption(props: { id: string; match: PublicMatch | null }) {
  return (
    <>
      <span class="client-search-icon i-ph:sword" aria-hidden="true" />
      <Show when={props.match} fallback={<span class="client-search-label cu-num">{props.id}</span>}>
        {match => (
          <>
            <span class="client-search-label">{modeLine(match())}</span>
            <span class="client-search-detail">{timeAgo(match().completedAt ?? match().createdAt)}</span>
          </>
        )}
      </Show>
    </>
  )
}
