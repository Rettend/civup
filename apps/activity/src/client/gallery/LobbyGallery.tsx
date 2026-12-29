import type { ActivityTargetOption } from '../stores'
import type { DraftCancelReason } from '@civup/game'
import { useNavigate, useParams } from '@solidjs/router'
import { Match, Switch } from 'solid-js'
import { ActivityErrorPage } from '../activity/activity-context'
import { CancelledMatchScreen } from '../components/StatusScreen'
import { activityTargetOptionKey } from '../lib/activity-targets'
import { ReportedMatchScreen } from '../pages/draft'
import { LobbyOverviewPage } from '../pages/lobby-overview'
import { SQUAD_PLAYERS } from './fixtures-scouting'

const NOW = Date.UTC(2026, 0, 10, 18, 0)

function option(partial: Partial<ActivityTargetOption> & Pick<ActivityTargetOption, 'id' | 'mode' | 'status'>) {
  return {
    kind: 'lobby',
    lobbyId: partial.id,
    matchId: null,
    channelId: 'channel-1',
    participantCount: 4,
    targetSize: 8,
    redDeath: false,
    civBlitz: false,
    isMember: false,
    isHost: false,
    players: SQUAD_PLAYERS.slice(0, partial.participantCount ?? 4).map(player => ({
      playerId: player.playerId,
      displayName: player.displayName,
      avatarUrl: player.avatarUrl,
    })),
    updatedAt: NOW,
    ...partial,
  } satisfies ActivityTargetOption
}

const OPTIONS: ActivityTargetOption[] = [
  option({ id: 'lobby-squad', mode: '4v4', status: 'open', participantCount: 7, isMember: true }),
  option({ id: 'lobby-duel', mode: '1v1', status: 'open', participantCount: 1, targetSize: 2 }),
  option({
    id: 'lobby-ffa',
    kind: 'match',
    matchId: 'match-ffa',
    mode: 'ffa',
    status: 'drafting',
    participantCount: 8,
  }),
]

/** `/lobby-overview`: the Activity's lobby overview, opened from a lobby so it can return to it. */
export function LobbyOverviewGallery() {
  const navigate = useNavigate()
  return (
    <LobbyOverviewPage
      options={OPTIONS}
      selectedKey={activityTargetOptionKey(OPTIONS[0]!)}
      onSelect={() => {}}
      onResume={() => navigate('/embedded-lobby')}
      onPractice={() => {}}
      onCatalog={() => navigate('/saved-games')}
    />
  )
}

/** `/status/<scrapped|timeout|reverted|unknown|reported|error>`, and `?fill=area` for the client workspace. */
export function StatusGallery() {
  const params = useParams<{ kind?: string }>()
  const area = new URLSearchParams(location.search).get('fill') === 'area'
  const reason = (): DraftCancelReason | null =>
    params.kind === 'timeout'
      ? 'timeout'
      : params.kind === 'reverted'
        ? 'revert'
        : params.kind === 'scrapped'
          ? 'scrub'
          : null
  return (
    <Switch fallback={<CancelledMatchScreen matchId={null} reason={reason()} fill={area ? 'area' : 'screen'} />}>
      <Match when={params.kind === 'reported'}>
        <ReportedMatchScreen onSwitchTarget={() => {}} presentation={area ? 'workspace' : 'activity'} />
      </Match>
      <Match when={params.kind === 'error'}>
        <ActivityErrorPage message="Could not reach CivUp. Check your connection." onRetry={() => {}} />
      </Match>
    </Switch>
  )
}
