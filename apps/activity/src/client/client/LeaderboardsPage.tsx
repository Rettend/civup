import type { PublicRead } from './public-data'
import type { PublicLadder, PublicLeaderboardPage, PublicLeaderboardRow } from '@civup/session/public-statistics'
import { useParams, useSearchParams } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { InfoTip, Panel, RecordText, SkeletonRows, WinRateBar } from '../components/stats/Figures'
import { timeAgo } from '../components/stats/format'
import { LeaderPortrait, PlayerName } from '../components/stats/Identity'
import { RankEmblem } from '../components/stats/Rank'
import { ladderName, rankEmblem, UNRANKED_COLOR } from '../components/stats/rank-map'
import { Button } from '../components/ui/Button'
import { Dropdown } from '../components/ui/Dropdown'
import { account } from './account'
import { t } from './i18n'
import { A } from './Link'
import { readPublic, searchValue, statisticsQuery } from './public-data'
import { playerLeaderHref } from './statistics-links'
import { formatPercent, formatStatistic } from './StatisticsChart'
import '../components/stats/stats.css'
import './leaderboards.css'

export const LEADERBOARD_MODES: PublicLadder[] = ['overall', 'duel', 'duo', 'squad', 'ffa', 'red-death']
export const LEADERBOARD_PAGE_SIZE = 50

export type LeaderboardReader = (path: string, signal: AbortSignal) => Promise<PublicRead<PublicLeaderboardPage>>

const readLeaderboard: LeaderboardReader = (path, signal) => readPublic<PublicLeaderboardPage>(path, signal)

export function leaderboardPath(
  mode: PublicLadder,
  input: { season: string; offset?: number; limit: number; player?: string },
) {
  return `/leaderboards/${mode}${statisticsQuery({
    season: input.season === 'current' ? undefined : input.season,
    offset: input.offset ? String(input.offset) : undefined,
    limit: String(input.limit),
    player: input.player,
  })}`
}

/** The newest season number any ladder read has reported, so past seasons can be listed below it. */
const [latestSeason, setLatestSeason] = createSignal<number | null>(null)
/** Whether each season read so far, by its selection value, has an Overall leaderboard. */
const [overallSeasons, setOverallSeasons] = createSignal<Record<string, boolean>>({})

/** Loads one path at a time; a newer path aborts the older read. */
function createLeaderboardRead(read: LeaderboardReader, path: () => string | null, refresh: () => unknown = () => 0) {
  const [state, setState] = createSignal<PublicRead<PublicLeaderboardPage>>({ status: 'loading' })
  createEffect(
    () => ({ path: path(), refresh: refresh() }),
    ({ path: value }) => {
      if (value === null) {
        setState({ status: 'idle' })
        return
      }
      const controller = new AbortController()
      setState({ status: 'loading' })
      void read(value, controller.signal).then(result => {
        if (controller.signal.aborted) return
        if (
          result.status === 'ready' &&
          result.data.season.selection === 'current' &&
          result.data.season.number != null
        )
          setLatestSeason(result.data.season.number)
        if (result.status === 'ready' && result.data.overallLeaderboard !== undefined) {
          const key = String(result.data.season.selection)
          if (overallSeasons()[key] !== result.data.overallLeaderboard)
            setOverallSeasons(known => ({ ...known, [key]: result.data.overallLeaderboard! }))
        }
        setState(result)
      })
      return () => controller.abort()
    },
  )
  return state
}

export default function LeaderboardsPage(props: { read?: LeaderboardReader }) {
  const params = useParams()
  const [search, setSearch] = useSearchParams()
  const read: LeaderboardReader = (path, signal) => (props.read ?? readLeaderboard)(path, signal)
  const mode = (): PublicLadder =>
    LEADERBOARD_MODES.includes(params.mode as PublicLadder) ? (params.mode as PublicLadder) : 'duel'
  const season = () => {
    const value = searchValue(search, 'season', 'current')
    return /^[1-9]\d{0,3}$/.test(value) ? value : 'current'
  }
  const offset = () => {
    const value = Number(searchValue(search, 'offset', '0'))
    return Number.isInteger(value) && value > 0 ? value : 0
  }
  const viewerId = () => account()?.playerId ?? null
  const ladderKey = () => `${mode()}|${season()}|${viewerId() ?? ''}`
  // Jump to me shows the viewer's page until the ladder changes or another page is chosen.
  const [jumpKey, setJumpKey] = createSignal<string | null>(null)
  const jumping = () => jumpKey() === ladderKey() && !!viewerId()
  const [reload, setReload] = createSignal(0)
  const page = createLeaderboardRead(
    read,
    () =>
      leaderboardPath(mode(), {
        season: season(),
        limit: LEADERBOARD_PAGE_SIZE,
        ...(jumping() ? { player: viewerId()! } : { offset: offset() }),
      }),
    reload,
  )
  // One row tells whether the viewer has a position, and where, before they ask to jump.
  const probe = createLeaderboardRead(read, () => {
    const id = viewerId()
    return id ? leaderboardPath(mode(), { season: season(), limit: 1, player: id }) : null
  })
  const viewer = createMemo((): ViewerPlace | null => {
    const id = viewerId()
    if (!id) return null
    const current = page()
    const row = current.status === 'ready' ? current.data.items.find(item => item.player.playerId === id) : undefined
    if (row) return { position: row.position, tier: ladderTier(row.rank) }
    const value = probe()
    if (value.status !== 'ready' || !value.data.focus) return null
    const own = value.data.items.find(item => item.player.playerId === id)
    return { position: value.data.focus.position, tier: own ? ladderTier(own.rank) : null }
  })
  return (
    <LeaderboardsView
      mode={mode()}
      season={season()}
      page={page()}
      viewerId={viewerId()}
      viewer={viewer()}
      focusId={jumping() ? viewerId() : null}
      onSeason={value => {
        setJumpKey(null)
        setSearch({ season: value === 'current' ? undefined : value, offset: undefined })
      }}
      onOffset={value => {
        setJumpKey(null)
        setSearch({ offset: value > 0 ? String(value) : undefined })
      }}
      onJump={() => setJumpKey(ladderKey())}
      onRetry={() => setReload(value => value + 1)}
    />
  )
}

export interface ViewerPlace {
  position: number
  tier: string | null
}

export interface LeaderboardsViewProps {
  mode: PublicLadder
  season: string
  page: PublicRead<PublicLeaderboardPage>
  viewerId: string | null
  /** The viewer's place on this ladder; null when they have none. */
  viewer: ViewerPlace | null
  /** The row to scroll to after Jump to me. */
  focusId: string | null
  onSeason: (season: string) => void
  onOffset: (offset: number) => void
  onJump: () => void
  onRetry?: () => void
}

export function LeaderboardsView(props: LeaderboardsViewProps) {
  const data = () => (props.page.status === 'ready' ? props.page.data : null)
  // There is no season list read, so past seasons count down from the newest known season number.
  const seasons = createMemo(() => {
    const selected = props.season === 'current' ? null : Number(props.season)
    const current = (data()?.season.selection === 'current' ? data()?.season.number : null) ?? latestSeason()
    const newest = Math.max(current ?? 0, selected ?? 0)
    return [
      { value: 'current', label: t('stats_current_season') },
      ...Array.from({ length: newest }, (_, index) => newest - index)
        .filter(number => number !== current || number === selected)
        .map(number => ({ value: String(number), label: `${t('stats_season')} ${number}` })),
    ]
  })
  return (
    <div class="cu-page cu-ladder">
      <div class="cu-ladder-head">
        <nav class="cu-tabs" aria-label={t('mode')}>
          <For
            each={LEADERBOARD_MODES.filter(
              mode => mode !== 'overall' || props.mode === 'overall' || overallSeasons()[props.season],
            )}
          >
            {mode => (
              <A
                class="cu-tab"
                href={`/leaderboards/${mode}${props.season === 'current' ? '' : `?season=${props.season}`}`}
                aria-current={props.mode === mode ? 'page' : undefined}
              >
                {ladderName(mode)}
              </A>
            )}
          </For>
        </nav>
        <div class="cu-ladder-tools">
          <Dropdown
            class="cu-filter-select"
            ariaLabel={t('stats_season')}
            tone="neutral"
            value={props.season}
            options={seasons()}
            onChange={value => props.onSeason(value)}
          />
          <Show when={props.viewerId && props.viewer}>
            <Button variant="secondary" size="sm" class="cu-ladder-jump" onClick={() => props.onJump()}>
              <span class="i-ph:crosshair-simple" aria-hidden="true" />
              {t('leaderboard_jump_to_me')}
            </Button>
          </Show>
        </div>
      </div>
      <Show
        when={data()}
        fallback={
          <Show
            when={props.page.status === 'loading' || props.page.status === 'idle'}
            fallback={<LeaderboardProblem page={props.page} onRetry={props.onRetry} />}
          >
            <Panel flush>
              <div class="cu-ladder-dist" aria-hidden="true">
                <span class="cu-skeleton" style={{ height: '10px', width: '100%' }} />
              </div>
              <div class="cu-ladder-skeleton">
                <SkeletonRows count={12} height={34} />
              </div>
            </Panel>
          </Show>
        }
      >
        {ladder => (
          <Show when={ladder().ready} fallback={<p class="cu-list-message">{t('leaderboard_not_ready')}</p>}>
            <Panel
              title={ladder().season.label}
              actions={
                <>
                  <span class="cu-muted cu-num">
                    {formatStatistic(ladder().total)} {t('leaderboard_players')}
                    <Show when={ladder().updatedAt}>
                      {updated => (
                        <span class="ml-4">
                          {t('leaderboard_updated')} {timeAgo(updated())}
                        </span>
                      )}
                    </Show>
                  </span>
                  <InfoTip text={minimumGamesText(ladder())} />
                </>
              }
              flush
            >
              <Show when={ladder().distribution?.length ? ladder().distribution : null}>
                {tiers => <RankDistribution tiers={tiers()} viewer={props.viewer} />}
              </Show>
              <Show when={ladder().items.length} fallback={<p class="cu-list-message">{minimumGamesText(ladder())}</p>}>
                <LeaderboardTable ladder={ladder()} viewerId={props.viewerId} focusId={props.focusId} />
                <LeaderboardPager ladder={ladder()} onOffset={props.onOffset} />
              </Show>
            </Panel>
          </Show>
        )}
      </Show>
    </div>
  )
}

function minimumGamesText(
  ladder: Pick<PublicLeaderboardPage, 'mode' | 'minimumGames' | 'minimumIncludesEarlierSeasons' | 'minimumSeasonGames'>,
) {
  const after =
    ladder.mode === 'overall'
      ? t('leaderboard_overall_minimum_after')
      : ladder.minimumIncludesEarlierSeasons
        ? t('leaderboard_mode_minimum_after')
        : t('leaderboard_minimum_after')
  const text = `${t('leaderboard_minimum_before')} ${formatStatistic(ladder.minimumGames)} ${after}`
  if (!ladder.minimumSeasonGames) return text
  const count = formatStatistic(ladder.minimumSeasonGames)
  if (
    ladder.mode !== 'overall' &&
    !ladder.minimumIncludesEarlierSeasons &&
    ladder.minimumSeasonGames >= ladder.minimumGames
  )
    return t('leaderboard_season_minimum', { count })
  return `${text} ${ladder.mode === 'overall' ? t('leaderboard_overall_season_minimum', { count }) : t('leaderboard_mode_season_minimum', { count })}`
}

function LeaderboardProblem(props: { page: PublicRead<PublicLeaderboardPage>; onRetry?: () => void }) {
  return (
    <div class="cu-list-message" role={props.page.status === 'error' ? 'alert' : 'status'}>
      <p>
        {t(
          props.page.status === 'missing'
            ? 'leaderboard_missing'
            : props.page.status === 'unconfigured'
              ? 'stats_service_unavailable'
              : 'leaderboard_failed',
        )}
      </p>
      <Show when={props.page.status === 'error' && props.onRetry}>
        <Button variant="secondary" onClick={() => props.onRetry?.()}>
          {t('retry')}
        </Button>
      </Show>
    </div>
  )
}

type Distribution = NonNullable<PublicLeaderboardPage['distribution']>

/** The distribution segment a row belongs to: Champions have their own, ahead of Elite. */
const ladderTier = (rank: PublicLeaderboardRow['rank']) => (rank.champion ? 'champion' : rank.tier)
const tierLabel = (tier: Distribution[number]) =>
  tier.tier === 'champion' ? t('stats_champion') : (tier.label ?? tier.tier)

/** Players per tier as one bar, highest tier on the left, with a marker where the viewer stands. */
export function RankDistribution(props: { tiers: Distribution; viewer: ViewerPlace | null }) {
  const total = () => props.tiers.reduce((sum, tier) => sum + tier.players, 0)
  const share = (players: number) => (total() > 0 ? (players / total()) * 100 : 0)
  const marker = createMemo(() => {
    const place = props.viewer
    if (!place || total() <= 0) return null
    let start = 0
    let end = 100
    let before = 0
    for (const tier of props.tiers) {
      const width = share(tier.players)
      if (tier.tier === place.tier) {
        start = share(before)
        end = start + width
        break
      }
      before += tier.players
    }
    const at = ((place.position - 0.5) / total()) * 100
    return { at: Math.max(start, Math.min(end, at)), position: place.position }
  })
  const label = () =>
    `${t('leaderboard_distribution')}: ${props.tiers.map(tier => `${tierLabel(tier)} ${formatPercent(share(tier.players))}`).join(', ')}`
  return (
    <div class="cu-ladder-dist">
      <div class="cu-ladder-dist-bar" role="img" aria-label={label()}>
        <For each={props.tiers}>
          {tier => (
            <span
              class="cu-ladder-dist-segment"
              style={{
                'flex-grow': String(Math.max(tier.players, 0)),
                '--cu-tier-color': rankEmblem(tier.tier)?.color ?? UNRANKED_COLOR,
              }}
            />
          )}
        </For>
        <Show when={marker()}>
          {value => (
            <span class="cu-ladder-dist-you" style={{ left: `${value().at}%` }} data-edge={edge(value().at)}>
              <span class="cu-num">
                {t('leaderboard_you')} #{formatStatistic(value().position)}
              </span>
            </span>
          )}
        </Show>
      </div>
      <ul class="cu-ladder-dist-legend">
        <For each={props.tiers}>
          {tier => (
            <li data-viewer={tier.tier === props.viewer?.tier || undefined}>
              <RankEmblem tier={tier.tier} label={tierLabel(tier)} size={14} showLabel />
              <span class="cu-muted cu-num">{formatPercent(share(tier.players))}</span>
            </li>
          )}
        </For>
      </ul>
    </div>
  )
}

const edge = (at: number) => (at < 6 ? 'start' : at > 94 ? 'end' : undefined)

function LeaderboardTable(props: { ladder: PublicLeaderboardPage; viewerId: string | null; focusId: string | null }) {
  let table: HTMLTableElement | undefined
  const legacy = () => props.ladder.system === 'legacy'
  // Scroll the viewer's row into the middle once their page is on screen.
  createEffect(
    () => (props.focusId && props.ladder.focus?.playerId === props.focusId ? props.focusId : null),
    id => {
      if (!id) return
      requestAnimationFrame(() => {
        const row = table?.querySelector<HTMLElement>(`tr[data-player="${CSS.escape(id)}"]`)
        row?.scrollIntoView?.({ block: 'center' })
        row?.querySelector<HTMLElement>('.cu-player-link')?.focus({ preventScroll: true })
      })
    },
  )
  return (
    <div class="cu-panel-scroll">
      <table class="cu-table cu-ladder-table" ref={table}>
        <thead>
          <tr>
            <th scope="col" class="cu-num">
              #
            </th>
            <th scope="col">{t('player')}</th>
            <th scope="col">{t('leaderboard_rank')}</th>
            <th scope="col" class="cu-num">
              {legacy() ? t('leaderboard_rating') : 'RP'}
            </th>
            <th scope="col" class="cu-num">
              {t('profile_record')}
            </th>
            <th scope="col">{t('win_rate')}</th>
            <th scope="col">{t('leaderboard_most_played')}</th>
          </tr>
        </thead>
        <tbody>
          <For each={props.ladder.items}>
            {row => (
              <LeaderboardRow
                row={row}
                legacy={legacy()}
                self={row.player.playerId === props.viewerId}
                focused={row.player.playerId === props.focusId}
              />
            )}
          </For>
        </tbody>
      </table>
    </div>
  )
}

function LeaderboardRow(props: { row: PublicLeaderboardRow; legacy: boolean; self: boolean; focused: boolean }) {
  const rank = () => props.row.rank
  return (
    <tr
      data-player={props.row.player.playerId}
      data-self={props.self || undefined}
      data-focused={props.focused || undefined}
      aria-current={props.self ? 'true' : undefined}
    >
      <td class="cu-num cu-ladder-position">{formatStatistic(props.row.position)}</td>
      <th scope="row" class="cu-ladder-player">
        <PlayerName player={props.row.player} strong={props.self} cardBeside />
      </th>
      <td>
        <RankEmblem
          tier={rank().tier}
          champion={rank().champion}
          label={rank().champion ? t('stats_champion') : rank().label}
          size={16}
          showLabel
        />
      </td>
      <td class="cu-num cu-ladder-rating" data-legacy={props.legacy || undefined}>
        {rank().rating == null ? '' : formatStatistic(rank().rating)}
      </td>
      <td class="cu-num">
        <RecordText wins={rank().wins} games={rank().games} hideRate />
      </td>
      <td class="cu-ladder-rate">
        <WinRateBar wins={rank().wins} games={rank().games} />
      </td>
      <td>
        <span class="cu-ladder-leaders">
          <For each={props.row.leaders.slice(0, 3)}>
            {leader => (
              <LeaderPortrait
                leaderId={leader.leaderId}
                size={24}
                href={playerLeaderHref(props.row.player.playerId, leader.leaderId, '')}
              />
            )}
          </For>
        </span>
      </td>
    </tr>
  )
}

function LeaderboardPager(props: { ladder: PublicLeaderboardPage; onOffset: (offset: number) => void }) {
  const first = () => props.ladder.items[0]?.position ?? props.ladder.offset + 1
  const last = () => props.ladder.items.at(-1)?.position ?? first()
  return (
    <Show when={props.ladder.offset > 0 || props.ladder.nextOffset != null}>
      <div class="cu-pagination cu-ladder-pager">
        <span class="cu-muted cu-num">
          {formatStatistic(first())}–{formatStatistic(last())} {t('stats_of')} {formatStatistic(props.ladder.total)}
        </span>
        <Button
          variant="secondary"
          size="sm"
          disabled={props.ladder.offset <= 0}
          onClick={() => props.onOffset(Math.max(0, props.ladder.offset - LEADERBOARD_PAGE_SIZE))}
        >
          {t('previous')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={props.ladder.nextOffset == null}
          onClick={() => props.onOffset(props.ladder.nextOffset!)}
        >
          {t('next')}
        </Button>
      </div>
    </Show>
  )
}
