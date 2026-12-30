import type { GameMode, GameSettingsAgreement } from '@civup/game'
import { useNavigate, useParams } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch } from 'solid-js'
import { SteamLobbyButton } from '../components/draft/SteamLobbyButton'
import { MatchLeaderGuide } from '../components/leader-guide'
import { SkeletonRows } from '../components/stats/Figures'
import { ScoutingPlayersPanel } from '../components/stats/Scouting'
import { CancelledMatchScreen } from '../components/StatusScreen'
import { Button, buttonClass } from '../components/ui/Button'
import { DraftPage } from '../pages/draft'
import { DraftSetupPage } from '../pages/draft-setup'
import {
  companionState,
  gameSlotObservation,
  prepareRecordingAssociation,
  gameSettingsObservation,
  gameCommandIntent,
} from '../platform/companion'
import { isDesktop } from '../platform/desktop-platform'
import {
  connectionStatus,
  draftStore,
  isHiddenDraftComplete,
  setGridOpen,
  updateDraftSteamLobbyLink,
  updateLobbyConfig,
} from '../stores'
import { account } from './account'
import { CivChecklist } from './CivChecklist'
import { CivLobby, useCivLobby } from './CivLobby'
import { GameSettingsPanel } from './GameSettingsPanel'
import { t } from './i18n'
import { A } from './Link'
import { matchWorkspaceTab } from './match-bar'
import { MatchChat } from './MatchChat'
import { useMatches } from './MatchProvider'
import { MatchGameNotes, matchInCiv, RecordingMark } from './MatchRecording'
import { MatchSignIn } from './MatchSignIn'
import { MatchWorkspaceFooter } from './MatchWorkspaceFooter'
import { watchLivePace } from './pace/live-pace'
import { LivePacePanel } from './pace/LivePacePanel'
import { scoutingLadder } from './scouting'
import { draftScoutingRoster, ScoutingProvider } from './ScoutingProvider'
import { SelectedMatchActions } from './SelectedMatchActions'
import { useVoice } from './VoiceProvider'
import { VoiceVenueControl } from './VoiceVenue'
import './match-workspace.css'

export default function LiveMatchPage() {
  const matches = useMatches()
  const voice = useVoice()
  const params = useParams<{ sessionId: string; tab?: string }>()
  const navigate = useNavigate()
  let navigation = 0
  onSettled(() => () => {
    navigation++
  })
  createEffect(
    () => ({ id: params.sessionId, user: account()?.playerId, owner: account()?.accountId }),
    ({ id, user, owner }) => {
      const epoch = ++navigation
      if (id && user) {
        void matches.open(id, {
          isCurrent: () =>
            epoch === navigation &&
            id === params.sessionId &&
            user === account()?.playerId &&
            owner === account()?.accountId,
        })
      }
    },
  )
  const match = () => {
    const selected = matches.selected()
    return selected &&
      (selected.session.sessionId === params.sessionId || selected.session.matchId === params.sessionId)
      ? selected
      : null
  }
  const lobbySettings = () =>
    (match()?.lobby?.draftConfig as { gameSettings?: GameSettingsAgreement } | undefined)?.gameSettings ??
    match()?.session.gameSettings
  const tab = () => matchWorkspaceTab(match()?.session.phase ?? 'open', params.tab)
  const hasDraft = () => !!match()?.session.matchId && draftStore.state?.matchId === match()?.session.matchId
  const canReport = () =>
    !match()?.terminalPending &&
    ['active', 'swap'].includes(match()?.session.phase ?? '') &&
    hasDraft() &&
    draftStore.state?.status === 'complete'
  // Players in the desktop app get a page that follows the game: its lobby first, then their pace.
  const played = () => {
    const session = match()?.session
    return isDesktop() && session && matches.isMember(session.sessionId) ? session : null
  }
  const civLobby = useCivLobby(() => (played()?.phase === 'active' ? played()!.sessionId : null))
  const playing = createMemo(() => !!played() && matchInCiv(played()!.sessionId, played()!.updatedAt))
  const lobbyShown = () => !!civLobby.lobby()
  const [recordingOpen, setRecordingOpen] = createSignal(false)
  onSettled(() => watchLivePace())
  const host = () => match()?.session.hostId === account()?.playerId
  const reportLink = () => (
    <Show when={matches.isMember(match()!.session.sessionId)}>
      <A class={buttonClass('primary')} href={`/match/${encodeURIComponent(params.sessionId)}/result`}>
        <span class="i-ph-flag-checkered-bold" aria-hidden="true" />
        {t('match_workspace_report_result')}
      </A>
    </Show>
  )
  const gameLink = () => (
    <Show when={hasDraft()}>
      <GameLink sessionId={match()!.session.sessionId} mode={match()!.session.mode} host={host()} />
    </Show>
  )
  const showDraft = () => tab() === 'draft' || (tab() === 'result' && canReport())
  // The lobby's seats, then the draft's, then the match roster: the same players read once across the match.
  const scoutingRoster = createMemo(() => {
    const value = match()
    if (!value || value.session.scoutingEnabled === false) return { ids: [], ladder: null }
    const lobby = value.lobby
    if (lobby) {
      return {
        ids: lobby.entries.flatMap(entry => (entry ? [entry.playerId] : [])),
        ladder: scoutingLadder(lobby.mode, {
          redDeath: lobby.draftConfig.redDeath,
          civBlitz: lobby.draftConfig.civBlitz,
        }),
      }
    }
    if (hasDraft()) return draftScoutingRoster(value.session.mode)
    return {
      ids: value.roster.map(member => member.playerId),
      ladder: scoutingLadder(value.session.mode),
    }
  })
  const scoutingPlayers = () =>
    hasDraft()
      ? (draftStore.state?.seats ?? []).map(seat => ({
          playerId: seat.playerId,
          displayName: seat.displayName,
          avatarUrl: seat.avatarUrl ?? null,
          team: seat.team ?? null,
        }))
      : (match()?.roster ?? []).map(member => ({
          playerId: member.playerId,
          displayName: member.displayName ?? member.playerId,
          avatarUrl: member.avatarUrl,
          team: null,
        }))
  const chat = () => (
    <Show when={match()}>
      {value => (
        <MatchChat
          sessionId={value().session.sessionId}
          playerId={account()!.playerId}
          hostId={value().session.hostId}
          participantIds={value().roster.map(member => member.playerId)}
          isModerator={account()?.isModerator}
          readOnly={value().session.phase === 'cancelled'}
        />
      )}
    </Show>
  )
  const settings = () => (
    <Show when={match()?.lobby}>
      {lobby => (
        <>
          <GameSettingsPanel
            agreement={lobbySettings()}
            observation={
              isDesktop()
                ? (gameSettingsObservation(
                    match()?.session.sessionId ?? '',
                    gameCommandIntent(match()?.session.sessionId ?? '')?.intent ?? '',
                  ) ?? undefined)
                : undefined
            }
            mode={lobby().mode as GameMode}
            targetSize={lobby().targetSize}
            redDeath={lobby().draftConfig.redDeath}
            permanentAlly={lobby().draftConfig.permanentAlly}
            playerIds={lobby().entries.flatMap(entry => (entry ? [entry.playerId] : []))}
            host={lobby().hostId === account()?.playerId}
            userId={account()?.playerId ?? null}
            lobbyId={lobby().id}
            rankedAvailable={lobby().rankedAvailable !== false}
            onSaved={() => void matches.refresh()}
          />
          <Show when={voice && voice.venue.view()?.sessionId === match()?.session.sessionId}>
            <section class="match-lobby-voice" aria-label={t('voice_destination')}>
              <h2>{t('voice_destination')}</h2>
              <VoiceVenueControl headed state={voice!.venue} />
            </section>
          </Show>
        </>
      )}
    </Show>
  )
  const draft = () => (
    <DraftPage
      presentation="workspace"
      resultMode={tab() === 'result' && canReport()}
      matchId={match()?.session.matchId ?? ''}
      autoStart={matches.autoStart()}
      steamLobbyLink={hasDraft() ? draftStore.steamLobbyLink : null}
      gameSettings={match()?.session.gameSettings}
      lobbyId={match()?.session.sessionId ?? null}
      lobbyMode={match()?.session.mode ?? null}
      reported={match()?.session.phase === 'reported'}
      onReported={() => void matches.refresh()}
      onSwitchTarget={() => navigate('/overview')}
    />
  )
  return (
    <div class="client-live-match match-workspace">
      <ScoutingProvider ids={scoutingRoster().ids} ladder={scoutingRoster().ladder}>
        <Show when={account() && !matches.signInRequired()} fallback={<MatchSignIn />}>
          <Show
            when={!matches.busy() && match()}
            fallback={
              <div class="client-page">
                <Show
                  when={matches.voiceSelection() || matches.failed()}
                  fallback={<SkeletonRows count={8} height={52} />}
                >
                  <p>{t(matches.voiceSelection() ? 'voice_switch_choice' : 'match_load_failed')}</p>
                </Show>
                <Show when={!matches.voiceSelection() && matches.failed()}>
                  <Button variant="secondary" onClick={() => void matches.open(params.sessionId)}>
                    <span class="i-ph-arrow-clockwise" aria-hidden="true" />
                    {t('retry')}
                  </Button>
                </Show>
              </div>
            }
          >
            <Show when={matches.failed()}>
              <div class="client-page" role="alert">
                {t(matches.failureMessage())}
              </div>
            </Show>
            <Show
              when={
                match()?.session.phase !== 'open' &&
                match()?.session.phase !== 'reported' &&
                match()?.session.phase !== 'cancelled' &&
                (connectionStatus() === 'error' || connectionStatus() === 'disconnected')
              }
            >
              <div class="client-page">
                <Button variant="secondary" onClick={() => void matches.reconnect()}>
                  <span class="i-ph-arrow-clockwise" aria-hidden="true" />
                  {t('retry')}
                </Button>
              </div>
            </Show>
            <Show
              when={match()?.session.phase !== 'cancelled'}
              fallback={
                <>
                  <CancelledMatchScreen matchId={match()?.session.matchId} fill="area">
                    {chat()}
                  </CancelledMatchScreen>
                  <MatchWorkspaceFooter />
                </>
              }
            >
              <Show
                when={match()?.lobby}
                fallback={
                  <>
                    <nav class="match-workspace-tabs" aria-label={t('open_match')}>
                      <For each={['draft', 'game', 'players', 'result'] as const}>
                        {name => (
                          <A
                            href={`/match/${encodeURIComponent(params.sessionId)}/${name}`}
                            aria-current={tab() === name ? 'page' : undefined}
                          >
                            {t(name)}
                          </A>
                        )}
                      </For>
                    </nav>
                    <div class="match-workspace-content" data-tab={tab()}>
                      <Show when={`${match()?.session.sessionId}:${account()?.accountId}`} keyed>
                        {_owner => (
                          <div class="match-draft-owner" hidden={!showDraft()}>
                            <Show when={tab() === 'result' && canReport()}>
                              <div class="match-report-heading">
                                <h1>
                                  {t(
                                    matches.isMember(match()!.session.sessionId)
                                      ? 'match_workspace_report_result'
                                      : 'result',
                                  )}
                                </h1>
                                <Show when={matches.isMember(match()!.session.sessionId)}>
                                  <p>{t('match_workspace_report_hint')}</p>
                                </Show>
                                <Show when={matches.isMember(match()!.session.sessionId) && isHiddenDraftComplete()}>
                                  <Button variant="secondary" size="sm" onClick={() => setGridOpen(true)}>
                                    <span class="i-ph-crown-simple" aria-hidden="true" />
                                    {t('match_workspace_choose_leaders')}
                                  </Button>
                                </Show>
                              </div>
                            </Show>
                            {draft()}
                          </div>
                        )}
                      </Show>
                      <Switch>
                        <Match when={tab() === 'game'}>
                          <Show
                            when={
                              !match()?.terminalPending && ['active', 'swap'].includes(match()?.session.phase ?? '')
                            }
                            fallback={
                              <div class="match-game-page">
                                <section>
                                  <h1>{t('draft')}</h1>
                                  <A
                                    class={buttonClass('secondary')}
                                    href={`/match/${encodeURIComponent(params.sessionId)}/draft`}
                                  >
                                    <span class="i-ph-list-checks" aria-hidden="true" />
                                    {t('match_workspace_view_draft')}
                                  </A>
                                </section>
                                {chat()}
                              </div>
                            }
                          >
                            <div class="match-game-page">
                              <Show
                                when={!playing()}
                                fallback={
                                  <>
                                    <section class="match-game-checklist match-game-playing">
                                      <h1>{t('game')}</h1>
                                      <RecordingMark sessionId={match()!.session.sessionId} />
                                      <span class="match-game-spacer" />
                                      {gameLink()}
                                      {reportLink()}
                                    </section>
                                    <LivePacePanel
                                      sessionId={match()!.session.sessionId}
                                      mode={match()!.session.mode}
                                      playerId={account()?.playerId ?? null}
                                      lobbyEntry={match()!.lobby?.entries.find(
                                        entry => entry?.playerId === account()?.playerId,
                                      )}
                                      leaderGuide={band => (
                                        <Show when={hasDraft()}>
                                          <MatchLeaderGuide rankBand={band} compact />
                                        </Show>
                                      )}
                                    />
                                  </>
                                }
                              >
                                <section class="match-game-checklist">
                                  <div class="match-game-heading">
                                    <h1>{t(host() ? 'game_setup' : 'game')}</h1>
                                    <Show when={hasDraft()}>
                                      <MatchLeaderGuide />
                                    </Show>
                                  </div>
                                  <Show when={!lobbyShown()}>
                                    <p>
                                      {t(
                                        host()
                                          ? 'match_workspace_host_steps'
                                          : hasDraft() && draftStore.steamLobbyLink
                                            ? 'match_bar_game_lobby'
                                            : 'match_workspace_waiting_link',
                                      )}
                                    </p>
                                  </Show>
                                  {gameLink()}
                                  <Show
                                    when={played()?.phase === 'active' && companionState()?.preferences.bridgeEnabled}
                                  >
                                    <CivLobby sessionId={match()!.session.sessionId} state={civLobby} />
                                  </Show>
                                  <Show when={!lobbyShown()}>
                                    <CivChecklist
                                      session={match()!.session}
                                      playerId={account()?.playerId ?? null}
                                      member={matches.isMember(match()!.session.sessionId)}
                                    />
                                  </Show>
                                  {reportLink()}
                                </section>
                              </Show>
                              <Show when={played()}>
                                {session => (
                                  <MatchGameNotes
                                    sessionId={session().sessionId}
                                    host={host()}
                                    onConfirmPlayers={() => setRecordingOpen(true)}
                                  />
                                )}
                              </Show>
                              <Show
                                when={
                                  match() && (matches.isMember(match()!.session.sessionId) || account()?.isModerator)
                                }
                              >
                                <SelectedMatchActions
                                  selected={match()!}
                                  playerId={account()?.playerId ?? null}
                                  accountId={account()?.accountId ?? null}
                                  observedSlots={
                                    isDesktop()
                                      ? gameSlotObservation(companionState()?.game.observationIntent ?? '')?.slots
                                      : undefined
                                  }
                                  prepareApproval={
                                    isDesktop()
                                      ? () =>
                                          prepareRecordingAssociation(
                                            match()!.session.sessionId,
                                            account()?.accountId ?? null,
                                          )
                                      : undefined
                                  }
                                  recordingDialog={
                                    isDesktop() ? { open: recordingOpen(), onChange: setRecordingOpen } : undefined
                                  }
                                  onApplied={() => void matches.refresh()}
                                />
                              </Show>
                              {chat()}
                            </div>
                          </Show>
                          <MatchWorkspaceFooter />
                        </Match>
                        <Match when={tab() === 'players'}>
                          <div class="match-game-page">
                            <section>
                              <ScoutingPlayersPanel players={scoutingPlayers()} />
                            </section>
                          </div>
                          <MatchWorkspaceFooter />
                        </Match>
                        <Match when={tab() === 'result' && !canReport()}>
                          <div class="client-page">
                            <p>
                              {t(
                                match()?.terminalPending
                                  ? 'match_bar_finalizing'
                                  : match()?.session.phase === 'reported'
                                    ? 'result_reported'
                                    : 'match_workspace_draft_first',
                              )}
                            </p>
                          </div>
                        </Match>
                      </Switch>
                    </div>
                  </>
                }
              >
                {lobby => (
                  <>
                    <DraftSetupPage
                      presentation="workspace"
                      lobby={lobby()}
                      onJoinLobby={slot => matches.join(lobby().id, slot)}
                      gameSettingsPanel={settings()}
                      rosterFooter={chat()}
                      onLobbyStarted={() => {
                        matches.started()
                        void matches.refresh()
                      }}
                      onSwitchTarget={() => navigate('/overview')}
                    />
                    <MatchWorkspaceFooter />
                  </>
                )}
              </Show>
            </Show>
          </Show>
        </Show>
      </ScoutingProvider>
    </div>
  )
}

function GameLink(props: { sessionId: string; mode: string; host: boolean }) {
  const [pending, setPending] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const save = async (link: string | null) => {
    const actor = account()?.playerId
    const owner = account()?.accountId
    const id = props.sessionId
    const matchId = draftStore.state?.matchId
    if (!actor || !matchId || !props.host || pending()) return
    setPending(true)
    setFailed(false)
    try {
      const result = await updateLobbyConfig(props.mode, id, actor, { steamLobbyLink: link })
      if (
        props.sessionId !== id ||
        draftStore.state?.matchId !== matchId ||
        account()?.accountId !== owner ||
        account()?.playerId !== actor
      )
        return
      if (result.ok && id === result.lobby.id) updateDraftSteamLobbyLink(result.lobby.steamLobbyLink)
      else setFailed(true)
    } catch (error) {
      console.error('Game link save failed', error)
      if (props.sessionId === id && owner === account()?.accountId) setFailed(true)
    } finally {
      setPending(false)
    }
  }
  return (
    <div class="match-game-link">
      <span>{t(props.host ? 'match_workspace_share_link' : 'match_bar_join_game')}</span>
      <SteamLobbyButton
        class="h-9 w-9"
        steamLobbyLink={draftStore.steamLobbyLink}
        savePending={pending()}
        onSaveSteamLink={props.host ? link => void save(link) : undefined}
      />
      <Show when={failed()}>
        <p role="alert">{t('match_action_failed')}</p>
      </Show>
    </div>
  )
}
