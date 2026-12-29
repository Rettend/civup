import type { GameMode, GameSettingsAgreement, Leader } from '@civup/game'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { getLeader } from '@civup/game'
import { BanSquare } from '../components/draft/BanSquare'
import { LeaderDetailPanel } from '../components/draft/LeaderDetailPanel'
import { PlayerSlot } from '../components/draft/PlayerSlot'
import { SteamLobbyButton } from '../components/draft/SteamLobbyButton'
import { CompletedDraftComposition } from '../components/draft/TeamComposition'
import { LeaderGuidePanel, matchGuideLeaders } from '../components/leader-guide'
import { Button } from '../components/ui/Button'
import { IconButton } from '../components/ui/IconButton'
import { Tabs } from '../components/ui/Tabs'
import { resolveAssetUrl } from '../lib/asset-url'
import { getLeaderFullPortraitUrl } from '../lib/leader-full-portrait'
import {
  canSwapLeadersWith,
  connectionStatus,
  currentMode,
  detailLeaderId,
  draftStore,
  isHiddenDraftComplete,
  resultSelectionsLocked,
  sendLeaderSwap,
  setDetailLeaderId,
  userId,
} from '../stores'
import { t } from './i18n'
import { A } from './Link'
import { benchmarkMode } from './pace/benchmarks'
import { useOwnRankBand } from './pace/rank-band'

export function CompletedDraft(props: {
  sessionId: string
  format?: string
  mode?: GameMode
  steamLobbyLink: string | null
  gameSettings?: GameSettingsAgreement
  onDownloadMod?: () => void
  modDownloadPending?: boolean
  onViewDraft?: () => void
}) {
  const [detailOpen, setDetailOpen] = createSignal(false)
  const [view, setView] = createSignal<'guide' | 'abilities'>('guide')
  const ownBand = useOwnRankBand(userId)
  const guideLeaders = createMemo(() => matchGuideLeaders(ownBand()))
  const closeDetail = () => {
    setDetailOpen(false)
    setDetailLeaderId(null)
  }
  const state = () => draftStore.state
  const groups = () => {
    const seats = state()?.seats ?? []
    const teams = [...new Set(seats.flatMap(seat => (seat.team == null ? [] : [seat.team])))].sort((a, b) => a - b)
    return teams.length
      ? teams.map(team => ({ team, seats: seats.flatMap((seat, index) => (seat.team === team ? [index] : [])) }))
      : [{ team: null, seats: seats.map((_, index) => index) }]
  }
  const myTeam = () => state()?.seats.find(seat => seat.playerId === userId())?.team
  const leaderForSeat = (index: number): Leader | null => {
    if (isHiddenDraftComplete()) return null
    const id = state()?.picks.find(pick => pick.seatIndex === index)?.civId
    if (!id) return null
    try {
      return getLeader(id, draftStore.leaderDataVersion)
    } catch {
      return null
    }
  }
  const swapTargets = () =>
    resultSelectionsLocked()
      ? []
      : (state()?.seats ?? []).flatMap((seat, index) => (canSwapLeadersWith(index) ? [{ seat, index }] : []))
  return (
    <section
      class="completed-draft"
      aria-labelledby="completed-draft-title"
      onKeyDown={event => {
        if (event.key === 'Escape' && detailOpen()) {
          event.stopPropagation()
          closeDetail()
        }
      }}
    >
      <header class="completed-draft-heading">
        <div>
          <h1 id="completed-draft-title">{t('match_bar_draft_complete')}</h1>
          <p class="client-muted">
            {props.format}
            <Show when={props.gameSettings}>
              {' '}
              <span class="ml-1">{t(props.gameSettings?.playType === 'ranked' ? 'ranked' : 'normal')}</span>
            </Show>
          </p>
        </div>
        <A href={`/match/${encodeURIComponent(props.sessionId)}/game`}>{t('game')}</A>
      </header>
      <div class="completed-draft-teams">
        <For each={groups()}>
          {group => (
            <section class="completed-draft-team" data-team={group.team}>
              <Show when={group.team !== null}>
                <header>
                  <h2>
                    {t('stats_team')} {group.team! + 1}
                  </h2>
                  <Show when={myTeam() !== null && myTeam() !== undefined}>
                    <span>
                      {t(group.team === myTeam() ? 'match_workspace_your_team' : 'match_workspace_opponents')}
                    </span>
                  </Show>
                </header>
              </Show>
              <div class="completed-draft-roster" data-ffa={group.team === null || undefined}>
                <For each={group.seats}>
                  {index => (
                    <Show when={state()?.seats[index]}>
                      {seat => (
                        <Show
                          when={!state()?.civBlitz}
                          fallback={
                            <div class="completed-draft-kit">
                              <PlayerSlot seatIndex={index} summary />
                            </div>
                          }
                        >
                          <article class="completed-draft-player">
                            <Show when={leaderForSeat(index)}>
                              {leader => (
                                <button
                                  class="completed-draft-art"
                                  onClick={() => {
                                    setDetailLeaderId(leader().id)
                                    setDetailOpen(true)
                                  }}
                                  aria-label={leader().name}
                                >
                                  <img src={getLeaderFullPortraitUrl(leader())} alt="" />
                                  <strong>{leader().name}</strong>
                                </button>
                              )}
                            </Show>
                            <div class="completed-draft-identity">
                              <Show
                                when={seat().avatarUrl}
                                fallback={
                                  <span class="completed-draft-avatar" aria-hidden="true">
                                    {seat().displayName.slice(0, 1)}
                                  </span>
                                }
                              >
                                {url => (
                                  <img class="completed-draft-avatar" src={resolveAssetUrl(url()) ?? url()} alt="" />
                                )}
                              </Show>
                              <A href={`/p/${encodeURIComponent(seat().playerId)}`}>{seat().displayName}</A>
                              <Show when={seat().playerId === userId()}>
                                <span class="client-muted">{t('match_workspace_you')}</span>
                              </Show>
                            </div>
                          </article>
                        </Show>
                      )}
                    </Show>
                  )}
                </For>
              </div>
            </section>
          )}
        </For>
      </div>
      <Show when={props.mode}>{mode => <CompletedDraftComposition mode={mode()} />}</Show>
      <Show when={(state()?.bans.length ?? 0) > 0}>
        <section class="completed-draft-bans" aria-label={t('bans')}>
          <h2>{t('bans')}</h2>
          <div>
            <For each={state()?.bans}>{ban => <BanSquare civId={ban.civId} />}</For>
          </div>
        </section>
      </Show>
      <Show when={swapTargets().length && connectionStatus() === 'connected'}>
        <section class="completed-draft-swaps">
          <h2>{t('leader_swaps')}</h2>
          <p class="client-muted">{t('match_workspace_swap_hint')}</p>
          <div class="client-actions">
            <For each={swapTargets()}>
              {target => (
                <Button
                  variant="secondary"
                  onClick={() => {
                    if (
                      !resultSelectionsLocked() &&
                      connectionStatus() === 'connected' &&
                      canSwapLeadersWith(target.index)
                    )
                      sendLeaderSwap(target.index)
                  }}
                >
                  {t('match_workspace_swap')} <span class="ml-1">{target.seat.displayName}</span>
                </Button>
              )}
            </For>
          </div>
        </section>
      </Show>
      <div class="completed-draft-next">
        <Show when={draftStore.hostId === userId()} fallback={<p>{t('match_bar_waiting_host')}</p>}>
          <A href={`/match/${encodeURIComponent(props.sessionId)}/game`}>{t('match_bar_checklist')}</A>
        </Show>
        <Show when={props.steamLobbyLink}>
          <SteamLobbyButton class="h-9 w-9" steamLobbyLink={props.steamLobbyLink} />
        </Show>
        <Show when={props.onDownloadMod}>
          <Button variant="secondary" disabled={props.modDownloadPending} onClick={() => props.onDownloadMod?.()}>
            {t('civblitz_download_mod')}
          </Button>
        </Show>
        <A href="/history">{t('history')}</A>
        <Show when={!isHiddenDraftComplete() && props.onViewDraft}>
          <Button variant="quiet" onClick={() => props.onViewDraft?.()}>
            {t('match_workspace_view_draft')}
          </Button>
        </Show>
      </div>
      <Show when={detailOpen() && detailLeaderId()}>
        <div class="completed-draft-detail">
          <Show when={guideLeaders().length} fallback={<LeaderDetailPanel onClose={closeDetail} />}>
            <header>
              <Tabs
                ariaLabel={t('leader')}
                value={view}
                options={[
                  { value: 'guide', label: t('leader_guide') },
                  { value: 'abilities', label: t('abilities') },
                ]}
                onChange={setView}
              />
              <IconButton label={t('close')} size="sm" side="left" onClick={closeDetail}>
                <span class="i-ph:x-bold" aria-hidden="true" />
              </IconButton>
            </header>
            <div>
              <Show when={view() === 'guide'} fallback={<LeaderDetailPanel closeHidden onClose={closeDetail} />}>
                <LeaderGuidePanel
                  leaders={guideLeaders()}
                  mode={benchmarkMode(currentMode())}
                  selected={detailLeaderId()}
                  onSelect={setDetailLeaderId}
                />
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </section>
  )
}
