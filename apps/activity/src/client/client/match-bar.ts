import type { DraftPreviewState, DraftState, MapVoteSnapshot } from '@civup/game'
import type { SessionStateSnapshot } from '@civup/session'
import { formatModeLabel, getPickSeatForPlayer, slotToTeamIndex } from '@civup/game'

export type MatchBarAction = 'open' | 'choose' | 'vote' | 'game' | 'join' | 'result' | 'reconnect'
export type MatchBarLabel =
  | 'lobby'
  | 'your_bans'
  | 'your_pick'
  | 'picking'
  | 'banning'
  | 'submitted'
  | 'reveal'
  | 'map_vote'
  | 'vote_saved'
  | 'draft_complete'
  | 'swaps_open'
  | 'waiting_host'
  | 'game_lobby'
  | 'result_reported'
  | 'finalizing'
  | 'reconnecting'
  | 'draft'
  | 'match_scrapped'

export interface MatchBarInput {
  selected: SessionStateSnapshot | null
  playerId: string | null
  connection: string
  draft: {
    state: DraftState | null
    seatIndex: number | null
    timerEndsAt: number | null
    mapVote: MapVoteSnapshot
    steamLobbyLink: string | null
    optimisticSeatPicks?: Readonly<Record<number, string>>
  }
  now: number
  dismissed?: string | null
}

export interface MatchBarState {
  sessionId: string
  tone: 'idle' | 'urgent' | 'ban'
  phase: 'lobby' | 'draft' | 'game' | 'result'
  format?: string
  playType?: 'normal' | 'ranked'
  label: MatchBarLabel
  actor?: { name: string } | { team: number }
  count?: number
  total?: number
  deadline?: number
  seconds?: number
  action?: {
    kind: MatchBarAction
    label: 'open_match' | 'choose_bans' | 'choose_leader' | 'vote' | 'checklist' | 'join_game' | 'results' | 'retry'
  }
  dismissible?: boolean
  alerts: string[]
}

/** Server lifecycle and the matching private draft are the only sources of match status. */
export function deriveMatchBar(input: MatchBarInput): MatchBarState | null {
  const selected = input.selected
  if (!selected) return null
  const session = selected.session
  const terminal = session.phase === 'reported' || session.phase === 'cancelled'
  if (terminal && !selected.terminalPending && input.dismissed === session.sessionId) return null
  const base: MatchBarState = {
    sessionId: session.sessionId,
    tone: 'idle',
    phase: session.phase === 'open' ? 'lobby' : terminal ? 'result' : session.phase === 'active' ? 'game' : 'draft',
    format: formatModeLabel(session.mode, '', { targetSize: session.targetSize }),
    playType: session.gameSettings?.playType,
    label: 'draft',
    action: { kind: 'open', label: 'open_match' },
    alerts: [],
  }
  if (selected.terminalPending) return { ...base, label: 'finalizing', action: undefined }
  if (terminal) {
    return {
      ...base,
      label: session.phase === 'reported' ? 'result_reported' : 'match_scrapped',
      action: session.phase === 'reported' ? { kind: 'result', label: 'results' } : base.action,
      dismissible: true,
    }
  }
  if (session.phase === 'open')
    return { ...base, label: 'lobby', count: session.participantCount, total: session.targetSize }

  const state = input.draft.state
  const matching = !!state && state.matchId === session.matchId
  if (input.connection !== 'connected') {
    return {
      ...base,
      label: 'reconnecting',
      alerts: ['reconnecting'],
      action: { kind: 'reconnect', label: 'retry' },
    }
  }
  if (!matching) return base
  const member = input.playerId !== null && selected.roster.some(player => player.playerId === input.playerId)
  const seatIndex = input.draft.seatIndex
  const ownsSeat = member && seatIndex !== null && state.seats[seatIndex]?.playerId === input.playerId
  const mapVote = input.draft.mapVote
  const timer = (deadline: number | null) =>
    deadline === null
      ? {}
      : {
          deadline,
          seconds: Math.max(0, Math.ceil((deadline - input.now) / 1000)),
        }
  if (session.phase === 'draft' && (mapVote.phase === 'voting' || mapVote.phase === 'reveal')) {
    return {
      ...base,
      label: mapVote.phase === 'reveal' ? 'reveal' : mapVote.hasConfirmed && ownsSeat ? 'vote_saved' : 'map_vote',
      tone: ownsSeat && mapVote.phase === 'voting' && !mapVote.hasConfirmed ? 'urgent' : 'idle',
      ...timer(mapVote.endsAt),
      action:
        ownsSeat && mapVote.phase === 'voting' && !mapVote.hasConfirmed ? { kind: 'vote', label: 'vote' } : base.action,
    }
  }
  if (session.phase === 'draft' && state.status === 'active') {
    const step = state.steps[state.currentStepIndex]
    if (!step) return base
    const target = ownsSeat ? (step.action === 'pick' ? getPickSeatForPlayer(state, seatIndex!) : seatIndex) : null
    const myTurn =
      ownsSeat && target !== null && (step.action === 'pick' || step.seats === 'all' || step.seats.includes(seatIndex!))
    const submitted =
      target !== null &&
      Math.max(state.submissions[target]?.length ?? 0, input.draft.optimisticSeatPicks?.[target] ? 1 : 0) >= step.count
    const reveal = !!step.reveal || !!state.blindPickReveal || !!state.civBlitz?.reveal
    const timed = { ...base, ...timer(input.draft.timerEndsAt) }
    if (reveal) return { ...timed, label: 'reveal' }
    if (myTurn && !submitted) {
      return {
        ...timed,
        tone: step.action === 'ban' ? 'ban' : 'urgent',
        label: step.action === 'ban' ? 'your_bans' : 'your_pick',
        action: { kind: 'choose', label: step.action === 'ban' ? 'choose_bans' : 'choose_leader' },
      }
    }
    if (myTurn && submitted) return { ...timed, label: 'submitted' }
    const acting = (step.seats === 'all' ? state.seats.map((_, index) => index) : step.seats).filter(
      index => (state.submissions[index]?.length ?? 0) < step.count,
    )
    const actor = acting.length === 1 ? state.seats[acting[0]!] : undefined
    const myTeam = ownsSeat ? state.seats[seatIndex!]?.team : null
    return {
      ...timed,
      label: step.action === 'ban' ? 'banning' : 'picking',
      actor: actor
        ? actor.team != null && actor.team !== myTeam
          ? { team: actor.team }
          : { name: actor.displayName }
        : undefined,
    }
  }
  if (session.phase === 'swap') return { ...base, label: 'swaps_open' }
  if (session.phase === 'active') {
    if (input.draft.steamLobbyLink && member) {
      return {
        ...base,
        label: 'game_lobby',
        action: { kind: 'join', label: 'join_game' },
      }
    }
    if (member && session.hostId === input.playerId) {
      return {
        ...base,
        label: 'draft_complete',
        action: { kind: 'game', label: 'checklist' },
      }
    }
    return { ...base, label: 'waiting_host' }
  }
  return { ...base, label: state.status === 'complete' ? 'draft_complete' : 'draft' }
}

export interface MiniSeat {
  key: string
  /** Null for an open lobby seat. */
  playerId: string | null
  name: string | null
  avatarUrl: string | null
  team: number | null
  leaderId: string | null
  /** The leader is a teammate's unconfirmed preview, not a pick. */
  preview: boolean
  own: boolean
  acting: boolean
}

export interface MiniSeatInput {
  selected: SessionStateSnapshot | null
  playerId: string | null
  draft: {
    state: DraftState | null
    hiddenDraft: boolean
    previews?: DraftPreviewState
  }
}

/** Lobby slots come from the server roster; once the draft for this match is loaded, its seats and picks take over. */
export function deriveMiniSeats(input: MiniSeatInput): MiniSeat[] {
  const selected = input.selected
  if (!selected) return []
  const session = selected.session
  const state = input.draft.state
  if (session.phase !== 'open' && state && state.matchId === session.matchId) {
    const picks = new Map(state.picks.map(pick => [pick.seatIndex, pick.civId]))
    const step = state.status === 'active' ? state.steps[state.currentStepIndex] : undefined
    const acting = new Set(step ? (step.seats === 'all' ? state.seats.map((_, index) => index) : step.seats) : [])
    return state.seats.map((seat, index) => {
      const own = seat.playerId === input.playerId
      // Hidden drafts keep every leader private until the game, apart from your own pick.
      const pick = input.draft.hiddenDraft && !own ? undefined : picks.get(index)
      const preview = pick || input.draft.hiddenDraft ? undefined : input.draft.previews?.picks[index]?.[0]
      return {
        key: `${seat.playerId}:${index}`,
        playerId: seat.playerId,
        name: seat.displayName,
        avatarUrl: seat.avatarUrl ?? null,
        team: seat.team ?? null,
        leaderId: pick ?? preview ?? null,
        preview: !pick && !!preview,
        own,
        acting: acting.has(index) && (state.submissions[index]?.length ?? 0) < (step?.count ?? 0),
      }
    })
  }
  return rosterSeats(session, selected.roster, input.playerId)
}

export function rosterSeats(
  session: Pick<SessionStateSnapshot['session'], 'mode' | 'targetSize'>,
  roster: SessionStateSnapshot['roster'],
  playerId: string | null,
): MiniSeat[] {
  const size = Math.max(session.targetSize, roster.length)
  const slots: (SessionStateSnapshot['roster'][number] | null)[] = Array.from({ length: size }, () => null)
  const unplaced: SessionStateSnapshot['roster'] = []
  for (const member of roster) {
    const slot = member.slotIndex
    if (slot !== null && slot >= 0 && slot < size && !slots[slot]) slots[slot] = member
    else unplaced.push(member)
  }
  for (const member of unplaced) {
    const free = slots.indexOf(null)
    if (free === -1) break
    slots[free] = member
  }
  return slots.map((member, index) => ({
    key: member ? `${member.playerId}:${index}` : `open:${index}`,
    playerId: member?.playerId ?? null,
    name: member ? (member.displayName ?? member.playerId) : null,
    avatarUrl: member?.avatarUrl ?? null,
    team: slotToTeamIndex(session.mode, index, session.targetSize),
    leaderId: null,
    preview: false,
    own: !!member && member.playerId === playerId,
    acting: false,
  }))
}

/** Teams sit side by side; free-for-all seats split into two columns. */
export function miniSeatColumns(seats: MiniSeat[]): MiniSeat[][] {
  if (seats.some(seat => seat.team !== null)) {
    const teams = [...new Set(seats.flatMap(seat => (seat.team === null ? [] : [seat.team])))].sort((a, b) => a - b)
    const columns = teams.map(team => seats.filter(seat => seat.team === team))
    const loose = seats.filter(seat => seat.team === null)
    if (loose.length) columns.push(loose)
    if (columns.length <= 2) return columns
    const middle = Math.ceil(columns.length / 2)
    return [columns.slice(0, middle).flat(), columns.slice(middle).flat()]
  }
  const middle = Math.ceil(seats.length / 2)
  return seats.length > 1 ? [seats.slice(0, middle), seats.slice(middle)] : [seats]
}

export type MiniViewMode = 'expanded' | 'collapsed'
export const MINI_VIEW_PREFERENCE = 'mini-view'
export function parseMiniViewMode(value: string | null): MiniViewMode {
  return value === 'collapsed' ? 'collapsed' : 'expanded'
}

/** The floating view hides on the match's own page or results, where the full lobby, draft or result is open. */
export function isMatchPage(pathname: string, session: { sessionId: string; matchId: string | null }): boolean {
  const parts = pathname.split('/').filter(Boolean)
  const id =
    parts[0] === 'match' || parts[0] === 'results'
      ? parts[1]
      : parts[0] === 'web' && parts[1] === 'session'
        ? parts[2]
        : undefined
  if (!id) return false
  try {
    const value = decodeURIComponent(id)
    return value === session.sessionId || (!!session.matchId && value === session.matchId)
  } catch {
    return false
  }
}

export type MatchWorkspaceTab = 'draft' | 'game' | 'players' | 'result'
export function matchWorkspaceTab(phase: SessionStateSnapshot['session']['phase'], tab?: string): MatchWorkspaceTab {
  if (tab === 'draft' || tab === 'game' || tab === 'players' || tab === 'result') return tab
  return phase === 'reported' || phase === 'cancelled' ? 'result' : phase === 'active' ? 'game' : 'draft'
}
