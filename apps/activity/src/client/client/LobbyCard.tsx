import type { OverviewStatus } from '../lib/lobby-status'
import type { RunningSessionEntry, SessionDiscoveryEntry, SessionStateSnapshot, SessionSummary } from '@civup/session'
import { createMemo, For, Show } from 'solid-js'
import { formatModeLabel } from '@civup/game'
import { Skeleton } from '../components/stats/Figures'
import { Tooltip } from '../components/ui/Tooltip'
import { cn } from '../lib/css'
import { getStatusMeta, membership, statusClass, modeClass, roleClass } from '../lib/lobby-status'
import { t } from './i18n'
import { A } from './Link'
import { rosterSeats } from './match-bar'
import './lobby-card.css'

export interface LobbySeat {
  key: string
  filled: boolean
  name: string | null
  avatarUrl: string | null
  team: number | null
  own: boolean
}

export interface LobbyCardData {
  sessionId: string
  mode: SessionSummary['mode']
  status: OverviewStatus
  targetSize: number
  participantCount: number
  playType: 'normal' | 'ranked' | null
  redDeath: boolean
  hostName: string | null
  role: keyof typeof membership | null
  seats: LobbySeat[]
}

/**
 * Seats follow the selected match's roster when there is one, otherwise the players a discovery entry lists.
 * A plain summary carries only a count, so its filled seats stay anonymous.
 */
export function lobbyCardData(
  session: SessionSummary | SessionDiscoveryEntry | RunningSessionEntry,
  options: { roster?: SessionStateSnapshot['roster'] | null; playerId: string | null; member: boolean },
): LobbyCardData {
  const roster = options.roster ?? ('players' in session ? session.players : null)
  const seats: LobbySeat[] = roster
    ? rosterSeats(session, roster, options.playerId).map(seat => ({
        key: seat.key,
        filled: seat.playerId !== null,
        name: seat.name,
        avatarUrl: seat.avatarUrl,
        team: seat.team,
        own: seat.own,
      }))
    : Array.from({ length: Math.max(session.targetSize, session.participantCount) }, (_, index) => ({
        key: `seat:${index}`,
        filled: index < session.participantCount,
        name: null,
        avatarUrl: null,
        team: null,
        own: false,
      }))
  const host = roster?.find(member => member.playerId === session.hostId)
  return {
    sessionId: session.sessionId,
    mode: session.mode,
    status:
      session.phase === 'open'
        ? session.closed
          ? 'closed'
          : 'open'
        : session.phase === 'draft'
          ? 'drafting'
          : 'completed',
    targetSize: session.targetSize,
    participantCount: session.participantCount,
    playType: session.gameSettings?.playType ?? null,
    redDeath: session.gameSettings?.ruleset === 'red-death',
    hostName: host ? (host.displayName ?? host.playerId) : null,
    role: session.hostId === options.playerId ? 'host' : options.member ? 'joined' : null,
    seats,
  }
}

export function lobbyModeIcon(lobby: Pick<LobbyCardData, 'mode' | 'redDeath'>) {
  if (lobby.redDeath) return 'i-ph-skull'
  if (lobby.mode === '1v1') return 'i-ph-sword'
  if (lobby.mode === 'ffa') return 'i-ph-globe-hemisphere-west'
  return 'i-ph-users-four'
}

export function lobbyPlayTypeIcon(playType: 'normal' | 'ranked') {
  return playType === 'ranked' ? 'i-ph-trophy' : 'i-ph-handshake'
}

export function lobbyTitle(lobby: Pick<LobbyCardData, 'mode' | 'redDeath' | 'targetSize'>) {
  return formatModeLabel(lobby.mode, '', { redDeath: lobby.redDeath, targetSize: lobby.targetSize })
}

export function LobbyCard(props: { lobby: LobbyCardData }) {
  const meta = () => getStatusMeta(props.lobby.status)
  const role = () => props.lobby.role && membership[props.lobby.role]
  const label = () =>
    [
      lobbyTitle(props.lobby),
      props.lobby.playType && t(props.lobby.playType),
      t(meta().key),
      `${props.lobby.participantCount}/${props.lobby.targetSize}`,
      role() ? t(role()!.key) : props.lobby.hostName && `${t('host')} ${props.lobby.hostName}`,
      ...props.lobby.seats.map(seat => seat.name),
    ]
      .filter(Boolean)
      .join(', ')
  return (
    <A
      class={cn(
        'lobby-card flex flex-col gap-2 min-w-0 rounded-xl border p-3 transition-all duration-150',
        meta().surfaceClass,
        role() ? cn('ring-2', meta().selectedRingClass) : 'hover:ring-1 hover:ring-white/15',
      )}
      href={`/match/${encodeURIComponent(props.lobby.sessionId)}`}
      aria-label={label()}
    >
      <div class="flex gap-3 items-center justify-between">
        <div class="flex gap-2 min-w-0 items-center">
          <span class={cn(meta().icon, meta().iconColorClass, 'text-lg shrink-0')} aria-hidden="true" />
          <span class={statusClass}>{t(meta().key)}</span>
        </div>
        <span class={modeClass}>{lobbyTitle(props.lobby)}</span>
      </div>
      <LobbySeats seats={props.lobby.seats} />
      <div class="mt-auto flex gap-3 items-center justify-between">
        <Show
          when={role()}
          fallback={
            <span class="text-xs text-fg-muted inline-flex gap-1 min-w-0 items-center">
              <Show when={props.lobby.hostName}>
                {name => (
                  <>
                    <span class="i-ph-crown-simple text-sm shrink-0" aria-hidden="true" />
                    <span class="truncate">{name()}</span>
                  </>
                )}
              </Show>
            </span>
          }
        >
          {own => (
            <span class={roleClass}>
              <span class={cn(own().icon, 'text-sm')} aria-hidden="true" />
              {t(own().key)}
            </span>
          )}
        </Show>
        <Show when={props.lobby.playType}>
          {playType => (
            <span class="lobby-card-type" data-type={playType()}>
              <span class={lobbyPlayTypeIcon(playType())} aria-hidden="true" />
              {t(playType())}
            </span>
          )}
        </Show>
      </div>
    </A>
  )
}

/** The card's own layout with grey shapes, so a loaded card takes the same space. */
export function LobbyCardSkeleton() {
  return (
    <div class="lobby-card p-3 border border-border-subtle rounded-xl flex flex-col gap-2 min-w-0" aria-hidden="true">
      <div class="flex gap-3 items-center justify-between">
        <span class={cn(statusClass, 'cu-skeleton w-24')}>&nbsp;</span>
        <span class={cn(modeClass, 'cu-skeleton w-10')}>&nbsp;</span>
      </div>
      <div class="lobby-seats" data-stacked>
        <For each={[0, 1]}>
          {() => (
            <span class="lobby-seat-group">
              <For each={[0, 1, 2, 3]}>{() => <Skeleton width="28px" height={28} round />}</For>
            </span>
          )}
        </For>
      </div>
      <div class="mt-auto flex gap-3 items-center justify-between">
        <span class="cu-skeleton text-xs w-20">&nbsp;</span>
        <span class="lobby-card-type cu-skeleton w-16">&nbsp;</span>
      </div>
    </div>
  )
}

/**
 * One avatar per seat; open seats stay visible as outlines. Teams sit in separate groups.
 * Without a label the strip is decorative, because the surrounding link already names the count.
 */
export function LobbySeats(props: { seats: LobbySeat[]; size?: 'sm'; label?: string }) {
  const groups = createMemo(() => {
    if (!props.seats.some(seat => seat.team !== null)) return [props.seats]
    const teams = [...new Set(props.seats.map(seat => seat.team))]
    return teams.map(team => props.seats.filter(seat => seat.team === team))
  })
  return (
    <div
      class="lobby-seats"
      data-size={props.size}
      data-stacked={groups().length > 2 || (groups().length === 2 && groups()[0]!.length >= 4) || undefined}
      role={props.label ? 'img' : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : 'true'}
    >
      <For each={groups()}>
        {group => (
          <span class="lobby-seat-group">
            <For each={group}>
              {seat => (
                <span class="lobby-seat" data-open={!seat.filled || undefined} data-own={seat.own || undefined}>
                  <Show when={seat.filled}>
                    <Tooltip content={seat.name} disabled={!seat.name} class="lobby-seat-player">
                      {() => (
                        <Show when={seat.avatarUrl} fallback={<span class="i-ph-user-fill" />}>
                          {url => <img src={url()} alt="" referrerpolicy="no-referrer" />}
                        </Show>
                      )}
                    </Tooltip>
                  </Show>
                </span>
              )}
            </For>
          </span>
        )}
      </For>
    </div>
  )
}
