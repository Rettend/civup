import { invoke } from '@tauri-apps/api/core'
import { onSettled } from 'solid-js'
import leaders from 'virtual:civup/pace-leaders'
import { IconButton } from '../../components/ui/IconButton'
import { desktopPlatform } from '../../platform/desktop-platform'
import { t } from '../i18n'
import { readableLeaderType } from '../leader-type-map'
import { livePace, usePaceBenchmarks, useSharedPaceMatch, watchLivePace } from './live-pace'
import { PaceCard } from './PaceCard'

/** The always-on-top window that shows the pace card over Civ. */
export default function PaceOverlayPage() {
  watchLivePace()
  let overlay!: HTMLElement
  onSettled(() => {
    let previous = ''
    const report = () => {
      const rect = overlay.querySelector('.pace-groups')?.getBoundingClientRect()
      const bounds = rect ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } : null
      const serialized = JSON.stringify(bounds)
      if (previous === serialized) return
      previous = serialized
      void invoke('pace_overlay_bounds', { bounds }).catch(error =>
        console.error('Pace switch bounds unavailable', error),
      )
    }
    const resize = new ResizeObserver(report)
    resize.observe(overlay)
    const changes = new MutationObserver(report)
    changes.observe(overlay, { childList: true, subtree: true })
    report()
    return () => {
      resize.disconnect()
      changes.disconnect()
    }
  })
  const match = useSharedPaceMatch()
  const comparison = usePaceBenchmarks(
    () => match()?.mode ?? null,
    () => match()?.rankBand ?? null,
  )
  return (
    <main ref={overlay} class="pace-overlay" data-tauri-drag-region>
      <PaceCard
        compact
        group={comparison().group}
        pace={livePace()}
        benchmarks={comparison().rows}
        mode={comparison().mode}
        rankBand={comparison().rankBand}
        leader={type => leaders[type] ?? { name: readableLeaderType(type) }}
        actions={
          <IconButton label={t('pace_close')} size="sm" onClick={() => void desktopPlatform.close()}>
            <span class="i-ph:x" aria-hidden="true" />
          </IconButton>
        }
      />
    </main>
  )
}
