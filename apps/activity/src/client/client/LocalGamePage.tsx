import type { AnalysisView } from './analysis-view'
import type { MatchRecording } from './game-outcome'
import type { MatchVote } from './match-votes'
import type { PublicMatch } from './public-data'
import { useSearchParams } from '@solidjs/router'
import { invoke } from '@tauri-apps/api/core'
import { createEffect, createSignal, For, Show } from 'solid-js'
import { parseLocalPostgameReport } from '@civup/analyzer/postgame'
import { Skeleton } from '../components/stats/Figures'
import { isDesktop } from '../platform/desktop-platform'
import { account } from './account'
import { localAnalysisView } from './analysis-view'
import { confirmedWinners, localRating, outcomeWinners, withEnding, withMatchResult } from './game-outcome'
import { t } from './i18n'
import { openMatchVote } from './match-votes'
import { AnalysisExplorer } from './MatchAnalysis'
import { PACE_CHARTS } from './pace-review'
import { readPublic } from './public-data'
import './statistics.css'

type LocalView = AnalysisView & { rating?: ReturnType<typeof localRating> }

const MATCH_WAIT = 5000

export async function localView(
  data: string,
  signal: AbortSignal,
  onMatch?: (match: PublicMatch) => void,
  /** Told early whether a winner is likely to be known, before the match is read. */
  onResult?: (likely: boolean) => void,
): Promise<LocalView> {
  const game = JSON.parse(data)
  const report = parseLocalPostgameReport(game.report)
  const view = localAnalysisView(report, slot => `${t('stats_external_player')} ${slot + 1}`)
  const ended = withEnding(view, report, Array.isArray(game.endings) ? game.endings : [], game.newestSaveAt)
  const ids: string[] = Array.isArray(game.matchIds) ? game.matchIds : []
  onResult?.(ids.length > 0 || outcomeWinners(ended).length > 0)
  const rated = (page: AnalysisView) => ({
    ...page,
    rating: localRating(
      report,
      outcomeWinners(page).map(row => row.slot),
    ),
  })
  if (!ids.length) return rated(ended)
  // Without the match, such as offline, the game still opens with what was recorded here.
  const wait = AbortSignal.any([signal, AbortSignal.timeout(MATCH_WAIT)])
  try {
    const { draftLeaderType } = await import('@civup/civ6-mod/leader-types')
    for (const id of ids) {
      const read = await readPublic<PublicMatch>(`/matches/${encodeURIComponent(id)}`, wait)
      if (read.status !== 'ready' || !confirmedWinners(read.data).length) continue
      const recording = await invoke<MatchRecording | null>('companion_match_recording', {
        sessions: [id, read.data.id],
      })
      const result = withMatchResult(ended, report, read.data, recording, draftLeaderType)
      if (!result) continue
      onMatch?.(read.data)
      return rated(result)
    }
  } catch (error) {
    console.error('The match of a recorded game could not be read', error)
  }
  return rated(ended)
}

/** The header, charts and timings at their final sizes. Unseen until the size of the header is known. */
export function GameSkeleton(props: { result?: boolean }) {
  return (
    <div role="status" aria-label={t('loading')} style={{ opacity: props.result == null ? 0 : 1 }}>
      <div class="pg-game" data-compact={!props.result || undefined}>
        <div class="pg-game-row">
          <Show when={props.result}>
            <Skeleton width="32px" height={32} />
          </Show>
          <Skeleton width="180px" height={18} />
        </div>
      </div>
      <div class="pg-players">
        <For each={[0, 1, 2, 3]}>{() => <Skeleton width="120px" height={42} />}</For>
      </div>
      <div class="pace-review" data-game-review>
        <div class="pg-strip">
          <div class="pg-bar">
            <Skeleton width="140px" height={16} />
          </div>
        </div>
        <div class="pg-charts">
          <For each={PACE_CHARTS}>
            {() => (
              <div class="pg-card pg-chart">
                <Skeleton width="60%" height={34.5} />
                <Skeleton height={64} />
              </div>
            )}
          </For>
        </div>
        <div class="pg-card">
          <Skeleton width="120px" height={28} />
          <Skeleton height={270} />
        </div>
      </div>
    </div>
  )
}

export default function LocalGamePage(props: { id: string }) {
  const [view, setView] = createSignal<LocalView | null>()
  const [result, setResult] = createSignal<boolean>()
  const [vote, setVote] = createSignal<MatchVote | null>(null)
  const [search, update] = useSearchParams()
  createEffect(
    () => props.id,
    id => {
      const controller = new AbortController()
      setView(undefined)
      setResult(undefined)
      if (!isDesktop() || !/^[a-f0-9]{64}$/.test(id)) {
        setView(null)
        return
      }
      void invoke<string>('companion_analysis', { id })
        .then(async data => {
          let match: PublicMatch | undefined
          const value = await localView(
            data,
            controller.signal,
            found => (match = found),
            likely => !controller.signal.aborted && setResult(likely),
          )
          if (controller.signal.aborted) return
          setVote(match ? openMatchVote(match, account()?.playerId, () => !!value.rating) : null)
          setView(value)
        })
        .catch(() => {
          if (!controller.signal.aborted) setView(null)
        })
      return () => controller.abort()
    },
  )
  return (
    <div class="client-page stats-page">
      <h1>{t('stats_postgame')}</h1>
      <section class="stats-analysis">
        <Show
          when={view()}
          fallback={
            <Show when={view() === undefined} fallback={<p role="status">{t('recording_missing')}</p>}>
              <GameSkeleton result={result()} />
            </Show>
          }
        >
          {value => (
            <AnalysisExplorer
              view={value()}
              vote={vote()}
              rating={value().rating}
              teamMode={value().subjects.some(p => p.team != null)}
              search={search}
              update={update}
            />
          )}
        </Show>
      </section>
    </div>
  )
}
