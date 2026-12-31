import type { AnalysisView } from './analysis-view'
import type { MatchVote } from './match-votes'
import type { GameRating } from './PlayerRating'
import type { StatisticsSearch } from './public-data'
import { createMemo, For, Show } from 'solid-js'
import { InfoTip } from '../components/stats/Figures'
import { teamName } from '../components/stats/format'
import { LeaderPortrait } from '../components/stats/Identity'
import { Tabs } from '../components/ui/Tabs'
import { TurnTimeline } from '../components/viz'
import { isEmbedded } from '../platform/desktop-platform'
import { counted } from './analysis-view'
import { Differences } from './Differences'
import { formatStatistic as number } from './format-statistic'
import { outcomeLabel, outcomeWinners } from './game-outcome'
import { GoldDeals } from './GoldDeals'
import { t } from './i18n'
import { keyEvents } from './key-events'
import { MatchVoteRow } from './MatchVoteRow'
import { hasMilitary, MilitaryTab } from './MilitaryTab'
import { PaceReview, PlayerResult, selectedSubject } from './PaceReview'
import { PlayerButtons } from './PlayerButtons'
import { PlayerFacts } from './PlayerFacts'
import { RatingCard, ratingShown } from './PlayerRating'
import { searchValue } from './public-data'
import './game-review.css'

export interface ExplorerProps {
  view: AnalysisView
  teamMode: boolean
  viewerId?: string | null
  reviewPart?: 'teams'
  vote?: MatchVote | null
  search: StatisticsSearch
  /** Every player's score, or nothing for a game that has none. */
  rating?: GameRating | null
  update: (value: Record<string, string | undefined>) => void
}

type PlayerProps = Pick<ExplorerProps, 'view' | 'viewerId' | 'search' | 'update' | 'vote' | 'rating'>

/** Scores wait until the vote is answered or skipped, so they don't sway it. */
const ratingHidden = (props: Pick<ExplorerProps, 'vote'>) => !!props.vote && !props.vote.settled()

const shownRating = (props: Pick<ExplorerProps, 'view' | 'rating'>) =>
  ratingShown(gameMode(props.view)) ? props.rating : null

const militaryShown = (props: Pick<ExplorerProps, 'view' | 'search'>) =>
  searchValue(props.search, 'tab') === 'military' && hasMilitary(props.view)

function GameTabs(props: Pick<ExplorerProps, 'view' | 'search' | 'update'>) {
  return (
    <Show when={hasMilitary(props.view)}>
      <Tabs
        class="pg-game-tabs"
        ariaLabel={t('stats_postgame')}
        value={militaryShown(props) ? 'military' : 'overview'}
        options={[
          { value: 'overview', label: t('profile_overview') },
          { value: 'military', label: t('stats_group_military') },
        ]}
        onChange={value => props.update({ tab: value === 'military' ? value : undefined })}
      />
    </Show>
  )
}

export function PlayerBar(props: PlayerProps & { tabs?: boolean }) {
  const selected = createMemo(() => selectedSubject(props.view, props.search, props.viewerId))
  return (
    <Show
      when={props.view.subjects.length > 1}
      fallback={
        <Show when={props.tabs}>
          <GameTabs {...props} />
        </Show>
      }
    >
      <div class="pg-players" role="group" aria-label={t('stats_pace_player')}>
        <PlayerButtons
          view={props.view}
          selected={selected()}
          update={props.update}
          rating={shownRating(props)}
          ratingHidden={ratingHidden(props)}
        />
        <Show when={props.tabs}>
          <GameTabs view={props.view} search={props.search} update={props.update} />
        </Show>
      </div>
    </Show>
  )
}

function gameMode(view: AnalysisView) {
  const teams = view.subjects.map(subject => subject.team)
  const sizes = [...Map.groupBy(teams, team => team).values()].map(team => team.length)
  if (!teams.includes(null) && sizes.length > 1 && (teams.length === 2 || sizes.some(size => size > 1)))
    return sizes.join('v')
  if (teams.length === 2) return '1v1'
  return view.pace?.mode === 'ffa' ? t('stats_pace_ffa') : null
}

/** Who won and how, the turn, the mode, and the players to switch between. */
export function GameHeader(props: PlayerProps) {
  const winners = () => outcomeWinners(props.view)
  const name = () => {
    const [first, second] = winners()
    return second && first!.team != null ? teamName(first!.team) : first!.label
  }
  const selected = createMemo(() => selectedSubject(props.view, props.search, props.viewerId))
  const won = () => winners().length > 0
  const result = () => (selected()?.placement == null ? undefined : selected()!.placement === 1 ? 'win' : 'loss')
  return (
    <>
      <header class="pg-game" data-compact={!won() || undefined} data-result={result()}>
        <div class="pg-game-row">
          <Show when={won()}>
            <span class="pg-side-leaders" aria-hidden="true">
              <For each={winners()}>{row => <LeaderPortrait leaderId={row.leaderId ?? null} size={32} plain />}</For>
            </span>
            <strong class="pg-game-winner">
              {name()} {t('stats_won')}
            </strong>
            <Show when={props.view.outcome}>{outcome => <span class="pg-tag">{outcomeLabel(outcome())}</span>}</Show>
          </Show>
          <span class="pg-game-facts cu-num">
            <span>
              {t('stats_turn')} {props.view.coverage.turns.at(-1) ?? 0}
            </span>
            <Show when={gameMode(props.view)}>{mode => <span>{mode()}</span>}</Show>
          </span>
          <Show when={won() && selected()}>{subject => <PlayerResult subject={subject()} />}</Show>
        </div>
        <PlayerFacts view={props.view} subject={selected()} fighting={militaryShown(props)} />
      </header>
      <PlayerBar {...props} tabs />
    </>
  )
}

export function GameReview(props: ExplorerProps) {
  const coverage = () => props.view.coverage
  const last = () => coverage().turns.at(-1) ?? 0
  const you = createMemo(() => selectedSubject(props.view, props.search, props.viewerId))
  const events = createMemo(() => keyEvents(props.view, you()))
  return (
    <>
      <Show when={props.reviewPart} fallback={<GameHeader {...props} />}>
        <GameTabs {...props} />
      </Show>
      <Show when={coverage().gaps.length || coverage().failedCaptures}>
        <div class="stats-analysis-coverage">
          <Show when={coverage().gaps.length}>
            <span>
              {coverage().gaps.length === 1
                ? t('stats_one_gap')
                : `${number(coverage().gaps.length)} ${t('stats_gaps')}`}
            </span>
          </Show>
          <Show when={coverage().failedCaptures}>
            <span>
              {coverage().failedCaptures === 1
                ? t('stats_one_unreadable')
                : `${number(coverage().failedCaptures)} ${t('stats_unreadable_saves')}`}
            </span>
          </Show>
          <InfoTip text={t('stats_coverage_explanation')} />
        </div>
      </Show>
      <Show
        when={coverage().state !== 'unavailable' && props.view.subjects.some(subject => subject.turns.some(counted))}
        fallback={<p role="status">{t('stats_no_observations')}</p>}
      >
        <Show when={!militaryShown(props)} fallback={<MilitaryTab view={props.view} you={you()} />}>
          <Show when={!props.reviewPart}>
            <MatchVoteRow vote={props.vote} />
          </Show>
          <Show when={!isEmbedded()}>
            <Differences view={props.view} you={you()} update={props.update} />
          </Show>
          <RatingCard rating={shownRating(props)} you={you()} hidden={ratingHidden(props)} />
          <PaceReview
            part={props.reviewPart}
            view={props.view}
            viewerId={props.viewerId}
            cursor={last()}
            search={props.search}
            update={props.update}
          />
          <Show when={events().length}>
            <section class="pg-card pg-events">
              <div class="pg-card-head">
                <h4>{t('stats_key_events')}</h4>
              </div>
              <TurnTimeline
                items={events()}
                to={Math.max(10, Math.ceil(last() / 10) * 10)}
                names
                label={t('stats_key_events')}
              />
            </section>
          </Show>
          <GoldDeals view={props.view} you={you()} />
        </Show>
      </Show>
    </>
  )
}
