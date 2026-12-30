import type { PlayerProfile, PublicMatch, PublicRead } from './public-data'
// The screen that opens after the viewer's match is reported: result, RP into the division, highlights, next steps.
import type { RankBefore } from './results'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import type { PublicModeRank } from '@civup/session/public-statistics'
import type { JSX } from '@solidjs/web'
import { useNavigate, useParams } from '@solidjs/router'
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from 'solid-js'
import { createDefaultGameSettingsAgreement, parseGameMode } from '@civup/game'
import { Banner } from '../components/stats/Banner'
import { Panel, Skeleton } from '../components/stats/Figures'
import { exactDate, matchMapName, matchResult, matchTime, playTypeName, signed } from '../components/stats/format'
import { KeyMomentCards } from '../components/stats/MatchOverview'
import { RankCrest } from '../components/stats/Rank'
import { rankCrestUrl } from '../components/stats/rank-map'
import { Scoreboard, ScoreboardSkeleton } from '../components/stats/Scoreboard'
import { Button, buttonClass } from '../components/ui/Button'
import { resolveAssetUrl } from '../lib/asset-url'
import { account } from './account'
import { t } from './i18n'
import { A } from './Link'
import { createMatchAnalysis } from './MatchAnalysis'
import { useMatches } from './MatchProvider'
import { animateWithMotion, motionEnabled } from './preferences'
import { createPublicRead } from './public-data'
import { divisionProgress, isRankUp, markShown, rankBefore, shown } from './results'
import { scoutingLadder } from './scouting'
import { formatStatistic } from './StatisticsChart'
import './results-page.css'

export default function ResultsPage() {
  const params = useParams()
  const navigate = useNavigate()
  const matches = useMatches()
  const matchId = () => params.matchId!
  const state = createPublicRead<PublicMatch>(
    () => `/matches/${encodeURIComponent(matchId())}`,
    '/api/public/statistics',
  )
  const match = () => {
    const value = state()
    return value.status === 'ready' ? value.data : null
  }
  const viewerId = () => account()?.playerId ?? null
  const playing = () => !!viewerId() && !!match()?.participants.some(player => player.playerId === viewerId())
  const profile = createPublicRead<PlayerProfile>(() =>
    playing() ? `/players/${encodeURIComponent(viewerId()!)}?season=current` : null,
  )
  const analysis = createMatchAnalysis(match, () => true)
  const [tried, setTried] = createSignal(false)
  const playAgain = async () => {
    const value = match()
    const mode = parseGameMode(value?.gameMode)
    const actor = account()
    if (!value || !mode || !matches) return
    setTried(true)
    const playType = value.playType ?? 'normal'
    const result = await matches.create(mode, {
      ...createDefaultGameSettingsAgreement({
        presetId: value.gameSettings?.preset?.id,
        redDeath: value.ruleset === 'red-death',
        playType,
      }),
      playType,
    })
    if (result?.isCurrent() && actor?.accountId === account()?.accountId && actor?.playerId === account()?.playerId)
      navigate(`/match/${encodeURIComponent(result.sessionId)}`)
  }
  const retryCreate = async () => {
    const actor = account()
    const result = await matches?.retryCreate()
    if (result?.isCurrent() && actor?.accountId === account()?.accountId && actor?.playerId === account()?.playerId)
      navigate(`/match/${encodeURIComponent(result.sessionId)}`)
  }
  return (
    <ResultsView
      state={state()}
      viewerId={viewerId()}
      profile={profile()}
      before={account() ? rankBefore(account()!.accountId, matchId()) : null}
      report={analysis.report()}
      seen={key => !!account() && shown(account()!.accountId, key)}
      onSeen={key => account() && markShown(account()!.accountId, key)}
      playAgain={
        playing() && matches && parseGameMode(match()?.gameMode)
          ? {
              disabled: matches.busy() || !!matches.pendingCreate(),
              run: () => void playAgain(),
              notice: tried() ? (
                <PlayAgainNotice
                  failed={matches.failed()}
                  failure={t(matches.failureMessage())}
                  pending={
                    !matches.busy() && matches.pendingCreate()?.status !== 'submitting' && matches.pendingCreate()
                  }
                  onRetry={() => void retryCreate()}
                />
              ) : undefined,
            }
          : null
      }
    />
  )
}

function PlayAgainNotice(props: {
  failed: boolean
  failure: string
  pending: false | null | { status: string }
  onRetry: () => void
}) {
  return (
    <Show
      when={props.pending}
      fallback={
        <Show when={props.failed}>
          <p class="cu-results-notice" role="alert">
            {props.failure}
          </p>
        </Show>
      }
    >
      {pending => (
        <p class="cu-results-notice" role="status">
          {t(pending().status === 'created' ? 'lobby_created_open_failed' : 'lobby_create_unconfirmed')}{' '}
          <button type="button" class="cu-link-button" onClick={() => props.onRetry()}>
            {t(pending().status === 'created' ? 'open_created_lobby' : 'retry_lobby_create')}
          </button>
        </p>
      )}
    </Show>
  )
}

/** The part of the profile read the results screen uses. */
export type ProfileRanks = Pick<PlayerProfile, 'ratings' | 'ratingsReady'>

export interface PlayAgain {
  disabled: boolean
  run: () => void
  notice?: JSX.Element
}

/** The viewer's rank on the match's ladder after the result, when the profile already includes it. */
export function rankAfter(match: PublicMatch, profile: PublicRead<ProfileRanks>, viewerId: string | null) {
  const player = match.participants.find(value => value.playerId === viewerId)
  if (!player || profile.status !== 'ready' || !profile.data.ratingsReady) return null
  const ladder = scoutingLadder(match.gameMode, { redDeath: match.ruleset === 'red-death' })
  const rank = profile.data.ratings.find(value => value.mode === ladder)
  return rank && rank.rating != null && rank.rating === player.rating.after ? rank : null
}

export function ResultsView(props: {
  state: PublicRead<PublicMatch>
  viewerId: string | null
  profile: PublicRead<ProfileRanks>
  before: RankBefore | null
  report: PublicGameAnalysis | null
  seen: (key: string) => boolean
  onSeen: (key: string) => void
  playAgain: PlayAgain | null
}) {
  const data = () => (props.state.status === 'ready' ? props.state.data : null)
  return (
    <div class="cu-page cu-results-page stats-page" data-wide>
      <Show
        when={data()}
        fallback={
          <Show
            when={props.state.status === 'loading' || props.state.status === 'idle'}
            fallback={
              <div class="cu-list-message" role="alert">
                <p>{t(props.state.status === 'missing' ? 'match_load_failed' : 'load_failed')}</p>
              </div>
            }
          >
            <Banner busy>
              <div class="cu-results-header">
                <div class="cu-results-title">
                  <div class="cu-match-title">
                    <Skeleton width="min(200px,100%)" height={46} />
                    <Skeleton width="min(360px,100%)" height={18} />
                  </div>
                  <Skeleton width="180px" height={36} />
                </div>
                <div class="cu-results-rating">
                  <Skeleton height={86} />
                </div>
              </div>
            </Banner>
            <ScoreboardSkeleton />
          </Show>
        }
      >
        {match => {
          const after = createMemo(() => rankAfter(match(), props.profile, props.viewerId))
          const celebration = () => {
            const to = after()
            if (!to || !props.before || !isRankUp(props.before, to)) return null
            const key = `rank:${match().id}:${props.before.tier ?? 'none'}:${to.tier}`
            return props.seen(key) ? null : { key, to }
          }
          const [dismissed, setDismissed] = createSignal<string | null>(null)
          return (
            <>
              <ResultsHeader match={match()} viewerId={props.viewerId} rank={after()} playAgain={props.playAgain} />
              <Show when={props.report}>
                {report => <ResultsHighlights match={match()} report={report()} viewerId={props.viewerId} />}
              </Show>
              <Scoreboard match={match()} ownerId={props.viewerId} report={props.report} />
              <Show when={celebration()?.key !== dismissed() && celebration()}>
                {value => (
                  <RankUpCelebration
                    tier={value().to.tier}
                    label={value().to.label}
                    onClose={() => {
                      props.onSeen(value().key)
                      setDismissed(value().key)
                    }}
                  />
                )}
              </Show>
            </>
          )
        }}
      </Show>
    </div>
  )
}

function ResultsHighlights(props: { match: PublicMatch; report: PublicGameAnalysis; viewerId: string | null }) {
  return (
    <Panel title={t('results_highlights')} class="cu-results-highlights">
      <KeyMomentCards
        match={props.match}
        report={props.report}
        viewerId={props.viewerId}
        href={`/match/${encodeURIComponent(props.match.id)}`}
      />
    </Panel>
  )
}

function bannerLeader(match: PublicMatch, viewerId: string | null) {
  const viewer = match.participants.find(player => player.playerId === viewerId)
  return (viewer ?? match.participants.find(player => player.placement === 1))?.leaderId ?? null
}

function ResultsHeader(props: {
  match: PublicMatch
  viewerId: string | null
  rank: PublicModeRank | null
  playAgain: PlayAgain | null
}) {
  const result = () => matchResult(props.match, props.viewerId)
  const player = () => props.match.participants.find(value => value.playerId === props.viewerId)
  const facts = () =>
    [
      props.match.modeLabel,
      playTypeName(props.match.playType),
      matchMapName(props.match),
      props.match.ruleset === 'red-death' ? 'Red Death' : null,
    ].filter(Boolean)
  return (
    <Banner leaderId={bannerLeader(props.match, props.viewerId)} version={props.match.leaderDataVersion}>
      <div class="cu-results-header" data-result={result().kind}>
        <div class="cu-results-title">
          <div class="cu-match-title">
            <h1>{result().label || t('stats_completed_match')}</h1>
            <p class="cu-match-meta">
              <For each={facts()}>{fact => <span>{fact}</span>}</For>
              <time datetime={new Date(matchTime(props.match)).toISOString()}>{exactDate(matchTime(props.match))}</time>
            </p>
          </div>
          <div class="cu-results-actions">
            <Show when={props.playAgain}>
              {value => (
                <Button variant="primary" disabled={value().disabled} onClick={() => value().run()}>
                  <span class="i-ph-arrow-clockwise-bold" aria-hidden="true" />
                  {t('results_play_again')}
                </Button>
              )}
            </Show>
            <A class={buttonClass('secondary')} href={`/match/${encodeURIComponent(props.match.id)}`}>
              {t('open_match')}
            </A>
          </div>
          {props.playAgain?.notice}
        </div>
        <Show when={player()?.rating.system === 'rp' && !props.match.legacy && player()}>
          {value => <ResultsRating rating={value().rating} rank={props.rank} />}
        </Show>
      </div>
    </Banner>
  )
}

/** RP counting from before to after, filling the division the player holds now. */
function ResultsRating(props: { rating: PublicMatch['participants'][number]['rating']; rank: PublicModeRank | null }) {
  const ready = () =>
    props.rating.ready && props.rating.before != null && props.rating.after != null && props.rating.delta != null
  const progress = () =>
    ready() && props.rank
      ? divisionProgress(props.rank.divisionMinimum, props.rating.before!, props.rating.after!)
      : null
  const [count, setCount] = createSignal(props.rating.before ?? 0)
  let fill: HTMLSpanElement | undefined
  onSettled(() => {
    if (!ready()) return
    const from = props.rating.before!
    const to = props.rating.after!
    if (!motionEnabled() || from === to) {
      setCount(to)
      return
    }
    const bar = progress()
    if (fill && bar) {
      animateWithMotion(fill, [{ transform: `scaleX(${bar.from})` }, { transform: `scaleX(${bar.to})` }], {
        duration: 700,
        delay: 150,
        easing: 'cubic-bezier(0.25, 0.6, 0.3, 1)',
        fill: 'backwards',
      })
    }
    const start = performance.now() + 150
    let frame = requestAnimationFrame(function step(now) {
      const time = Math.min(1, Math.max(0, (now - start) / 700))
      const eased = 1 - (1 - time) ** 3
      setCount(Math.round(from + (to - from) * eased))
      if (time < 1) frame = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(frame)
  })
  return (
    <div class="cu-results-rating">
      <Show
        when={ready()}
        fallback={
          <p class="cu-results-rating-pending" role="status">
            {t('results_rp_pending')}
          </p>
        }
      >
        <Show when={props.rank?.tier ? props.rank : null}>
          {rank => <RankCrest tier={rank().tier} label={rank().label} size={88} />}
        </Show>
        <div class="cu-results-rp">
          <Show when={props.rank?.label}>{label => <span class="cu-results-rank-label">{label()}</span>}</Show>
          <div class="cu-results-rp-line">
            <span class="cu-results-rp-value cu-num" aria-hidden="true">
              {formatStatistic(count())}
            </span>
            <span class="cu-results-rp-unit">{t('results_rp')}</span>
            <span
              class="cu-results-rp-delta cu-num"
              data-tone={props.rating.delta! > 0 ? 'win' : props.rating.delta! < 0 ? 'loss' : undefined}
            >
              {signed(props.rating.delta!)}
            </span>
            <span class="sr-only">
              {formatStatistic(props.rating.after!)} {t('results_rp')}
            </span>
          </div>
          <Show when={progress()}>
            {bar => (
              <div class="cu-results-division">
                <span class="cu-results-division-track" aria-hidden="true">
                  <span ref={fill} style={{ transform: `scaleX(${bar().to})` }} />
                </span>
                <span class="cu-results-division-range cu-num">
                  <span>{formatStatistic(bar().min)}</span>
                  <Show when={bar().max != null}>
                    <span>{formatStatistic(bar().max!)}</span>
                  </Show>
                </span>
              </div>
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}

const SHEET_STOPS = [
  [0, '#fff2cd', 0],
  [0.23, '#fff0c6', 0.12],
  [0.52, '#ffe4a2', 0.43],
  [0.78, '#fff2cd', 0.64],
  [0.92, '#fff6db', 0.47],
  [1, '#fff2c4', 0],
] as const
const EDGE_STOPS = [
  [0, '#fff2d8', 0],
  [0.45, '#fff3d9', 0.05],
  [0.72, '#fff8e4', 0.79],
  [1, '#fff1cd', 0],
] as const
/** The emblem lands, then one light sweep crosses it. */
const DROP_MS = 380
const SWEEP_MS = 1120

/** Centred rank-up over the results; a click anywhere or Escape closes it. */
export function RankUpCelebration(props: { tier: string | null; label: string | null; onClose: () => void }) {
  const id = createUniqueId()
  const url = () => resolveAssetUrl(rankCrestUrl(props.tier) ?? undefined)
  let dialog: HTMLDivElement | undefined
  let emblem: HTMLDivElement | undefined
  let band: SVGGElement | undefined
  onSettled(() => {
    dialog?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKey)
    if (motionEnabled()) {
      animateWithMotion(
        emblem!,
        [
          { transform: 'translateY(-56px) scale(1.16)', opacity: 0 },
          { transform: 'translateY(-14px) scale(1.04)', opacity: 1, offset: 0.6 },
          { transform: 'none', opacity: 1 },
        ],
        { duration: DROP_MS, easing: 'cubic-bezier(0.55, 0, 0.9, 0.4)', fill: 'backwards' },
      )
      band?.animate(
        [
          { transform: 'translateX(-185px)', opacity: 1 },
          { transform: 'translateX(600px)', opacity: 1 },
        ],
        { duration: SWEEP_MS, delay: DROP_MS + 60, easing: 'cubic-bezier(0.4, 0, 0.3, 1)' },
      )
    } else {
      emblem?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' })
    }
    return () => window.removeEventListener('keydown', onKey)
  })
  return (
    <div
      ref={dialog}
      class="cu-rankup"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      tabindex="-1"
      onClick={() => props.onClose()}
    >
      <div class="cu-rankup-body">
        <div ref={emblem} class="cu-rankup-emblem">
          <img src={url()} alt="" draggable="false" />
          <svg
            class="cu-rankup-sweep"
            viewBox="0 0 512 512"
            aria-hidden="true"
            style={{ 'mask-image': `url("${url()}")`, '-webkit-mask-image': `url("${url()}")` }}
          >
            <defs>
              <linearGradient id={`${id}-sheet`}>
                <For each={SHEET_STOPS}>
                  {([offset, color, opacity]) => <stop offset={offset} stop-color={color} stop-opacity={opacity} />}
                </For>
              </linearGradient>
              <linearGradient id={`${id}-edge`}>
                <For each={EDGE_STOPS}>
                  {([offset, color, opacity]) => <stop offset={offset} stop-color={color} stop-opacity={opacity} />}
                </For>
              </linearGradient>
            </defs>
            <g ref={band} class="cu-rankup-band">
              <g transform="skewX(13)">
                <path d="M-100 -15 H60 L87 515 H-137Z" fill={`url(#${id}-sheet)`} />
                <path d="M28 -15 H56 L83 515 H70Z" fill={`url(#${id}-edge)`} />
              </g>
            </g>
          </svg>
        </div>
        <p class="cu-rankup-kicker">{t('results_new_rank')}</p>
        <h2 id={`${id}-title`}>{props.label}</h2>
        <Button
          variant="secondary"
          onClick={event => {
            event.stopPropagation()
            props.onClose()
          }}
        >
          {t('results_continue')}
        </Button>
      </div>
    </div>
  )
}
