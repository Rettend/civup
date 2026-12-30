import type { ProfileData } from '../components/stats/profile-data'
import type { LobbySeat } from './LobbyCard'
import type { MatchFeed } from './match-feed'
import type { PlayerIdentity, PlayerProfile, PublicRead } from './public-data'
import type { PresenceState, SessionDiscoveryEntry, SessionSummary } from '@civup/session'
import { createEffect, createMemo, For, Match, Show, Switch } from 'solid-js'
import { formatModeLabel } from '@civup/game'
import { Panel, SkeletonRows } from '../components/stats/Figures'
import { PlayerName, profileHref } from '../components/stats/Identity'
import { MatchList } from '../components/stats/MatchList'
import { RankCard } from '../components/stats/Rank'
import { buttonClass } from '../components/ui/Button'
import { account } from './account'
import { t } from './i18n'
import { A } from './Link'
import { useOpenLobbies } from './lobby-refresh'
import { lobbyCardData, LobbySeats } from './LobbyCard'
import { createMatchFeed } from './match-feed'
import { useMatches } from './MatchProvider'
import { MatchSignIn } from './MatchSignIn'
import { createPublicRead, statisticsQuery } from './public-data'
import { social } from './social-state'
import './home.css'

const LOBBIES = 3
const FRIENDS = 8

export interface HomeSession {
  sessionId: string
  title: string
  playType?: 'normal' | 'ranked' | null
  count: number
  target: number
  seats: LobbySeat[]
}
export interface HomeCurrent extends Omit<HomeSession, 'seats'> {
  lobby: boolean
  roster: PlayerIdentity[]
}
export interface HomeFriend {
  player: PlayerIdentity
  state: PresenceState
  sessionId: string | null
}
export interface HomeViewProps {
  playerId: string | null
  current: HomeCurrent | null
  lobbies: HomeSession[]
  /** More open lobbies exist than the ones listed, so their total is unknown. */
  moreLobbies?: boolean
  /** Only 'ready' means an empty list is really empty. */
  lobbiesStatus?: 'loading' | 'failed' | 'ready'
  onRetryLobbies?: () => void
  recent: MatchFeed
  profile: PublicRead<ProfileData> | null
  friends: HomeFriend[] | null
}

/** Seats come from the same card data as the Lobbies page, so faces follow the discovery players. */
export function homeSession(session: SessionSummary | SessionDiscoveryEntry, playerId: string | null): HomeSession {
  return {
    sessionId: session.sessionId,
    title: formatModeLabel(session.mode, '', {
      redDeath: session.gameSettings?.ruleset === 'red-death',
      targetSize: session.targetSize,
    }),
    playType: session.gameSettings?.playType ?? null,
    count: session.participantCount,
    target: session.targetSize,
    seats: lobbyCardData(session, { playerId, member: false }).seats,
  }
}

export default function HomePage() {
  const matches = useMatches()
  const playerId = () => account()?.playerId ?? null
  const current = createMemo((): HomeCurrent | null => {
    const value = matches.selected()
    if (
      !value ||
      !matches.isMember(value.session.sessionId) ||
      value.session.phase === 'reported' ||
      value.session.phase === 'cancelled'
    )
      return null
    return {
      ...homeSession(value.session, playerId()),
      lobby: value.session.phase === 'open',
      roster: value.roster.map(player => ({
        playerId: player.playerId,
        displayName: player.displayName ?? player.playerId,
        avatarUrl: player.avatarUrl ?? null,
      })),
    }
  })
  const recent = createMatchFeed(() =>
    playerId() ? `/matches${statisticsQuery({ season: 'all', limit: '5', playerId: playerId()! })}` : null,
  )
  const profile = createPublicRead<PlayerProfile>(() =>
    playerId() ? `/players/${encodeURIComponent(playerId()!)}${statisticsQuery({ season: 'current' })}` : null,
  )
  const socialReady = () => !!playerId() && social.identity() === playerId()
  useOpenLobbies()
  createEffect(socialReady, ready => {
    if (ready) void social.loadFriends('accepted')
  })
  const friends = (): HomeFriend[] | null => {
    if (!socialReady() || !social.friendsLoaded()) return null
    const presence = new Map(social.presence().map(value => [value.playerId, value]))
    return social.friends().accepted.items.flatMap(friend => {
      const state = presence.get(friend.player.playerId)
      return state ? [{ player: friend.player, state: state.state, sessionId: state.sessionId }] : []
    })
  }
  return (
    <HomeView
      playerId={playerId()}
      current={current()}
      lobbies={matches.page().sessions.map(session => homeSession(session, playerId()))}
      moreLobbies={!!matches.page().nextCursor}
      lobbiesStatus={matches.discoveryFailed() ? 'failed' : !matches.discovered() ? 'loading' : 'ready'}
      onRetryLobbies={() => void matches.discover()}
      recent={recent}
      profile={playerId() ? profile() : null}
      friends={friends()}
    />
  )
}

export function HomeView(props: HomeViewProps) {
  return (
    <div class="cu-page cu-home">
      <h1 class="client-sr-only">{t('home')}</h1>
      <Show
        when={props.playerId}
        fallback={
          <div class="cu-home-columns">
            <div class="cu-home-main">
              <HomeNow {...props} />
            </div>
            <aside class="cu-home-side">
              <Panel title={t('profile')}>
                <MatchSignIn message={t('home_sign_in')} retry={false} />
              </Panel>
            </aside>
          </div>
        }
      >
        {playerId => (
          <div class="cu-home-columns">
            <div class="cu-home-main">
              <HomeNow {...props} />
              <Panel
                title={t('profile_recent_games')}
                actions={
                  <Show when={props.recent.items().length}>
                    <A class="cu-text-link" href={profileHref(playerId(), 'matches')}>
                      {t('home_see_all')}
                    </A>
                  </Show>
                }
              >
                <MatchList feed={props.recent} ownerId={playerId()} empty={t('profile_no_matches_self')} limit={5} />
              </Panel>
            </div>
            <aside class="cu-home-side">
              <HomeRanks profile={props.profile} />
              <HomeFriends friends={props.friends} lobbies={props.current ? [] : props.lobbies} />
            </aside>
          </div>
        )}
      </Show>
    </div>
  )
}

function HomeNow(props: HomeViewProps) {
  // Signed out, nothing is requested, so there is nothing to wait for.
  const status = () => (props.playerId ? (props.lobbiesStatus ?? 'ready') : 'ready')
  const noneOpen = () => !!props.playerId && status() === 'ready' && !props.lobbies.length
  return (
    <Show
      when={props.current}
      fallback={
        <Panel
          title={t('open_lobbies')}
          actions={
            <>
              <Show when={props.lobbies.length > LOBBIES}>
                <A class="cu-text-link" href="/overview">
                  {t('home_see_all')}
                  <Show when={!props.moreLobbies}>
                    {' '}
                    <span class="cu-muted cu-num">{props.lobbies.length}</span>
                  </Show>
                </A>
              </Show>
              <A class={buttonClass(noneOpen() ? 'primary' : 'secondary', 'sm')} href="/overview">
                <span class="i-ph-plus-bold" aria-hidden="true" />
                {t('create_lobby')}
              </A>
            </>
          }
          flush
        >
          <Show
            when={props.lobbies.length}
            fallback={
              <Switch fallback={<p class="cu-home-empty">{t('home_no_lobbies')}</p>}>
                <Match when={status() === 'loading'}>
                  <div class="cu-home-lobbies-loading">
                    <SkeletonRows count={LOBBIES} height={45} />
                  </div>
                </Match>
                <Match when={status() === 'failed'}>
                  <div class="cu-home-empty cu-home-failed" role="alert">
                    <span>{t('lobbies_failed')}</span>
                    <button
                      type="button"
                      class={buttonClass('secondary', 'sm')}
                      onClick={() => props.onRetryLobbies?.()}
                    >
                      {t('retry')}
                    </button>
                  </div>
                </Match>
              </Switch>
            }
          >
            <ul class="cu-home-lobbies">
              <For each={props.lobbies.slice(0, LOBBIES)}>
                {lobby => (
                  <li>
                    <span class="cu-home-lobby-title">
                      <strong>{lobby.title}</strong>
                      <Show when={lobby.playType}>{playType => <span class="cu-muted">{t(playType())}</span>}</Show>
                    </span>
                    <span class="cu-home-lobby-count cu-num">
                      <strong>{lobby.count}</strong>/{lobby.target}
                    </span>
                    <LobbySeats size="sm" seats={lobby.seats} />
                    <A class={buttonClass('secondary', 'sm')} href={`/match/${encodeURIComponent(lobby.sessionId)}`}>
                      <span class="i-ph-sign-in" aria-hidden="true" />
                      {t('home_join')}
                    </A>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Panel>
      }
    >
      {current => (
        <Panel
          title={t(current().lobby ? 'home_your_lobby' : 'home_your_match')}
          actions={
            <span class="cu-num cu-muted">
              {current().count}/{current().target}
            </span>
          }
        >
          <div class="cu-home-current">
            <div class="cu-home-current-main">
              <strong class="cu-home-current-title">
                {current().title}
                <Show when={current().playType}>{playType => <span class="cu-muted ml-2">{t(playType())}</span>}</Show>
              </strong>
              <ul class="cu-home-roster">
                <For each={current().roster}>
                  {player => (
                    <li>
                      <PlayerName player={player} />
                    </li>
                  )}
                </For>
              </ul>
            </div>
            <A class={buttonClass('primary')} href={`/match/${encodeURIComponent(current().sessionId)}`}>
              <span class="i-ph-arrow-right-bold" aria-hidden="true" />
              {t('return_match')}
            </A>
          </div>
        </Panel>
      )}
    </Show>
  )
}

function HomeRanks(props: { profile: PublicRead<ProfileData> | null }) {
  const data = () => (props.profile?.status === 'ready' ? props.profile.data : null)
  const played = () => data()?.ratings.filter(row => row.games > 0 || row.unplayed) ?? []
  return (
    <Show when={props.profile && props.profile.status !== 'unconfigured' && props.profile.status !== 'error'}>
      <Panel title={t('home_your_ranks')} flush>
        <Show when={data()} fallback={<SkeletonRows count={4} height={81} />}>
          {profile => (
            <Show when={played().length} fallback={<p class="cu-home-empty">{t('home_no_ranks')}</p>}>
              <For each={played()}>
                {row => (
                  <RankCard row={row} ratingsReady={profile().ratingsReady} rankingsReady={profile().rankingsReady} />
                )}
              </For>
            </Show>
          )}
        </Show>
      </Panel>
    </Show>
  )
}

const PRESENCE_LABEL = {
  online: 'social_online',
  in_lobby: 'social_in_lobby',
  drafting: 'social_drafting',
  in_game: 'social_in_game',
} as const

function HomeFriends(props: { friends: HomeFriend[] | null; lobbies: HomeSession[] }) {
  const canJoin = (friend: HomeFriend) =>
    friend.state === 'in_lobby' &&
    props.lobbies.some(lobby => lobby.sessionId === friend.sessionId && lobby.count < lobby.target)
  return (
    <Show
      when={props.friends}
      fallback={
        <Panel title={t('friends')}>
          <SkeletonRows count={5} height={39} />
        </Panel>
      }
    >
      {friends => (
        <Panel title={t('friends')} flush>
          <Show when={friends().length} fallback={<p class="cu-home-empty">{t('home_no_friends')}</p>}>
            <ul class="cu-home-friends">
              <For each={friends().slice(0, FRIENDS)}>
                {friend => (
                  <li>
                    <PlayerName player={friend.player} avatar={32} />
                    <span class="cu-home-presence" data-state={friend.state}>
                      {t(PRESENCE_LABEL[friend.state])}
                    </span>
                    <Show when={friend.sessionId}>
                      {sessionId => (
                        <A class="cu-text-link" href={`/match/${encodeURIComponent(sessionId())}`}>
                          {t(canJoin(friend) ? 'home_join' : 'social_view_match')}
                        </A>
                      )}
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Panel>
      )}
    </Show>
  )
}
