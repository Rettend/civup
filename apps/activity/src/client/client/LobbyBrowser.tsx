import type { LobbyCardData } from './LobbyCard'
import type { MatchNavigation } from './match-controller'
import type { GameMode } from '@civup/game'
import type { JSX } from '@solidjs/web'
import { useNavigate } from '@solidjs/router'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { createDefaultGameSettingsAgreement, formatModeLabel, parseGameMode } from '@civup/game'
import { Button } from '../components/ui/Button'
import { IconButton } from '../components/ui/IconButton'
import { Menu } from '../components/ui/Menu'
import { Switch } from '../components/ui/Switch'
import { Tabs } from '../components/ui/Tabs'
import { account } from './account'
import { t } from './i18n'
import { useOpenLobbies } from './lobby-refresh'
import { LobbyCard, lobbyCardData, LobbyCardSkeleton, lobbyModeIcon, lobbyPlayTypeIcon } from './LobbyCard'
import { useMatches } from './MatchProvider'
import { MatchSignIn } from './MatchSignIn'
import { lobbyPreset } from './preferences'
import '../components/stats/stats.css'
import './overview.css'

const MODES = (['1v1', '2v2', '3v3', '4v4', 'ffa'] as const).map(value => ({
  value,
  label: value === '4v4' ? '4v4+' : formatModeLabel(value),
}))

export default function LobbyBrowser() {
  const matches = useMatches()
  const navigate = useNavigate()
  const [filter, setFilter] = createSignal<GameMode | undefined>()
  useOpenLobbies(filter, true)
  const open = (result: MatchNavigation | null, actor: ReturnType<typeof account>) => {
    if (result?.isCurrent() && actor?.accountId === account()?.accountId && actor?.playerId === account()?.playerId)
      navigate(`/match/${encodeURIComponent(result.sessionId)}`)
  }
  const create = async (mode: GameMode, playType: 'normal' | 'ranked', closed: boolean) => {
    const actor = account()
    open(
      await matches.create(
        mode,
        { ...createDefaultGameSettingsAgreement({ presetId: lobbyPreset() }), playType },
        { closed },
      ),
      actor,
    )
  }
  const retry = async () => {
    const actor = account()
    open(await matches.retryCreate(), actor)
  }
  const lobbies = createMemo((): LobbyCardData[] => {
    const playerId = account()?.playerId ?? null
    const selected = matches.selected()
    const { sessions, running = [] } = matches.page()
    const started = new Set(running.map(session => session.sessionId))
    const list = [...sessions.filter(session => !started.has(session.sessionId)), ...running].map(session =>
      lobbyCardData(session, {
        roster: selected?.session.sessionId === session.sessionId ? selected.roster : null,
        playerId,
        member: session.hostId === playerId || matches.isMember(session.sessionId),
      }),
    )
    const own = selected?.session
    if (!own || !matches.isMember(own.sessionId) || own.phase === 'reported' || own.phase === 'cancelled') return list
    const index = list.findIndex(lobby => lobby.sessionId === own.sessionId)
    const first =
      index >= 0 ? list.splice(index, 1)[0]! : lobbyCardData(own, { roster: selected!.roster, playerId, member: true })
    return [first, ...list]
  })
  return (
    <Show when={account() && !matches.signInRequired()} fallback={<MatchSignIn />}>
      <LobbiesView
        lobbies={lobbies()}
        filter={filter()}
        loading={matches.discovering()}
        waiting={!matches.discovered()}
        failed={matches.discoveryFailed()}
        more={!!matches.page().nextCursor}
        createDisabled={matches.busy() || !!matches.pendingCreate()}
        rankedAvailable={matches.page().rankedAvailable !== false}
        onFilter={setFilter}
        onRefresh={() => void matches.discover(filter(), { running: true })}
        onMore={() => void matches.discover(filter(), { more: true, running: true })}
        onCreate={(mode, playType, closed) => void create(mode, playType, closed)}
      >
        <Show when={!matches.busy() && matches.pendingCreate()?.status !== 'submitting' && matches.pendingCreate()}>
          {pending => (
            <div class="client-notice" role="status">
              <p>{t(pending().status === 'created' ? 'lobby_created_open_failed' : 'lobby_create_unconfirmed')}</p>
              <p class="cu-muted">
                {pending().mode} <span class="ml-1">{t(pending().playType)}</span>
              </p>
              <Button variant="secondary" disabled={matches.busy()} onClick={() => void retry()}>
                <span class="i-ph-arrow-clockwise" aria-hidden="true" />
                {t(pending().status === 'created' ? 'open_created_lobby' : 'retry_lobby_create')}
              </Button>
            </div>
          )}
        </Show>
        <Show when={matches.failed()}>
          <p class="client-notice" role="alert">
            {t(matches.failureMessage())}
          </p>
        </Show>
      </LobbiesView>
    </Show>
  )
}

export interface LobbiesViewProps {
  lobbies: LobbyCardData[]
  filter: GameMode | undefined
  loading: boolean
  /** No list has loaded yet. */
  waiting?: boolean
  failed: boolean
  more: boolean
  createDisabled: boolean
  /** False between seasons: Ranked is turned off and the reason is shown. Defaults to true. */
  rankedAvailable?: boolean
  onFilter: (mode: GameMode | undefined) => void
  onRefresh: () => void
  onMore: () => void
  /** Private tells others the lobby is meant for the host's friends. Anyone can still join. */
  onCreate: (mode: GameMode, playType: 'normal' | 'ranked', closed: boolean) => void
  /** Create and match errors shown above the list. */
  children?: JSX.Element
}

export function LobbiesView(props: LobbiesViewProps) {
  const [mode, setMode] = createSignal<GameMode>('2v2')
  const [chosenPlayType, setPlayType] = createSignal<'normal' | 'ranked' | null>(null)
  const [closed, setClosed] = createSignal(false)
  const accessLabel = () => t(closed() ? 'draft_setup_lobby_closed' : 'draft_setup_lobby_open')
  const rankedAvailable = () => props.rankedAvailable !== false
  // New lobbies start as Ranked while a season is running, and are always Normal between seasons.
  const playType = () => (rankedAvailable() ? (chosenPlayType() ?? 'ranked') : 'normal')
  return (
    <div class="cu-page lobbies-page">
      <header class="lobbies-header">
        <h1>{t('lobbies')}</h1>
        <Tabs
          class="lobbies-filter"
          ariaLabel={t('show_lobbies')}
          value={props.filter ?? 'all'}
          options={[{ value: 'all', label: t('all_modes') }, ...MODES]}
          onChange={value => props.onFilter(parseGameMode(value) ?? undefined)}
        />
        <div class="lobbies-actions">
          <IconButton label={t('refresh')} disabled={props.loading} onClick={() => props.onRefresh()}>
            <span class="i-ph-arrow-clockwise" aria-hidden="true" />
          </IconButton>
          <Menu
            label={t('create_lobby')}
            trigger={trigger => (
              <Button variant="primary" class="lobbies-create" disabled={props.createDisabled} {...trigger}>
                <span class="i-ph-plus-bold" aria-hidden="true" />
                {t('create_lobby')}
              </Button>
            )}
            content={close => (
              <div class="lobbies-create-menu">
                <Tabs
                  ariaLabel={t('mode')}
                  value={mode()}
                  options={MODES}
                  onChange={value => setMode(parseGameMode(value) ?? '2v2')}
                />
                <div class="lobbies-play-type" role="group" aria-label={t('match_type')}>
                  <For each={['normal', 'ranked'] as const}>
                    {value => (
                      <button
                        type="button"
                        class="civup-segment"
                        aria-pressed={playType() === value ? 'true' : 'false'}
                        disabled={value === 'ranked' && !rankedAvailable()}
                        onClick={() => setPlayType(value)}
                      >
                        <span class={lobbyPlayTypeIcon(value)} aria-hidden="true" />
                        {t(value)}
                      </button>
                    )}
                  </For>
                </div>
                <Show when={!rankedAvailable()}>
                  <p class="cu-muted lobbies-play-type-note">{t('ranked_off_season')}</p>
                </Show>
                <div class="lobbies-access">
                  <span class={closed() ? 'text-[#a78bfa]' : 'text-note'}>{accessLabel()}</span>
                  <Switch
                    ariaLabel={accessLabel}
                    checked={() => !closed()}
                    class="w-auto"
                    tone="note"
                    inactiveTone="purple"
                    onChange={checked => setClosed(!checked)}
                  />
                </div>
                <Button
                  variant="primary"
                  disabled={props.createDisabled}
                  onClick={() => {
                    close()
                    props.onCreate(mode(), playType(), closed())
                  }}
                >
                  <span class={lobbyModeIcon({ mode: mode(), redDeath: false })} aria-hidden="true" />
                  {t('create')}
                </Button>
              </div>
            )}
          />
        </div>
      </header>
      {props.children}
      <Show
        when={!props.failed}
        fallback={
          <div class="client-notice" role="alert">
            <p>{t('lobbies_failed')}</p>
            <Button variant="secondary" onClick={() => props.onRefresh()}>
              <span class="i-ph-arrow-clockwise" aria-hidden="true" />
              {t('retry')}
            </Button>
          </div>
        }
      >
        <Show
          when={props.lobbies.length}
          fallback={
            <Show when={props.waiting} fallback={<p class="lobbies-empty">{t('home_no_lobbies')}</p>}>
              <div class="lobbies-grid" role="status" aria-label={t('loading')}>
                <For each={[0, 1, 2, 3]}>{() => <LobbyCardSkeleton />}</For>
              </div>
            </Show>
          }
        >
          <ul class="lobbies-grid" aria-busy={props.loading ? 'true' : undefined}>
            <For each={props.lobbies} keyed={lobby => lobby.sessionId}>
              {lobby => (
                <li>
                  <LobbyCard lobby={lobby()} />
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
      <Show when={props.more && !props.failed}>
        <div class="lobbies-more">
          <Button variant="secondary" disabled={props.loading} onClick={() => props.onMore()}>
            {t('more_lobbies')}
          </Button>
        </div>
      </Show>
    </div>
  )
}
