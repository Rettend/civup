import type { BenchmarkMode } from '../../client/pace/types'
import type { LeaderGuideLeader } from './LeaderGuidePanel'
import { createSignal, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { LeaderPortrait } from '../stats/Identity'
import { Button } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import { IconButton } from '../ui/IconButton'
import { LeaderGuidePanel } from './LeaderGuidePanel'

/** One button that opens the guide over the page, so it takes no room until someone wants it. */
export function LeaderGuideButton(props: {
  leaders: LeaderGuideLeader[]
  mode: BenchmarkMode | null
  /** Only an icon, for a row of icon buttons. */
  compact?: boolean
}) {
  const [open, setOpen] = createSignal(false)
  return (
    <>
      <Show
        when={props.compact}
        fallback={
          <Button variant="secondary" size="sm" class="leader-guide-button" onClick={() => setOpen(true)}>
            <span aria-hidden="true">
              <LeaderPortrait leaderId={props.leaders[0]!.leaderId} size={20} plain />
            </span>
            {t('leader_guide')}
          </Button>
        }
      >
        <IconButton label={t('leader_guide')} size="sm" side="left" onClick={() => setOpen(true)}>
          <span class="i-ph:book-open" aria-hidden="true" />
        </IconButton>
      </Show>
      <Dialog open={open()} title={t('leader_guide')} closeLabel={t('close')} onClose={() => setOpen(false)}>
        <LeaderGuidePanel leaders={props.leaders} mode={props.mode} />
      </Dialog>
    </>
  )
}
