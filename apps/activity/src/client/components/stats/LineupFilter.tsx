import type { LineupKey, PlayerIdentity } from '../../client/public-data'
import { useSearchParams } from '@solidjs/router'
import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { addLineupPlayer, LINEUP_MAX, lineupIds, removeLineupPlayer } from '../../client/public-data'
import { useSearchServices } from '../../client/title-search'
import { IconButton } from '../ui/IconButton'
import { Menu } from '../ui/Menu'
import { SearchField } from '../ui/SearchField'
import { Skeleton } from './Figures'
import { PlayerAvatar } from './Identity'
import { knownPlayer, readPlayerIdentities, rememberPlayers } from './lineup'
import './stats.css'

/** Wait this long after typing before asking the server. */
const DEBOUNCE_MS = 200
const QUERY_MINIMUM = 2

/** "With" and "Against" for one player's matches: chosen players as removable chips and a search to add more. */
export function LineupFilters(props: { playerId: string }) {
  const [search, setSearch] = useSearchParams()
  const services = useSearchServices()
  const ids = (list: LineupKey) => lineupIds(search, list, props.playerId)
  const [unknown, setUnknown] = createSignal<ReadonlySet<string>>(new Set())
  createEffect(
    () => [...ids('with'), ...ids('against')].filter(id => !knownPlayer(id) && !unknown().has(id)).join(','),
    missing => {
      if (!missing) return
      const wanted = missing.split(',')
      const controller = new AbortController()
      void (services.identities ?? readPlayerIdentities)(wanted, controller.signal)
        .catch(() => [] as PlayerIdentity[])
        .then(found => {
          if (controller.signal.aborted) return
          rememberPlayers(found)
          const missed = wanted.filter(id => !found.some(player => player.playerId === id))
          if (missed.length) setUnknown(previous => new Set([...previous, ...missed]))
        })
      return () => controller.abort()
    },
  )
  const update = (patch: Record<string, string | undefined>) => setSearch({ ...patch, cursor: undefined })
  const chosen = () => [props.playerId, ...ids('with'), ...ids('against')]
  return (
    <>
      <For each={['with', 'against'] as const}>
        {list => (
          <LineupGroup
            list={list}
            ids={ids(list)}
            unknown={unknown()}
            exclude={chosen()}
            onAdd={player => {
              rememberPlayers([player])
              update(addLineupPlayer(search, list, player.playerId, props.playerId))
            }}
            onRemove={id => update(removeLineupPlayer(search, id, props.playerId))}
          />
        )}
      </For>
    </>
  )
}

function LineupGroup(props: {
  list: LineupKey
  ids: readonly string[]
  unknown: ReadonlySet<string>
  exclude: readonly string[]
  onAdd: (player: PlayerIdentity) => void
  onRemove: (id: string) => void
}) {
  const labelId = createUniqueId()
  let group: HTMLDivElement | undefined
  const addLabel = () => t(props.list === 'with' ? 'stats_add_teammate' : 'stats_add_opponent')
  return (
    <div ref={group} class="cu-lineup" role="group" aria-labelledby={labelId}>
      <span id={labelId} class="cu-lineup-label">
        {t(props.list === 'with' ? 'stats_with' : 'stats_against')}
      </span>
      <For each={props.ids}>
        {id => {
          const player = () => knownPlayer(id)
          const name = () => player()?.displayName ?? (props.unknown.has(id) ? t('stats_unknown_player') : null)
          return (
            <span class="cu-lineup-chip">
              <Show when={name()} fallback={<Skeleton width="72px" height={16} />}>
                {label => (
                  <>
                    <PlayerAvatar player={player() ?? { displayName: label(), avatarUrl: null }} size={20} />
                    <span class="cu-lineup-chip-name">{label()}</span>
                  </>
                )}
              </Show>
              <IconButton
                size="xs"
                variant="plain"
                label={name() ? t('stats_remove_player', { name: name()! }) : t('remove')}
                onClick={() => {
                  props.onRemove(id)
                  queueMicrotask(() => group?.querySelector<HTMLElement>('button')?.focus())
                }}
              >
                <span class="i-ph:x" aria-hidden="true" />
              </IconButton>
            </span>
          )
        }}
      </For>
      <Show when={props.ids.length < LINEUP_MAX}>
        <Menu
          label={addLabel()}
          icon={<span class="i-ph:plus" aria-hidden="true" />}
          content={close => (
            <PlayerPicker
              label={addLabel()}
              exclude={props.exclude}
              onPick={player => {
                close()
                props.onAdd(player)
              }}
            />
          )}
        />
      </Show>
    </div>
  )
}

interface Lookup {
  query: string
  done: boolean
  players: PlayerIdentity[]
}

/** A search field with a list of matching players. Arrow keys move, Enter picks, Escape closes the popover. */
function PlayerPicker(props: { label: string; exclude: readonly string[]; onPick: (player: PlayerIdentity) => void }) {
  const id = createUniqueId()
  const services = useSearchServices()
  const [query, setQuery] = createSignal('')
  const [found, setFound] = createSignal<Lookup>({ query: '', done: true, players: [] })
  const [active, setActive] = createSignal(0)
  const trimmed = () => query().trim()
  createEffect(trimmed, value => {
    if (value.length < QUERY_MINIMUM) {
      setFound({ query: value, done: true, players: [] })
      return
    }
    setFound(previous => ({ query: value, done: false, players: previous.players }))
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void services
        .players(value, controller.signal)
        .catch(() => [] as PlayerIdentity[])
        .then(players => {
          if (!controller.signal.aborted) setFound({ query: value, done: true, players })
        })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  })
  const options = createMemo(() =>
    trimmed().length < QUERY_MINIMUM ? [] : found().players.filter(player => !props.exclude.includes(player.playerId)),
  )
  createEffect(
    () =>
      options()
        .map(player => player.playerId)
        .join(','),
    () => {
      setActive(0)
    },
  )
  const optionId = (player: PlayerIdentity) => `${id}-${player.playerId}`
  const status = () => {
    const value = trimmed()
    if (value.length < QUERY_MINIMUM || options().length) return null
    return found().query !== value || !found().done ? t('search_searching') : `${t('search_nothing_found')} “${value}”.`
  }
  const keyDown = (event: KeyboardEvent) => {
    const count = options().length
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
      event.preventDefault()
      setActive(index => (index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count)
    } else if (event.key === 'Home' && count) {
      event.preventDefault()
      setActive(0)
    } else if (event.key === 'End' && count) {
      event.preventDefault()
      setActive(count - 1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const player = options()[active()]
      if (player) props.onPick(player)
    }
  }
  return (
    <div class="cu-lineup-picker">
      <SearchField
        role="combobox"
        autocomplete="off"
        spellcheck={false}
        ariaLabel={props.label}
        aria-autocomplete="list"
        aria-expanded={options().length ? 'true' : 'false'}
        aria-controls={`${id}-list`}
        aria-activedescendant={options()[active()] ? optionId(options()[active()]!) : undefined}
        placeholder={t('stats_find_player')}
        value={query()}
        onInput={event => setQuery(event.currentTarget.value)}
        onKeyDown={keyDown}
      />
      <div id={`${id}-list`} class="cu-lineup-options" role="listbox" aria-label={props.label}>
        <For each={options()}>
          {(player, index) => (
            <div
              id={optionId(player)}
              class="cu-lineup-option"
              role="option"
              aria-selected={active() === index() ? 'true' : 'false'}
              onPointerMove={() => setActive(index())}
              // Keep focus in the field so the keyboard keeps working.
              onMouseDown={event => event.preventDefault()}
              onClick={() => props.onPick(player)}
            >
              <PlayerAvatar player={player} size={20} />
              <span class="cu-lineup-option-name">{player.displayName}</span>
            </div>
          )}
        </For>
      </div>
      <Show when={status()}>
        <p class="cu-lineup-status" role="status">
          {status()}
        </p>
      </Show>
    </div>
  )
}
