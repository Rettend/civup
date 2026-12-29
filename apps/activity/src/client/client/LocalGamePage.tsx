import type { AnalysisView } from './analysis-view'
import { useSearchParams } from '@solidjs/router'
import { invoke } from '@tauri-apps/api/core'
import { createEffect, createSignal, Show } from 'solid-js'
import { parsePostgameReport } from '@civup/analyzer/postgame'
import { isDesktop } from '../platform/desktop-platform'
import { localAnalysisView } from './analysis-view'
import { t } from './i18n'
import { AnalysisExplorer } from './MatchAnalysis'
import './statistics.css'

export function localView(data: string): AnalysisView {
  const report = parsePostgameReport(JSON.parse(data).report)
  return localAnalysisView(report, slot => {
    const identity = report.players.find(player => player.slot === slot)?.identities[0]
    return identity?.playerName || identity?.leader || `${t('stats_external_player')} ${slot + 1}`
  })
}
export default function LocalGamePage(props: { id: string }) {
  const [view, setView] = createSignal<AnalysisView | null>()
  const [search, update] = useSearchParams()
  createEffect(
    () => props.id,
    id => {
      let current = true
      setView(undefined)
      if (!isDesktop() || !/^[a-f0-9]{64}$/.test(id)) {
        setView(null)
        return
      }
      void invoke<string>('companion_analysis', { id })
        .then(localView)
        .then(value => {
          if (current) setView(value)
        })
        .catch(() => {
          if (current) setView(null)
        })
      return () => {
        current = false
      }
    },
  )
  return (
    <div class="client-page stats-page">
      <h1>{t('stats_postgame')}</h1>
      <section class="stats-analysis">
        <Show when={view()} fallback={<p role="status">{t(view() === undefined ? 'loading' : 'recording_missing')}</p>}>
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
