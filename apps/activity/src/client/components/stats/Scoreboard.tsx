import type { PublicMatch } from '../../client/public-data'
import type { MatchExtras } from './context'
import type { MatchPlayer } from './format'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { netGoldTurns, OVERVIEW_METRICS, valueAt } from '../../client/analysis-view'
import { t } from '../../client/i18n'
import { metricLabel } from '../../client/statistics-labels'
import { ratingKind } from '../../client/statistics-model'
import { formatStatistic } from '../../client/StatisticsChart'
import { Slider } from '../ui/Slider'
import { Tooltip } from '../ui/Tooltip'
import { KeywordBadges } from './Badge'
import { buildSummary } from './build-order'
import { BuildStrip } from './BuildStrip'
import { useStatsData } from './context'
import { BanSquares, RatingChange, Skeleton, SkeletonRows, StatBar } from './Figures'
import { isFfa, leaderInfo, matchTeams, ordinal, teamName } from './format'
import { gameIcon } from './game-types'
import { LeaderPortrait, PlayerName } from './Identity'
import { playerData } from './profile-data'
import './stats.css'

export function ScoreboardSkeleton() {
  return (
    <section class="cu-scoreboard">
      <Skeleton height={34} />
      <For each={[0, 1]}>
        {() => (
          <>
            <Skeleton height={44} />
            <div class="py-0.75">
              <SkeletonRows count={4} height={54} />
            </div>
          </>
        )}
      </For>
    </section>
  )
}

type Metric = (typeof OVERVIEW_METRICS)[number]['metric']

/**
 * Every player in one table so the columns line up across teams. Each team opens with a header row: name,
 * crown and result, average RP before the match, team totals and bans. With a recording, the yield columns show
 * the chosen turn.
 */
export function Scoreboard(props: {
  match: PublicMatch
  ownerId?: string | null
  compact?: boolean
  query?: string
  report?: PublicGameAnalysis | null
  /** A small action after a player's name, such as opening the owner's matches with that player. */
  playerAction?: (player: MatchPlayer) => JSX.Element
}) {
  const data = useStatsData()
  const extras = (): MatchExtras | null => data.matchExtras?.(props.match.id) ?? null
  const report = () => props.report ?? null
  const turns = () => report()?.coverage.turns ?? []
  const [picked, setPicked] = createSignal<number | null>(null)
  const turn = () => picked() ?? turns().at(-1) ?? 0
  const ffa = () => isFfa(props.match)
  const playerTurns = createMemo(
    () => new Map((report()?.players ?? []).map(player => [player.playerId, netGoldTurns(player.turns)] as const)),
  )
  const value = (playerId: string, metric: Metric) => {
    const entries = playerTurns().get(playerId)
    return entries ? valueAt(entries, metric, turn()) : null
  }
  const maxima = createMemo(() => {
    const result = {} as Record<Metric, number>
    for (const { metric } of OVERVIEW_METRICS)
      result[metric] = Math.max(0, ...props.match.participants.map(player => value(player.playerId, metric) ?? 0))
    return result
  })
  const total = (players: readonly MatchPlayer[], metric: Metric) => {
    const values = players
      .map(player => value(player.playerId, metric))
      .filter((entry): entry is number => entry != null)
    return values.length ? values.reduce((sum, entry) => sum + entry, 0) : null
  }
  const builds = createMemo(() => {
    const analysis = report()
    return new Map(
      props.match.participants.map(player => [
        player.playerId,
        analysis ? buildSummary(analysis, player.playerId) : (playerData(player).build ?? null),
      ]),
    )
  })
  const hasBuilds = () => [...builds().values()].some(Boolean)
  const hasKeywords = () => props.match.participants.some(player => playerData(player).keywords?.length)
  const kind = () => ratingKind(props.match.participants.map(player => player.rating))
  const rated = () => props.match.participants.some(player => player.rating.system != null)
  const groups = createMemo(() => (ffa() ? [matchTeams(props.match).flat()] : matchTeams(props.match)))
  const bans = (players: readonly MatchPlayer[] | null) =>
    (props.match.draft?.bans ?? [])
      .filter(ban => (players ? players.some(player => player.playerId === ban.playerId) : true))
      .map(ban => ban.leaderId)
  const unassignedBans = () =>
    ffa()
      ? bans(null)
      : (props.match.draft?.bans ?? [])
          .filter(ban => !props.match.participants.some(player => player.playerId === ban.playerId))
          .map(ban => ban.leaderId)
  const columns = () => 1 + (ffa() ? 1 : 0) + (hasBuilds() ? 1 : 0) + (hasKeywords() ? 1 : 0)

  return (
    <section class="cu-scoreboards" data-compact={props.compact || undefined}>
      <Show when={report() && !props.compact && turns().length > 1}>
        <div class="cu-scoreboard-turn">
          <span class="cu-num">
            {t('stats_turn')} {turn()}
          </span>
          <Slider
            ariaLabel={t('stats_turn')}
            min={turns()[0]!}
            max={turns().at(-1)!}
            step={1}
            value={turn()}
            onInput={setPicked}
          />
        </div>
      </Show>
      <div class="cu-scoreboard">
        <table class="cu-scoreboard-table">
          <thead>
            <tr>
              <Show when={ffa()}>
                <th scope="col" class="cu-num cu-scoreboard-place">
                  {t('stats_place')}
                </th>
              </Show>
              <th scope="col" class="cu-scoreboard-player-col">
                {t('player')}
              </th>
              <Show when={hasBuilds()}>
                <th scope="col" class="cu-scoreboard-build-col">
                  {t('stats_build')}
                </th>
              </Show>
              <Show when={hasKeywords()}>
                <th scope="col" class="cu-scoreboard-badges-col">
                  <span class="client-sr-only">{t('stats_keywords')}</span>
                </th>
              </Show>
              <Show when={report()}>
                <For each={OVERVIEW_METRICS}>
                  {entry => (
                    <th scope="col" class="cu-num cu-scoreboard-metric">
                      <Tooltip content={metricLabel(entry.metric)}>
                        {trigger => (
                          <img {...trigger} src={gameIcon(entry.icon)} alt={metricLabel(entry.metric)} tabindex="0" />
                        )}
                      </Tooltip>
                    </th>
                  )}
                </For>
              </Show>
              <Show when={rated()}>
                <th scope="col" class="cu-num cu-scoreboard-rating">
                  {kind() === 'legacy' ? t('stats_rating_change') : 'RP'}
                </th>
              </Show>
            </tr>
          </thead>
          <For each={groups()}>
            {(players, index) => {
              const team = () => players[0]?.team ?? index()
              const won = () => players.every(player => player.placement === 1)
              const lost = () => players.some(player => player.placement != null) && !won()
              const averageRp = () => {
                const values = players
                  .filter(
                    player => player.rating.system === 'rp' && player.rating.ready && player.rating.before != null,
                  )
                  .map(player => player.rating.before!)
                return values.length ? Math.round(values.reduce((sum, entry) => sum + entry, 0) / values.length) : null
              }
              return (
                <tbody data-result={ffa() ? undefined : won() ? 'win' : lost() ? 'loss' : undefined}>
                  <Show when={!ffa()}>
                    <tr class="cu-scoreboard-team">
                      <th scope="colgroup" colspan={columns()}>
                        <div class="cu-scoreboard-team-head">
                          <Show when={won()}>
                            <span class="cu-scoreboard-crown i-ph:crown-simple-fill" aria-hidden="true" />
                          </Show>
                          <strong>{teamName(team())}</strong>
                          <Show when={won() || lost()}>
                            <span class="cu-scoreboard-result">{t(won() ? 'stats_victory' : 'stats_defeat')}</span>
                          </Show>
                          <Show when={averageRp() != null}>
                            <span class="cu-muted cu-num">
                              {t('stats_average')} {formatStatistic(averageRp())} RP
                            </span>
                          </Show>
                          <Show when={bans(players).length}>
                            <span class="cu-scoreboard-team-bans">
                              <span class="cu-muted">{t('bans')}</span>
                              <BanSquares leaderIds={bans(players)} version={props.match.leaderDataVersion} />
                            </span>
                          </Show>
                        </div>
                      </th>
                      <Show when={report()}>
                        <For each={OVERVIEW_METRICS}>
                          {entry => (
                            <td class="cu-num cu-scoreboard-total">{formatStatistic(total(players, entry.metric))}</td>
                          )}
                        </For>
                      </Show>
                      <Show when={rated()}>
                        <td />
                      </Show>
                    </tr>
                  </Show>
                  <For each={players}>
                    {player => (
                      <tr data-owner={player.playerId === props.ownerId || undefined}>
                        <Show when={ffa()}>
                          <td class="cu-num cu-scoreboard-place" data-win={player.placement === 1 || undefined}>
                            {player.placement == null ? '' : ordinal(player.placement)}
                          </td>
                        </Show>
                        <td>
                          <div class="cu-scoreboard-player">
                            <LeaderPortrait
                              leaderId={player.leaderId}
                              version={props.match.leaderDataVersion}
                              size={32}
                            />
                            <div>
                              <PlayerName
                                player={player}
                                avatar={false}
                                strong={player.playerId === props.ownerId}
                                rank={extras()?.rankAfter?.[player.playerId]}
                                query={props.query}
                              />
                              <Show when={leaderInfo(player.leaderId, props.match.leaderDataVersion)}>
                                {leader => <span class="cu-scoreboard-leader">{leader().name}</span>}
                              </Show>
                            </div>
                            {props.playerAction?.(player)}
                          </div>
                        </td>
                        <Show when={hasBuilds()}>
                          <td>
                            <BuildStrip build={builds().get(player.playerId)} />
                          </td>
                        </Show>
                        <Show when={hasKeywords()}>
                          <td>
                            <KeywordBadges keywords={playerData(player).keywords} />
                          </td>
                        </Show>
                        <Show when={report()}>
                          <For each={OVERVIEW_METRICS}>
                            {entry => (
                              <td class="cu-num cu-scoreboard-stat">
                                <Show when={value(player.playerId, entry.metric) != null}>
                                  <StatBar
                                    value={value(player.playerId, entry.metric)!}
                                    max={maxima()[entry.metric]}
                                    tone={player.playerId === props.ownerId ? 'accent' : undefined}
                                  />
                                </Show>
                              </td>
                            )}
                          </For>
                        </Show>
                        <Show when={rated()}>
                          <td class="cu-num cu-scoreboard-rating">
                            <RatingChange rating={player.rating} unit={kind() === 'mixed'} />
                            <Show
                              when={player.rating.system === 'rp' && player.rating.ready && player.rating.after != null}
                            >
                              <span class="cu-muted">{formatStatistic(player.rating.after)} RP</span>
                            </Show>
                          </td>
                        </Show>
                      </tr>
                    )}
                  </For>
                </tbody>
              )
            }}
          </For>
        </table>
      </div>
      <Show when={unassignedBans().length}>
        <div class="cu-scoreboard-bans">
          <span class="cu-muted">{t('bans')}</span>
          <BanSquares leaderIds={unassignedBans()} version={props.match.leaderDataVersion} />
        </div>
      </Show>
    </section>
  )
}
