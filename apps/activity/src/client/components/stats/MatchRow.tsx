import type { PublicMatch } from '../../client/public-data'
import type { MatchPlayer } from './format'
import { useSearchParams } from '@solidjs/router'
import { createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import { displaySetting } from '../../client/GameSettingsPanel'
import { t } from '../../client/i18n'
import { A } from '../../client/Link'
import { formatStatistic } from '../../client/StatisticsChart'
import { IconButton } from '../ui/IconButton'
import { Tooltip } from '../ui/Tooltip'
import { KeywordBadges } from './Badge'
import { BuildStrip } from './BuildStrip'
import { useStatsData } from './context'
import { RatingChange } from './Figures'
import {
  exactDate,
  isFfa,
  matchMapName,
  matchRecorded,
  matchResult,
  matchTeams,
  matchTime,
  modeLine,
  timeAgo,
} from './format'
import { gameIcon } from './game-types'
import { HoverPopover } from './HoverPopover'
import { LeaderPortrait, PlayerName } from './Identity'
import { lineupHref, lineupRelation, rememberPlayers } from './lineup'
import { playerData } from './profile-data'
import { RankEmblem } from './Rank'
import { Scoreboard } from './Scoreboard'
import './stats.css'

const FFA_COLUMN = 4

export function matchHref(match: Pick<PublicMatch, 'id'>) {
  return `/match/${encodeURIComponent(match.id)}`
}

export function duration(minutes: number) {
  const hours = Math.floor(minutes / 60)
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`
}

/**
 * One match in 88 px with the same columns in every row: result and facts, the owner's leader and RP, their
 * build, keywords and both teams. Hovering the teams shows bans, settings and the draft order; the chevron
 * expands the scoreboard in place.
 */
export function MatchRow(props: { match: PublicMatch; ownerId?: string | null; query?: string }) {
  const data = useStatsData()
  const detailId = createUniqueId()
  const [expanded, setExpanded] = createSignal(false)
  const extras = () => data.matchExtras?.(props.match.id) ?? null
  const owner = () => props.match.participants.find(player => player.playerId === props.ownerId) ?? null
  const result = createMemo(() => matchResult(props.match, owner()?.playerId))
  const columns = createMemo((): { players: MatchPlayer[]; more: number }[] => {
    if (!isFfa(props.match)) return matchTeams(props.match).map(players => ({ players, more: 0 }))
    const ordered = matchTeams(props.match).flat()
    const shown = ordered.slice(0, FFA_COLUMN * 2)
    return [
      { players: shown.slice(0, FFA_COLUMN), more: 0 },
      { players: shown.slice(FFA_COLUMN), more: ordered.length - shown.length },
    ].filter(column => column.players.length)
  })
  const label = () =>
    [result().label, modeLine(props.match), exactDate(matchTime(props.match))].filter(Boolean).join(', ')
  return (
    <article class="cu-match-row" data-result={result().kind} data-expanded={expanded() || undefined}>
      <div class="cu-match-row-summary">
        <A class="cu-match-row-link" href={matchHref(props.match)} aria-label={label()} />
        <div class="cu-match-row-meta">
          <strong class="cu-match-row-result">{result().label}</strong>
          <span class="cu-match-row-mode">{modeLine(props.match)}</span>
          <Tooltip content={exactDate(matchTime(props.match))}>
            {trigger => (
              <time {...trigger} class="cu-muted" datetime={new Date(matchTime(props.match)).toISOString()}>
                {timeAgo(matchTime(props.match))}
              </time>
            )}
          </Tooltip>
          <span class="cu-match-row-facts cu-muted">
            <Show when={extras()?.turns != null}>
              <span class="cu-match-row-turns cu-num">
                <img src={gameIcon('ICON_TURN')} alt={t('stats_turn')} />
                {formatStatistic(extras()!.turns)}
              </span>
            </Show>
            <Show when={extras()?.durationMinutes != null}>
              <span class="cu-num">{duration(extras()!.durationMinutes!)}</span>
            </Show>
            <Show when={matchMapName(props.match)}>{name => <span>{name()}</span>}</Show>
          </span>
        </div>
        <div class="cu-match-row-player">
          <Show when={owner()}>
            {player => (
              <>
                <LeaderPortrait leaderId={player().leaderId} version={props.match.leaderDataVersion} size={48} />
                <div class="cu-match-row-player-text">
                  <RatingChange rating={player().rating} size="lg" />
                  <Show when={extras()?.rankAfter?.[player().playerId]}>
                    {rank => <RankEmblem tier={rank().tier} label={rank().label} size={14} showLabel />}
                  </Show>
                </div>
              </>
            )}
          </Show>
        </div>
        <div class="cu-match-row-build">
          <Show when={owner()}>{player => <BuildStrip build={playerData(player()).build} />}</Show>
          <Show when={matchRecorded(props.match)}>
            <Tooltip content={t('stats_recorded')}>
              {trigger => (
                <span
                  {...trigger}
                  class="cu-match-row-recording i-ph:record-fill"
                  role="img"
                  aria-label={t('stats_recorded')}
                />
              )}
            </Tooltip>
          </Show>
        </div>
        <div class="cu-match-row-badges">
          <Show when={owner()}>{player => <KeywordBadges keywords={playerData(player()).keywords} />}</Show>
        </div>
        <HoverPopover
          anchorClass="cu-match-row-teams-anchor"
          class="cu-match-popover"
          ignore=".cu-player-link"
          side="left"
          content={() => <MatchFacts match={props.match} />}
        >
          <div class="cu-match-row-teams" data-ffa={isFfa(props.match) || undefined}>
            <For each={columns()}>
              {column => (
                <ul data-dense={column.players.length > 4 || undefined}>
                  <For each={column.players}>
                    {player => (
                      <li>
                        <LeaderPortrait leaderId={player.leaderId} version={props.match.leaderDataVersion} size={20} />
                        <PlayerName
                          player={player}
                          avatar={false}
                          strong={player.playerId === props.ownerId}
                          query={props.query}
                        />
                      </li>
                    )}
                  </For>
                  <Show when={column.more > 0}>
                    <li class="cu-muted cu-num">+{formatStatistic(column.more)}</li>
                  </Show>
                </ul>
              )}
            </For>
          </div>
        </HoverPopover>
        <IconButton
          class="cu-match-row-toggle"
          label={t(expanded() ? 'stats_hide_scoreboard' : 'stats_show_scoreboard')}
          side="left"
          aria-expanded={expanded() ? 'true' : 'false'}
          aria-controls={detailId}
          onClick={() => setExpanded(value => !value)}
        >
          <span class={expanded() ? 'i-ph:caret-up' : 'i-ph:caret-down'} aria-hidden="true" />
        </IconButton>
      </div>
      <Show when={expanded()}>
        <div id={detailId} class="cu-match-row-detail">
          <Scoreboard
            match={props.match}
            ownerId={props.ownerId}
            compact
            query={props.query}
            playerAction={player => <LineupAction match={props.match} ownerId={props.ownerId} player={player} />}
          />
          <A class="cu-text-link" href={matchHref(props.match)}>
            {t('stats_open_match')}
          </A>
        </div>
      </Show>
    </article>
  )
}

/** Opens the owner's matches with this player as a teammate or opponent, keeping the current filters. */
function LineupAction(props: { match: PublicMatch; ownerId?: string | null; player: MatchPlayer }) {
  const [search] = useSearchParams()
  const relation = () => lineupRelation(props.match, props.ownerId, props.player.playerId)
  return (
    <Show when={relation()}>
      {key => {
        const label = () =>
          t(key() === 'with' ? 'stats_matches_with' : 'stats_matches_against', { name: props.player.displayName })
        return (
          <Tooltip content={label()} side="left">
            {trigger => (
              <A
                {...trigger}
                class="cu-lineup-action"
                href={lineupHref(props.ownerId!, search, key(), props.player.playerId)}
                aria-label={label()}
                onClick={() => rememberPlayers([props.player])}
              >
                <span class={key() === 'with' ? 'i-ph:users-three' : 'i-ph:sword'} aria-hidden="true" />
              </A>
            )}
          </Tooltip>
        )
      }}
    </Show>
  )
}

const KEY_SETTINGS = ['mapSize', 'speed', 'startingEra'] as const

/** The teams popover: bans, map and key settings, and the draft order. */
function MatchFacts(props: { match: PublicMatch }) {
  const bans = () => (props.match.draft?.bans ?? []).map(ban => ban.leaderId)
  const picks = () => [...(props.match.draft?.picks ?? [])].sort((a, b) => a.step - b.step)
  const settings = () => props.match.gameSettings?.values
  const player = (playerId: string | null) => props.match.participants.find(value => value.playerId === playerId)
  return (
    <div class="cu-match-facts">
      <Show when={bans().length}>
        <section>
          <h3>{t('bans')}</h3>
          <div class="cu-bans">
            <For each={bans()}>
              {leaderId => (
                <LeaderPortrait leaderId={leaderId} version={props.match.leaderDataVersion} size={24} banned plain />
              )}
            </For>
          </div>
        </section>
      </Show>
      <Show when={matchMapName(props.match) || KEY_SETTINGS.some(key => settings()?.[key] != null)}>
        <section>
          <h3>{t('stats_agreed_settings')}</h3>
          <dl class="cu-match-facts-settings">
            <Show when={matchMapName(props.match)}>
              {name => (
                <div>
                  <dt>{t('stats_map')}</dt>
                  <dd>{name()}</dd>
                </div>
              )}
            </Show>
            <For each={KEY_SETTINGS}>
              {key => (
                <Show when={settings()?.[key] != null}>
                  <div>
                    <dt>{t(`stats_setting_${key}`)}</dt>
                    <dd>{displaySetting(key, settings()!)}</dd>
                  </div>
                </Show>
              )}
            </For>
          </dl>
        </section>
      </Show>
      <Show when={picks().length}>
        <section>
          <h3>{t('stats_draft')}</h3>
          <ol class="cu-match-facts-picks">
            <For each={picks()}>
              {pick => (
                <li>
                  <LeaderPortrait leaderId={pick.leaderId} version={props.match.leaderDataVersion} size={20} plain />
                  <span>{player(pick.playerId)?.displayName ?? ''}</span>
                </li>
              )}
            </For>
          </ol>
        </section>
      </Show>
    </div>
  )
}
