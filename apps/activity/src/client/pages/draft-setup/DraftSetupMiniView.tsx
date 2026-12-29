import type { useDraftSetupState } from './useDraftSetupState'
import { t } from '~/client/client/i18n'
import { MiniFrame, MiniSeatGrid } from '~/client/components/draft/MiniLayout'

type DraftSetupMiniState = ReturnType<typeof useDraftSetupState>['mini']

export function DraftSetupMiniView(props: { mini: DraftSetupMiniState }) {
  const mini = () => props.mini
  return (
    <MiniFrame
      modeLabel={mini().formatLabel()}
      title={t('draft_setup_title')}
      titleAccent={mini().titleAccent()}
      rightLabel={mini().rightLabel()}
    >
      <MiniSeatGrid columns={mini().columns()} />
    </MiniFrame>
  )
}
