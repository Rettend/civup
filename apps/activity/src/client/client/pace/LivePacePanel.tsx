import type { OwnRankSources } from './rank-band'
import type { RankBand } from './types'
import type { JSX } from '@solidjs/web'
import { IconButton } from '../../components/ui/IconButton'
import { t } from '../i18n'
import { paceLeader } from '../leader-types'
import { benchmarkMode } from './benchmarks'
import { livePace, openPaceOverlay, useSharePaceMatch, usePaceBenchmarks, watchLivePace } from './live-pace'
import { PaceCard } from './PaceCard'
import { useOwnRankBand } from './rank-band'

/** The player's own pace during the game, with an optional leader guide. */
export function LivePacePanel(props: {
  sessionId: string
  mode: string | null
  playerId: string | null
  lobbyEntry?: OwnRankSources['lobbyEntry']
  /** A button in the card's header that opens the leader guide, given the player's own rank band. */
  leaderGuide?: (rankBand: RankBand | null) => JSX.Element
}) {
  watchLivePace()
  const band = useOwnRankBand(
    () => props.playerId,
    () => props.lobbyEntry,
  )
  const mode = () => benchmarkMode(props.mode)
  const comparison = usePaceBenchmarks(mode, band)
  useSharePaceMatch(mode, band, () => props.sessionId)
  return (
    <section class="match-pace" aria-label={t('pace_heading')}>
      <PaceCard
        pace={livePace()}
        group={comparison().group}
        benchmarks={comparison().rows}
        mode={comparison().mode}
        rankBand={comparison().rankBand}
        leader={paceLeader}
        actions={
          <>
            {props.leaderGuide?.(band())}
            <IconButton label={t('pace_open_overlay')} size="sm" side="left" onClick={openPaceOverlay}>
              <span class="i-ph:picture-in-picture" aria-hidden="true" />
            </IconButton>
          </>
        }
      />
    </section>
  )
}
