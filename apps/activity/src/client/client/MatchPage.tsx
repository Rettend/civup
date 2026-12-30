import type { MatchExtras } from '../components/stats/context'
import type { MatchRecording } from './game-outcome'
import type { PublicMatch, PublicRead } from './public-data'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import type { JSX } from '@solidjs/web'
import { useParams } from '@solidjs/router'
import { invoke } from '@tauri-apps/api/core'
import { createEffect, createSignal, For, onSettled, Show } from 'solid-js'
import { Banner } from '../components/stats/Banner'
import { useStatsData } from '../components/stats/context'
import { Panel, Skeleton } from '../components/stats/Figures'
import { exactDate, leaderInfo, matchMapName, matchResult, matchTime, playTypeName } from '../components/stats/format'
import { LeaderPortrait, PlayerName } from '../components/stats/Identity'
import { MatchOverview } from '../components/stats/MatchOverview'
import { duration } from '../components/stats/MatchRow'
import { Scoreboard, ScoreboardSkeleton } from '../components/stats/Scoreboard'
import { ScoutingPlayersPanel } from '../components/stats/Scouting'
import { Button } from '../components/ui/Button'
import { copyTextToClipboard } from '../lib/clipboard'
import { isDesktop } from '../platform/desktop-platform'
import { account } from './account'
import { confirmedWinners, outcomeLabel, recordedOutcome } from './game-outcome'
import { displaySetting } from './GameSettingsPanel'
import { t } from './i18n'
import { leaderTypeForId } from './leader-types'
import { createMatchAnalysis, MatchFiles, MatchPlayers, MatchReview, MatchStatistics } from './MatchAnalysis'
import { createPublicRead, publicServiceOrigin } from './public-data'
import { scoutingLadder, useScouting } from './scouting'
import { ScoutingProvider } from './ScoutingProvider'
import './match-page.css'

/** Slots that the result controls fill: the "…" menu and the line under the header. */
export interface MatchHeaderParts {
  menu?: JSX.Element
  note?: JSX.Element
}
export interface MatchResultContext {
  players: PublicMatch['participants']
  refresh: () => void
  header: (parts: MatchHeaderParts) => JSX.Element
}
export type MatchResultActions = (matchId: string, context: MatchResultContext) => JSX.Element

/** This computer's recording of a match whose server doesn't say how it ended. */
function createMatchRecording(match: () => PublicMatch | null, sessionId: () => string | undefined) {
  const [recording, setRecording] = createSignal<MatchRecording | null>(null)
  createEffect(
    () => {
      const value = match()
      if (!isDesktop() || !value || value.outcome || !confirmedWinners(value).length) return ''
      return JSON.stringify([...new Set([value.id, sessionId() ?? value.id])])
    },
    sessions => {
      setRecording(null)
      if (!sessions) return
      let current = true
      void invoke<MatchRecording | null>('companion_match_recording', { sessions: JSON.parse(sessions) })
        .then(value => {
          if (current) setRecording(value)
        })
        .catch(error => console.error('The recording of this match could not be read', error))
      return () => {
        current = false
      }
    },
  )
  return recording
}

export function MatchPageView(
  props: {
    resultActions?: MatchResultActions
    liveFallback?: () => JSX.Element
  } = {},
) {
  const params = useParams()
  const [revision, setRevision] = createSignal(0)
  const refresh = () => setRevision(value => value + 1)
  const state = createPublicRead<PublicMatch>(
    () => `/matches/${encodeURIComponent(params.sessionId!)}`,
    '/api/public/statistics',
    revision,
  )
  const loaded = () => {
    const value = state()
    return value.status === 'ready' ? value.data : null
  }
  return (
    <Show when={state().status !== 'missing' || !props.liveFallback} fallback={props.liveFallback?.()}>
      <ScoutingProvider
        ids={loaded()?.participants.map(player => player.playerId) ?? []}
        ladder={loaded() && scoutingLadder(loaded()!.gameMode, { redDeath: loaded()!.ruleset === 'red-death' })}
      >
        <MatchView
          state={state()}
          sessionId={params.sessionId}
          viewerId={account()?.playerId}
          resultActions={props.resultActions}
          refresh={refresh}
          analysis
        />
      </ScoutingProvider>
    </Show>
  )
}

export function MatchView(props: {
  state: PublicRead<PublicMatch>
  /** The match's ID in the address, which this computer's recording may use. */
  sessionId?: string
  viewerId?: string | null
  resultActions?: MatchResultActions
  refresh?: () => void
  /** Loads analysis and files. The gallery leaves them out and passes `report` instead. */
  analysis?: boolean
  report?: PublicGameAnalysis | null
}) {
  const data = () => (props.state.status === 'ready' ? props.state.data : null)
  const read = createMatchAnalysis(data, () => !!props.analysis)
  const report = () => (props.analysis ? read.report() : (props.report ?? null))
  const recording = createMatchRecording(
    () => (props.analysis ? data() : null),
    () => props.sessionId,
  )
  const outcome = (match: PublicMatch) =>
    match.outcome ?? recordedOutcome(match, recording(), report()?.coverage.turns.at(-1) ?? null, leaderTypeForId)
  const stats = useStatsData()
  const scouting = useScouting()
  return (
    <div class="cu-page cu-match-page stats-page" data-wide>
      <Show
        when={data()}
        fallback={
          <Show
            when={props.state.status === 'loading' || props.state.status === 'idle'}
            fallback={
              <div class="cu-list-message" role={props.state.status === 'error' ? 'alert' : 'status'}>
                <p>
                  {t(
                    props.state.status === 'unconfigured'
                      ? 'stats_service_unavailable'
                      : props.state.status === 'missing'
                        ? 'match_load_failed'
                        : 'load_failed',
                  )}
                </p>
                <Show when={props.state.status === 'error' && props.refresh}>
                  <Button variant="secondary" onClick={() => props.refresh?.()}>
                    {t('retry')}
                  </Button>
                </Show>
              </div>
            }
          >
            <Banner busy>
              <div class="cu-match-header">
                <div class="cu-match-title">
                  <Skeleton width="min(200px,100%)" height={39} />
                  <Skeleton width="min(360px,100%)" height={18} />
                </div>
              </div>
            </Banner>
            <ScoreboardSkeleton />
          </Show>
        }
      >
        {match => {
          const header = (parts: MatchHeaderParts) => (
            <MatchHeader match={match()} outcome={outcome(match())} viewerId={props.viewerId} parts={parts} />
          )
          return (
            <>
              {props.resultActions
                ? props.resultActions(match().id, {
                    players: match().participants,
                    refresh: () => props.refresh?.(),
                    header,
                  })
                : header({})}
              <Show when={props.analysis}>
                <MatchPlayers read={read} viewerId={props.viewerId} />
              </Show>
              <Scoreboard match={match()} ownerId={props.viewerId} report={report()} />
              <Show when={props.analysis}>
                <MatchReview match={match()} read={read} viewerId={props.viewerId} />
              </Show>
              <Show when={report()}>
                {value => (
                  <MatchOverview
                    match={match()}
                    report={value()}
                    viewerId={props.viewerId}
                    ownAverage={props.viewerId ? stats.matchExtras?.(match().id)?.ownAverages?.[props.viewerId] : null}
                  />
                )}
              </Show>
              <Show when={props.analysis}>
                <MatchStatistics match={match()} read={read} viewerId={props.viewerId} />
              </Show>
              <Show when={scouting}>
                <ScoutingPlayersPanel players={match().participants} />
              </Show>
              <div class="cu-match-context">
                <MatchDraft match={match()} />
                <MatchSettings match={match()} />
              </div>
              <Show when={props.analysis}>
                <MatchFiles matchId={match().id} />
              </Show>
            </>
          )
        }}
      </Show>
    </div>
  )
}

/** The viewer's leader, or the winner's for spectators. */
function bannerLeader(match: PublicMatch, viewerId?: string | null) {
  const viewer = match.participants.find(player => player.playerId === viewerId)
  return (
    (viewer ?? match.participants.find(player => player.placement === 1) ?? match.participants[0])?.leaderId ?? null
  )
}

function MatchHeader(props: {
  match: PublicMatch
  outcome: PublicMatch['outcome'] | null
  viewerId?: string | null
  parts: MatchHeaderParts
}) {
  const data = useStatsData()
  const extras = (): MatchExtras | null => data.matchExtras?.(props.match.id) ?? null
  const result = () => matchResult(props.match, props.viewerId)
  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  onSettled(() => () => clearTimeout(timer))
  const shareUrl = () => {
    const origin = publicServiceOrigin()
    if (origin === null) return null
    return `${origin || window.location.origin}/match/${encodeURIComponent(props.match.id)}`
  }
  const facts = () =>
    [
      props.match.modeLabel,
      playTypeName(props.match.playType),
      matchMapName(props.match),
      props.match.ruleset === 'red-death' ? 'Red Death' : null,
      extras()?.turns != null ? `${extras()!.turns} ${t('stats_turns')}` : null,
      extras()?.durationMinutes != null ? duration(extras()!.durationMinutes!) : null,
    ].filter(Boolean)
  return (
    <>
      <Banner leaderId={bannerLeader(props.match, props.viewerId)} version={props.match.leaderDataVersion}>
        <div class="cu-match-header" data-result={result().kind}>
          <div class="cu-match-title">
            <div class="cu-match-outcome">
              <h1>{result().label || t('stats_completed_match')}</h1>
              <Show when={props.outcome}>
                {outcome => <span class="cu-match-ending">{outcomeLabel(outcome())}</span>}
              </Show>
              <Show when={result().kind === 'loss' || result().kind === 'place'}>
                <span class="cu-match-winner">{matchResult(props.match).label}</span>
              </Show>
            </div>
            <p class="cu-match-meta">
              <For each={facts()}>{fact => <span>{fact}</span>}</For>
              <time datetime={new Date(matchTime(props.match)).toISOString()}>{exactDate(matchTime(props.match))}</time>
            </p>
          </div>
          <div class="cu-match-actions">
            <Show when={shareUrl()}>
              {url => (
                <Button
                  variant="secondary"
                  onClick={() =>
                    void copyTextToClipboard(url()).then(ok => {
                      if (!ok) return
                      setCopied(true)
                      clearTimeout(timer)
                      timer = setTimeout(() => setCopied(false), 2000)
                    })
                  }
                >
                  <span class={copied() ? 'i-ph:check' : 'i-ph:link'} aria-hidden="true" />
                  {t(copied() ? 'match_link_copied' : 'match_copy_link')}
                </Button>
              )}
            </Show>
            {props.parts.menu}
          </div>
        </div>
      </Banner>
      {props.parts.note}
    </>
  )
}
export function MatchDraft(props: { match: PublicMatch }) {
  // Bans sit under each team in the scoreboard; this panel shows the pick order.
  const picks = () => [...(props.match.draft?.picks ?? [])].sort((a, b) => a.step - b.step)
  return (
    <Show when={picks().length > 0}>
      <Panel title={t('stats_draft')} class="cu-match-draft">
        <ol class="cu-match-draft-picks">
          <For each={picks()}>
            {(pick, index) => {
              const player = () => props.match.participants.find(value => value.playerId === pick.playerId)
              return (
                <li>
                  <span class="cu-muted cu-num">{index() + 1}</span>
                  <LeaderPortrait leaderId={pick.leaderId} version={props.match.leaderDataVersion} size={32} />
                  <div class="cu-match-draft-who">
                    <span class="cu-match-draft-leader">
                      {leaderInfo(pick.leaderId, props.match.leaderDataVersion)?.name ?? pick.leaderId}
                    </span>
                    <Show when={player()}>{value => <PlayerName player={value()} avatar={false} />}</Show>
                  </div>
                </li>
              )
            }}
          </For>
        </ol>
        <Show when={props.match.draft?.bans == null || props.match.draft?.picks == null}>
          <p class="cu-muted">{t('stats_draft_partial')}</p>
        </Show>
      </Panel>
    </Show>
  )
}

const matchScalarSettings = [
  'seaLevel',
  'teamSpawns',
  'wraparound',
  'ridges',
  'turnTimer',
  'speed',
  'startingEra',
  'mapSize',
  'hutFrequencyMultiplier',
  'cityStateCount',
] as const
const matchBooleanSettings = [
  'barbarians',
  'scienceVictory',
  'cultureVictory',
  'dominationVictory',
  'religiousVictory',
  'diplomaticVictory',
  'scoreVictory',
] as const

export function MatchSettings(props: { match: PublicMatch }) {
  const settings = () => props.match.gameSettings?.values
  return (
    <Show
      when={
        props.match.playType ||
        props.match.ruleset ||
        props.match.resolvedMap ||
        [...matchScalarSettings, ...matchBooleanSettings].some(key => settings()?.[key] != null)
      }
    >
      <Panel title={t('stats_agreed_settings')}>
        <dl class="cu-settings">
          <Show when={playTypeName(props.match.playType)}>
            {value => (
              <div>
                <dt>{t('stats_play_type')}</dt>
                <dd>{value()}</dd>
              </div>
            )}
          </Show>
          <Show when={props.match.ruleset === 'red-death' || props.match.ruleset === 'standard'}>
            <div>
              <dt>{t('stats_ruleset')}</dt>
              <dd>{props.match.ruleset === 'red-death' ? 'Red Death' : t('stats_standard')}</dd>
            </div>
          </Show>
          <Show when={matchMapName(props.match)}>
            {value => (
              <div>
                <dt>{t('stats_map')}</dt>
                <dd>{value()}</dd>
              </div>
            )}
          </Show>
          <For each={matchScalarSettings}>
            {key => (
              <Show when={settings()?.[key] != null}>
                <div>
                  <dt>{t(`stats_setting_${key}`)}</dt>
                  <dd>{displaySetting(key, settings()!)}</dd>
                </div>
              </Show>
            )}
          </For>
          <For each={matchBooleanSettings}>
            {key => (
              <Show when={settings()?.[key] != null}>
                <div>
                  <dt>{t(`stats_setting_${key}`)}</dt>
                  <dd>{settings()![key] ? t('stats_enabled') : t('stats_disabled')}</dd>
                </div>
              </Show>
            )}
          </For>
        </dl>
      </Panel>
    </Show>
  )
}
