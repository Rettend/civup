import type { MatchBarInput } from '../src/client/client/match-bar'
import { describe, expect, test } from 'vitest'
import { EMPTY_MAP_VOTE_SNAPSHOT } from '@civup/game'
import {
  deriveMatchBar,
  deriveMiniSeats,
  isMatchPage,
  matchWorkspaceTab,
  miniSeatColumns,
  parseMiniViewMode,
} from '../src/client/client/match-bar'
import { createActiveDraftState, createCompleteDraftState } from './ui-fixtures'

function input(): MatchBarInput {
  return {
    selected: {
      session: {
        sessionId: 'session-1',
        matchId: 'match-1',
        phase: 'draft',
        mode: '1v1',
        hostId: 'host-1',
        version: 2,
        participantCount: 4,
        targetSize: 4,
        closed: false,
        createdAt: 1,
        updatedAt: 2,
      },
      roster: ['host-1', 'player-2', 'player-3', 'player-4'].map((playerId, slotIndex) => ({
        playerId,
        slotIndex,
        displayName: playerId,
        avatarUrl: null,
      })),
    },
    playerId: 'host-1',
    connection: 'connected',
    draft: {
      state: createActiveDraftState(),
      seatIndex: 0,
      timerEndsAt: 61_000,
      mapVote: EMPTY_MAP_VOTE_SNAPSHOT,
      steamLobbyLink: null,
    },
    now: 1_000,
  }
}

describe('match bar', () => {
  test('keeps the authoritative countdown and uses selection navigation, never a fabricated lock command', () => {
    const value = input()
    expect(deriveMatchBar(value)).toMatchObject({
      tone: 'ban',
      label: 'your_bans',
      seconds: 60,
      action: { kind: 'choose', label: 'choose_bans' },
    })
    expect(deriveMatchBar({ ...value, now: 62_000 })?.seconds).toBe(0)
    value.draft.state!.submissions = { 0: ['leader-a'] }
    expect(deriveMatchBar(value)).toMatchObject({ tone: 'idle', label: 'submitted', action: { kind: 'open' } })
  })

  test('does not use another match or another account seat to advertise a private action', () => {
    const value = input()
    value.draft.state!.matchId = 'old-match'
    expect(deriveMatchBar(value)).toMatchObject({ label: 'draft', action: { kind: 'open' } })
    expect(deriveMatchBar(value)?.deadline).toBeUndefined()
    value.draft.state!.matchId = 'match-1'
    value.playerId = 'player-2'
    expect(deriveMatchBar(value)?.action?.kind).toBe('open')
    value.playerId = 'spectator'
    value.draft.seatIndex = null
    expect(deriveMatchBar(value)?.action?.kind).toBe('open')
  })

  test('names an acting player or opposing team without exposing tentative selections', () => {
    const value = input()
    value.draft.state = createActiveDraftState({ currentStepIndex: 1, formatId: '2v2' })
    value.playerId = 'player-2'
    value.draft.seatIndex = 1
    expect(deriveMatchBar(value)).toMatchObject({ label: 'picking', actor: { team: 0 } })
    value.draft.state.seats[0]!.team = 1
    expect(deriveMatchBar(value)).toMatchObject({ actor: { name: 'Host Player' } })
  })

  test('uses map vote deadlines and suppresses a vote action after confirmation or during reveal', () => {
    const value = input()
    value.draft.mapVote = { ...EMPTY_MAP_VOTE_SNAPSHOT, enabled: true, phase: 'voting', endsAt: 31_000 }
    expect(deriveMatchBar(value)).toMatchObject({ label: 'map_vote', seconds: 30, action: { kind: 'vote' } })
    value.draft.mapVote.hasConfirmed = true
    expect(deriveMatchBar(value)).toMatchObject({ label: 'vote_saved', action: { kind: 'open' } })
    value.draft.mapVote.phase = 'reveal'
    expect(deriveMatchBar(value)).toMatchObject({ label: 'reveal', action: { kind: 'open' } })
  })

  test('does not mistake reconnect, swap availability, or active setup for a running game', () => {
    const value = input()
    value.connection = 'reconnecting'
    expect(deriveMatchBar(value)?.action?.kind).toBe('reconnect')
    value.connection = 'connected'
    value.draft.state = createCompleteDraftState()
    value.selected!.session.phase = 'swap'
    expect(deriveMatchBar(value)).toMatchObject({ label: 'swaps_open' })
    expect(deriveMatchBar(value)?.deadline).toBeUndefined()
    value.selected!.session.phase = 'active'
    expect(deriveMatchBar(value)).toMatchObject({
      label: 'draft_complete',
      action: { kind: 'game', label: 'checklist' },
    })
    value.playerId = 'player-2'
    expect(deriveMatchBar(value)).toMatchObject({ label: 'waiting_host', action: { kind: 'open' } })
    value.draft.steamLobbyLink = 'steam://joinlobby/289070/example'
    expect(deriveMatchBar(value)?.action).toEqual({ kind: 'join', label: 'join_game' })
  })

  test('shows accepted results without invented RP and dismisses only the chosen terminal session', () => {
    const value = input()
    value.selected!.session.phase = 'reported'
    value.connection = 'disconnected'
    expect(deriveMatchBar(value)).toMatchObject({
      label: 'result_reported',
      dismissible: true,
      action: { kind: 'result' },
    })
    expect(deriveMatchBar({ ...value, dismissed: 'session-1' })).toBeNull()
    expect(deriveMatchBar({ ...value, dismissed: 'another-session' })).not.toBeNull()
    value.selected!.terminalPending = true
    expect(deriveMatchBar({ ...value, dismissed: 'session-1' })).toMatchObject({
      label: 'finalizing',
      action: undefined,
    })
  })
})

test('match tabs follow lifecycle only when the URL did not explicitly choose a tab', () => {
  expect(matchWorkspaceTab('active')).toBe('game')
  expect(matchWorkspaceTab('reported')).toBe('result')
  expect(matchWorkspaceTab('swap')).toBe('draft')
  for (const phase of ['draft', 'swap', 'active', 'reported'] as const)
    for (const tab of ['draft', 'game', 'result'] as const) expect(matchWorkspaceTab(phase, tab)).toBe(tab)
})

describe('mini view seats', () => {
  const lobby = () => {
    const value = input()
    value.selected!.session = { ...value.selected!.session, phase: 'open', mode: '2v2', matchId: null }
    value.selected!.roster = [
      { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null, slotIndex: 2 },
      { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null, slotIndex: 0 },
    ]
    return value
  }

  test('lobby seats follow the roster slots, keep open seats visible and mark only your own', () => {
    const value = lobby()
    const seats = deriveMiniSeats({ ...value, draft: { state: null, hiddenDraft: false } })
    expect(seats.map(seat => seat.name)).toEqual(['Host Player', null, 'Player 2', null])
    expect(seats.map(seat => seat.own)).toEqual([true, false, false, false])
    expect(seats.map(seat => seat.team)).toEqual([0, 0, 1, 1])
    expect(miniSeatColumns(seats).map(column => column.map(seat => seat.playerId))).toEqual([
      ['host-1', null],
      ['player-2', null],
    ])
  })

  test('a draft for another match never replaces the lobby roster', () => {
    const value = input()
    value.selected!.session.matchId = 'another-match'
    const seats = deriveMiniSeats({ ...value, draft: { state: createActiveDraftState(), hiddenDraft: false } })
    expect(seats.every(seat => seat.leaderId === null && !seat.acting)).toBe(true)
    expect(seats.map(seat => seat.name)).toEqual(['host-1', 'player-2', 'player-3', 'player-4'])
  })

  test('draft seats show picks and acting seats, and a hidden draft keeps other leaders private', () => {
    const value = input()
    const active = deriveMiniSeats({ ...value, draft: { state: createActiveDraftState(), hiddenDraft: false } })
    expect(active.map(seat => seat.acting)).toEqual([true, false, false, false])
    expect(active.map(seat => seat.own)).toEqual([true, false, false, false])

    const complete = createCompleteDraftState()
    const shown = deriveMiniSeats({ ...value, draft: { state: complete, hiddenDraft: false } })
    expect(shown.every(seat => seat.leaderId !== null && !seat.preview)).toBe(true)
    const hidden = deriveMiniSeats({ ...value, draft: { state: complete, hiddenDraft: true } })
    expect(hidden.map(seat => seat.leaderId !== null)).toEqual([true, false, false, false])
  })

  test('the floating view hides only on the selected match page and defaults to expanded', () => {
    const session = { sessionId: 'session-1', matchId: 'match-1' }
    expect(isMatchPage('/match/session-1', session)).toBe(true)
    expect(isMatchPage('/match/match-1/result', session)).toBe(true)
    expect(isMatchPage('/web/session/session-1', session)).toBe(true)
    expect(isMatchPage('/results/match-1', session)).toBe(true)
    expect(isMatchPage('/match/session-2/draft', session)).toBe(false)
    expect(isMatchPage('/overview', session)).toBe(false)
    expect(isMatchPage('/match/%E0%A4%A', session)).toBe(false)
    expect(parseMiniViewMode('collapsed')).toBe('collapsed')
    expect(parseMiniViewMode(null)).toBe('expanded')
    expect(parseMiniViewMode('unexpected')).toBe('expanded')
  })
})
