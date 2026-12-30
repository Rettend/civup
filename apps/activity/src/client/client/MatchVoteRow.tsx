import type { MatchVote } from './match-votes'
import { createMemo, For, Show } from 'solid-js'
import { teamName } from '../components/stats/format'
import { LeaderPortrait } from '../components/stats/Identity'
import { IconButton } from '../components/ui/IconButton'
import { t } from './i18n'
import './match-vote.css'

export function MatchVoteRow(props: { vote: MatchVote | null | undefined }) {
  return <Show when={props.vote && !props.vote.skipped() && props.vote}>{vote => <VoteRow vote={vote()} />}</Show>
}

function VoteRow(props: { vote: MatchVote }) {
  const teams = createMemo(() => {
    const { match, viewerId, picks } = props.vote
    const own = match.participants.find(player => player.playerId === viewerId)?.team
    return Object.keys(picks())
      .map(Number)
      .sort((a, b) => Number(b === own) - Number(a === own) || a - b)
      .map(team => ({
        team,
        name: team === own ? t('match_workspace_your_team') : teamName(team),
        players: match.participants.filter(player => player.team === team && player.playerId !== viewerId),
      }))
  })
  return (
    <div
      class="cu-vote"
      role="region"
      aria-label={t('match_vote_question')}
      data-closed={props.vote.closed() || undefined}
    >
      <p class="cu-vote-question" data-failed={props.vote.failed() || undefined}>
        <span>{t('match_vote_question')}</span>
        <span role="alert">{props.vote.failed() ? t('match_vote_failed') : ''}</span>
      </p>
      <div class="cu-vote-teams">
        <For each={teams()} keyed={row => row.team}>
          {row => (
            <div
              class="cu-vote-team"
              role="group"
              aria-label={row().name}
              data-picked={props.vote.picks()[row().team] != null || undefined}
            >
              <For each={row().players}>
                {player => (
                  <button
                    type="button"
                    disabled={props.vote.closed()}
                    aria-label={player.displayName}
                    aria-pressed={props.vote.picks()[row().team] === player.playerId ? 'true' : 'false'}
                    onClick={() => props.vote.pick(row().team, player.playerId)}
                  >
                    <LeaderPortrait
                      leaderId={player.leaderId}
                      version={props.vote.match.leaderDataVersion}
                      size={24}
                      plain
                    />
                    <span class="cu-vote-name">{player.displayName}</span>
                  </button>
                )}
              </For>
            </div>
          )}
        </For>
      </div>
      <IconButton
        size="xs"
        label={t('match_vote_skip')}
        onClick={() => {
          props.vote.skip()
          document.getElementById('client-content')?.focus({ preventScroll: true })
        }}
      >
        <span class="i-ph:x" aria-hidden="true" />
      </IconButton>
    </div>
  )
}
