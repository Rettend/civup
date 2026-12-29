import type { GameRecordingSetupProps } from './GameRecordingSetup'
import type { MatchActionsSnapshot } from './MatchActions'
import type { SessionStateSnapshot } from '@civup/session'
import { Show } from 'solid-js'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { GameRecordingSetup } from './GameRecordingSetup'
import { t } from './i18n'
import { MatchActions } from './MatchActions'
import { GameLinkActions } from './MatchRecording'

/** Keep names from the selected roster and teams from the accepted match participants. */
function recordingRoster(selected: SessionStateSnapshot, accepted: MatchActionsSnapshot, playerId: string | null) {
  const { session, roster } = selected
  const { controls, snapshot } = accepted
  const participants = snapshot.participants
  if (
    !playerId ||
    session.phase !== 'active' ||
    selected.terminalPending ||
    session.matchId !== snapshot.match.id ||
    snapshot.match.status !== 'active' ||
    controls.phase !== session.phase ||
    controls.version !== session.version ||
    controls.hostId !== session.hostId ||
    controls.pending ||
    !roster.some(member => member.playerId === playerId) ||
    !roster.some(member => member.playerId === session.hostId) ||
    !roster.length ||
    roster.length !== participants.length ||
    controls.roster.length !== roster.length ||
    new Set(roster.map(member => member.playerId)).size !== roster.length ||
    new Set(participants.map(member => member.playerId)).size !== roster.length ||
    new Set(controls.roster).size !== roster.length ||
    participants.some(
      member =>
        member.matchId !== session.matchId ||
        !controls.roster.includes(member.playerId) ||
        !roster.some(selectedMember => selectedMember.playerId === member.playerId) ||
        !(member.team === null || (Number.isInteger(member.team) && member.team! >= 0)),
    )
  )
    return null
  return roster.map(member => ({
    playerId: member.playerId,
    displayName: member.displayName ?? member.playerId,
    team: participants.find(participant => participant.playerId === member.playerId)!.team,
  }))
}

/** One match-controls owner on each private selected view; no extra state fetch or socket. */
export function SelectedMatchActions(props: {
  selected: SessionStateSnapshot
  playerId: string | null
  accountId: string | null
  onApplied?: () => void
  observedSlots?: GameRecordingSetupProps['observedSlots']
  onApproved?: GameRecordingSetupProps['onApproved']
  prepareApproval?: GameRecordingSetupProps['prepareApproval']
  /** The desktop app records by itself, so its recording controls open in a dialog. */
  recordingDialog?: { open: boolean; onChange: (open: boolean) => void }
}) {
  return (
    <Show when={props.selected.session.matchId}>
      {matchId => (
        <MatchActions
          matchId={matchId()}
          identityPlayerId={props.playerId}
          identityAccountId={props.accountId}
          players={props.selected.roster.map(member => ({
            playerId: member.playerId,
            displayName: member.displayName ?? member.playerId,
          }))}
          refreshKey={`${props.selected.session.sessionId}:${props.selected.session.phase}:${props.selected.session.version}`}
          onApplied={props.onApplied}
          renderSnapshot={accepted => (
            <Show when={recordingRoster(props.selected, accepted(), props.playerId)}>
              {roster => {
                const setup = () => (
                  <GameRecordingSetup
                    sessionId={props.selected.session.sessionId}
                    hostId={props.selected.session.hostId}
                    version={props.selected.session.version}
                    phase={props.selected.session.phase}
                    roster={roster()}
                    currentPlayerId={props.playerId}
                    accountId={props.accountId}
                    observedSlots={props.observedSlots}
                    onApproved={props.onApproved}
                    prepareApproval={props.prepareApproval}
                    inDialog={!!props.recordingDialog}
                  />
                )
                return (
                  <Show when={props.recordingDialog} fallback={setup()}>
                    {dialog => (
                      <section>
                        <Button variant="quiet" size="sm" onClick={() => dialog().onChange(true)}>
                          <span class="i-ph:record" aria-hidden="true" />
                          {t('recording')}
                        </Button>
                        <Dialog
                          open={dialog().open}
                          title={t('recording')}
                          closeLabel={t('close')}
                          onClose={() => dialog().onChange(false)}
                        >
                          {setup()}
                          <GameLinkActions sessionId={props.selected.session.sessionId} />
                        </Dialog>
                      </section>
                    )}
                  </Show>
                )
              }}
            </Show>
          )}
        />
      )}
    </Show>
  )
}
