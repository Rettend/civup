/** @jsxImportSource @solidjs/web */

import { cleanup, screen, waitFor, within } from '@solidjs/testing-library'
import { beforeEach, describe, expect, test } from 'vitest'
import { createWaitingDraftState, fireUiEvent as fireEvent, renderUi as render } from './ui-fixtures'
import { resetUiMocks, storeSpies, uiMockState } from './ui-mocks'

const { DraftPage } = await import('../src/client/pages/draft')

describe('Map vote UI', () => {
  const mapButton = (name: string) => screen.getByRole('button', { name: new RegExp(name) })

  beforeEach(() => {
    cleanup()
    resetUiMocks()
    uiMockState.connectionStatus = 'connected'
    uiMockState.gridOpen = true
    uiMockState.draftState = createWaitingDraftState({ formatId: '3v3' })
    uiMockState.mapVotePhase = 'voting'
    uiMockState.mapVoteSelectedMaps = []
    uiMockState.mapVoteVotingEndsAt = Date.now() + 90_000
  })

  test('shows map as the first phase and confirms through the authoritative action', async () => {
    uiMockState.mapVoteSelectedMaps = ['lakes']

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    expect(screen.getByText('MAP VOTING')).toBeTruthy()
    expect(screen.getByText('MAP')).toBeTruthy()
    expect(screen.queryByText('Start Position')).toBeNull()
    expect(screen.queryByText(/pick 1-3/i)).toBeNull()
    expect(screen.getAllByText((_, element) => /^\d+s$/.test(element?.textContent ?? '')).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Confirm Vote' }))

    await waitFor(() => expect(storeSpies.sendMapVoteConfirm).toHaveBeenCalledTimes(1))
  })

  test('sends authoritative selection updates when cards are clicked and keeps the overlay open', async () => {
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    fireEvent.click(mapButton('Lakes'))

    await waitFor(() => expect(storeSpies.sendMapVoteSelection).toHaveBeenCalled())
    expect(uiMockState.gridOpen).toBe(true)
  })

  test('collapses the map vote overlay only after confirm', async () => {
    uiMockState.mapVoteSelectedMaps = ['lakes']

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    expect(uiMockState.gridOpen).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Confirm Vote' }))

    await waitFor(() => expect(uiMockState.gridOpen).toBe(false))
  })

  test('deselecting a ranked map shifts later picks up instead of resetting the chain', async () => {
    uiMockState.mapVoteSelectedMaps = ['lakes', 'seven-seas', 'rich-highlands']

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    fireEvent.click(mapButton('Seven Seas'))

    await waitFor(() => expect(uiMockState.mapVoteSelectedMaps).toEqual(['lakes', 'rich-highlands']))
  })

  test('allows confirm with fewer than three ranked maps', async () => {
    uiMockState.mapVoteSelectedMaps = ['lakes', 'seven-seas']

    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    expect(screen.getByRole('button', { name: 'Confirm Vote' })).toHaveProperty('disabled', false)
  })

  test('caps map rankings at three picks and keeps their order stable', async () => {
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    fireEvent.click(mapButton('Lakes'))
    fireEvent.click(mapButton('Seven Seas'))
    fireEvent.click(mapButton('Rich Highlands'))
    expect(mapButton('Tilted Axis')).toHaveProperty('disabled', false)
    fireEvent.click(mapButton('Tilted Axis'))
    expect(storeSpies.sendMapVoteSelection).toHaveBeenCalledTimes(3)

    await waitFor(() => expect(uiMockState.mapVoteSelectedMaps).toEqual(['lakes', 'seven-seas', 'rich-highlands']))
    expect(storeSpies.sendMapVoteSelection).toHaveBeenCalledWith({
      maps: ['lakes', 'seven-seas', 'rich-highlands'].map(map => ({ map, position: 'standard' })),
    })
  })

  test('ranks Inland Sea once with Standard by default', async () => {
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    fireEvent.click(mapButton('Inland Sea'))
    await waitFor(() => expect(uiMockState.mapVoteSelectedMaps).toEqual(['inland-sea']))
    expect(storeSpies.sendMapVoteSelection).toHaveBeenLastCalledWith({
      maps: [{ map: 'inland-sea', position: 'standard' }],
    })
  })

  test('offers one regular Pangaea tile at the end of the map list', async () => {
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))

    const standard = screen.getByRole('button', { name: 'Pangaea' })
    expect(standard.parentElement!.children).toHaveLength(13)
    expect(standard.parentElement!.lastElementChild).toBe(standard)
    fireEvent.click(standard)
    await waitFor(() => expect(uiMockState.mapVoteSelectedMaps).toEqual(['pangaea']))
    expect(storeSpies.sendMapVoteSelection).toHaveBeenLastCalledWith({
      maps: [{ map: 'pangaea', position: 'standard' }],
    })
  })

  test('keeps the existing position panels in place when adding and removing maps', () => {
    const { container } = render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))
    const slots = () =>
      [...container.querySelectorAll<HTMLElement>('.map-vote-position')].map(panel =>
        panel.style.getPropertyValue('--panel-slot'),
      )
    fireEvent.click(mapButton('Lakes'))
    fireEvent.click(mapButton('Mesopotamia'))
    expect(slots()).toEqual(['1', '2'])
    fireEvent.click(mapButton('Inland Sea'))
    expect(slots()).toEqual(['1', '2', '3'])
    fireEvent.click(mapButton('Mesopotamia'))
    expect(slots()).toEqual(['1', '3'])
    fireEvent.click(mapButton('Lakes'))
    expect(slots()).toEqual(['3'])
  })

  test('changes positions independently and preserves a later pick through a rank change', async () => {
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode="teamers" />
    ))
    fireEvent.click(mapButton('Lakes'))
    const lakes = within(await screen.findByRole('group', { name: 'Lakes' }))
    expect(lakes.queryByRole('button', { name: 'East vs West' })).toBeNull()
    fireEvent.click(lakes.getByRole('button', { name: 'Close teammates' }))
    fireEvent.click(mapButton('Mesopotamia'))
    const mesopotamia = within(await screen.findByRole('group', { name: 'Mesopotamia' }))
    const standard = mesopotamia.getByRole('button', { name: 'Standard', pressed: true })
    fireEvent.keyDown(standard, { key: 'ArrowRight' })
    await waitFor(() =>
      expect(storeSpies.sendMapVoteSelection).toHaveBeenLastCalledWith({
        maps: [
          { map: 'lakes', position: 'close-teammates' },
          { map: 'mesopotamia', position: 'east-vs-west' },
        ],
      }),
    )
    expect(document.activeElement).toBe(mesopotamia.getByRole('button', { name: 'East vs West', pressed: true }))
    fireEvent.click(mapButton('Lakes'))
    await waitFor(() =>
      expect(storeSpies.sendMapVoteSelection).toHaveBeenLastCalledWith({
        maps: [{ map: 'mesopotamia', position: 'east-vs-west' }],
      }),
    )
  })

  test.each(['1v1', 'ffa'] as const)('filters position controls in %s without limiting the maps', async mode => {
    uiMockState.draftState = createWaitingDraftState({ formatId: mode })
    render(() => (
      <DraftPage matchId="match-1" autoStart={false} steamLobbyLink={null} lobbyId="lobby-1" lobbyMode={mode} />
    ))
    fireEvent.click(mapButton('Random'))
    fireEvent.click(mapButton('Lakes'))
    fireEvent.click(mapButton('Rich Riverlands'))
    await waitFor(() => expect(uiMockState.mapVoteSelectedMaps).toEqual(['random', 'lakes', 'rich-riverlands']))
    expect(screen.queryByRole('group', { name: 'Random' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Lakes' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close teammates' })).toBeNull()
    if (mode === 'ffa') {
      expect(screen.queryByRole('group', { name: 'Team spawns' })).toBeNull()
    } else {
      fireEvent.click(mapButton('East vs West'))
      expect(storeSpies.sendMapVoteSelection).toHaveBeenLastCalledWith({
        maps: [
          { map: 'random', position: 'standard' },
          { map: 'lakes', position: 'standard' },
          { map: 'rich-riverlands', position: 'east-vs-west' },
        ],
      })
    }
  })
})
