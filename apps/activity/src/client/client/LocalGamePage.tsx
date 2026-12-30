import type { AnalysisView } from './analysis-view'
import type { MatchRecording } from './game-outcome'
import type { PublicMatch } from './public-data'
import { useSearchParams } from '@solidjs/router'
import { invoke } from '@tauri-apps/api/core'
import { createEffect, createSignal, For, Show } from 'solid-js'
import { parsePostgameReport } from '@civup/analyzer/postgame'
import { Skeleton } from '../components/stats/Figures'
import { isDesktop } from '../platform/desktop-platform'
import { localAnalysisView } from './analysis-view'
import { confirmedWinners, withEnding, withMatchResult } from './game-outcome'
import { t } from './i18n'
import { AnalysisExplorer } from './MatchAnalysis'
import { PACE_CHARTS } from './pace-review'
import { readPublic } from './public-data'
import './statistics.css'

const MATCH_WAIT = 5000

export async function localView(data: string, signal: AbortSignal): Promise<AnalysisView> {
  const game = JSON.parse(data)
  const report = parsePostgameReport(game.report)
  const view = localAnalysisView(report, slot => `${t('stats_external_player')} ${slot + 1}`)
  const ended = withEnding(view, report, Array.isArray(game.endings) ? game.endings : [], game.newestSaveAt)
  const ids: string[] = Array.isArray(game.matchIds) ? game.matchIds : []
  if (!ids.length) return ended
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
      if (result) return result
    }
  } catch (error) {
    console.error('The match of a recorded game could not be read', error)
  }
  return ended
}

/** The header, charts and timings at their final sizes. */
export function GameSkeleton() {
  return (
    <div role="status" aria-label={t('loading')}>
      <div class="pg-game">
        <Skeleton width="32px" height={32} />
        <Skeleton width="180px" height={18} />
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
  const [view, setView] = createSignal<AnalysisView | null>()
  const [search, update] = useSearchParams()
  createEffect(
    () => props.id,
    id => {
      const controller = new AbortController()
      setView(undefined)
      if (!isDesktop() || !/^[a-f0-9]{64}$/.test(id)) {
        setView(null)
        return
      }
      void invoke<string>('companion_analysis', { id })
        .then(data => localView(data, controller.signal))
        .then(value => {
          if (!controller.signal.aborted) setView(value)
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
              <GameSkeleton />
            </Show>
          }
        >
          {value => (
            <AnalysisExplorer
              view={value()}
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
