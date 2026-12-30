/** @jsxImportSource @solidjs/web */

import type { GameSettingsAgreement } from '@civup/game'
import { cleanup, fireEvent as nativeFireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createDefaultGameSettingsAgreement, hasBetaLeaderData } from '@civup/game'
import {
  createJoinEligibility,
  createLobbySnapshot,
  dragSeat,
  createWaitingDraftState,
  fireUiEvent as fireEvent,
  renderUi as render,
} from './ui-fixtures'
import { resetUiMocks, storeSpies, uiMockState } from './ui-mocks'

const { DraftSetupPage } = await import('../src/client/pages/draft-setup')
const { ScoutingContext } = await import('../src/client/client/scouting')
const { formatRating, formatRecord, formatWinRate, formatRankedRole } =
  await import('../src/client/pages/draft-setup/DraftSetupPlayersPanel')

const onLobbyStarted = vi.fn(() => {})

function renderLobby(initial: ReturnType<typeof createLobbySnapshot>) {
  let setLobby: (lobby: ReturnType<typeof createLobbySnapshot>) => void = () => {}
  const result = render(() => {
    const [lobby, updateLobby] = createSignal(initial)
    setLobby = updateLobby
    return <DraftSetupPage lobby={lobby()} />
  })
  return { ...result, setLobby }
}

async function selectDropdownOption(label: string, optionLabel: string) {
  const trigger = screen.getByRole('combobox', { name: label })
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
  fireEvent.click(trigger)
  fireEvent.click(await screen.findByRole('option', { name: optionLabel }))
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
}

function expectTextInOrder(container: HTMLElement, labels: string[]) {
  const text = container.textContent ?? ''
  let previousIndex = -1
  for (const label of labels) {
    const nextIndex = text.indexOf(label)
    expect(nextIndex).toBeGreaterThan(previousIndex)
    previousIndex = nextIndex
  }
}

function hasIconClass(container: HTMLElement, iconClass: string) {
  return Array.from(container.querySelectorAll('span')).some(element => element.className.includes(iconClass))
}

function createLobbySnapshotFromConfigPatch(
  mode: string,
  revision: number,
  patch: Record<string, unknown>,
  lobby = createLobbySnapshot({ mode, revision }),
) {
  return {
    ...lobby,
    mode,
    revision,
    minRole: patch.minRole === undefined ? lobby.minRole : (patch.minRole as typeof lobby.minRole),
    maxRole: patch.maxRole === undefined ? lobby.maxRole : (patch.maxRole as typeof lobby.maxRole),
    targetSize: typeof patch.targetSize === 'number' ? patch.targetSize : lobby.targetSize,
    draftConfig: {
      ...lobby.draftConfig,
      banTimerSeconds:
        typeof patch.banTimerSeconds === 'number' || patch.banTimerSeconds === null
          ? patch.banTimerSeconds
          : lobby.draftConfig.banTimerSeconds,
      pickTimerSeconds:
        typeof patch.pickTimerSeconds === 'number' || patch.pickTimerSeconds === null
          ? patch.pickTimerSeconds
          : lobby.draftConfig.pickTimerSeconds,
      leaderPoolSize:
        typeof patch.leaderPoolSize === 'number' || patch.leaderPoolSize === null
          ? patch.leaderPoolSize
          : lobby.draftConfig.leaderPoolSize,
      leaderDataVersion:
        patch.leaderDataVersion === 'beta' || patch.leaderDataVersion === 'live'
          ? patch.leaderDataVersion
          : lobby.draftConfig.leaderDataVersion,
      mapVoteEnabled:
        typeof patch.mapVoteEnabled === 'boolean' ? patch.mapVoteEnabled : lobby.draftConfig.mapVoteEnabled,
      banCount: typeof patch.banCount === 'number' ? patch.banCount : lobby.draftConfig.banCount,
      blindBans: typeof patch.blindBans === 'boolean' ? patch.blindBans : lobby.draftConfig.blindBans,
      blindPicks: typeof patch.blindPicks === 'boolean' ? patch.blindPicks : lobby.draftConfig.blindPicks,
      simultaneousPick:
        typeof patch.simultaneousPick === 'boolean' ? patch.simultaneousPick : lobby.draftConfig.simultaneousPick,
      permanentAlly: typeof patch.permanentAlly === 'boolean' ? patch.permanentAlly : lobby.draftConfig.permanentAlly,
      redDeath: typeof patch.redDeath === 'boolean' ? patch.redDeath : lobby.draftConfig.redDeath,
      dealOptionsSize:
        typeof patch.dealOptionsSize === 'number' || patch.dealOptionsSize === null
          ? patch.dealOptionsSize
          : lobby.draftConfig.dealOptionsSize,
      civBlitz: typeof patch.civBlitz === 'boolean' ? patch.civBlitz : lobby.draftConfig.civBlitz,
      civBlitzOptionCount:
        typeof patch.civBlitzOptionCount === 'number' || patch.civBlitzOptionCount === null
          ? patch.civBlitzOptionCount
          : lobby.draftConfig.civBlitzOptionCount,
      civBlitzExcludeBbgExpanded:
        typeof patch.civBlitzExcludeBbgExpanded === 'boolean'
          ? patch.civBlitzExcludeBbgExpanded
          : lobby.draftConfig.civBlitzExcludeBbgExpanded,
      randomDraft: typeof patch.randomDraft === 'boolean' ? patch.randomDraft : lobby.draftConfig.randomDraft,
      hiddenDraft: typeof patch.hiddenDraft === 'boolean' ? patch.hiddenDraft : lobby.draftConfig.hiddenDraft,
      duplicateFactions:
        typeof patch.duplicateFactions === 'boolean' ? patch.duplicateFactions : lobby.draftConfig.duplicateFactions,
      closed: typeof patch.closed === 'boolean' ? patch.closed : lobby.draftConfig.closed,
      matchVoice: typeof patch.matchVoice === 'boolean' ? patch.matchVoice : lobby.draftConfig.matchVoice,
    },
  }
}

function savedSettings(patch: unknown) {
  return (patch as { gameSettings?: GameSettingsAgreement }).gameSettings
}

function queryUiScaleControl() {
  return document.querySelector('[aria-label="UI Scale"]')
}

describe('DraftSetupPage UI', () => {
  beforeEach(() => {
    resetUiMocks()
    uiMockState.draftState = createWaitingDraftState()
    onLobbyStarted.mockClear()
  })

  test('workspace keeps chat under real seats, groups settings, and starts the existing draft', async () => {
    const { container } = render(() => (
      <DraftSetupPage
        presentation="workspace"
        lobby={createLobbySnapshot({
          mode: '2v2',
          targetSize: 4,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
          ],
        })}
        gameSettingsPanel={<section aria-label="Game settings slot">Settings slot</section>}
        rosterFooter={<section aria-label="Match chat slot">Chat slot</section>}
      />
    ))
    expect(screen.getByRole('heading', { name: 'Lobby' })).toBeTruthy()
    expect(queryUiScaleControl()).toBeNull()
    expect(screen.getByText('Team 1')).toBeTruthy()
    expect(screen.getByText('Team 2')).toBeTruthy()
    expect(
      container.querySelector('.draft-setup-roster')?.contains(screen.getByRole('region', { name: 'Match chat slot' })),
    ).toBe(true)
    expect(
      container
        .querySelector('.draft-setup-settings-column')
        ?.contains(screen.getByRole('region', { name: 'Game settings slot' })),
    ).toBe(true)
    expect(screen.getByText('Draft rules')).toBeTruthy()
    expect(screen.queryByText(/ready check/i)).toBeNull()
    expect(container.querySelector('.draft-setup-seat')).toBeTruthy()
    expect(container.querySelector('.draft-setup-workspace.draft-setup-shell')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start draft' }))
    await waitFor(() => expect(storeSpies.startLobbyDraft).toHaveBeenCalledWith('2v2', 'lobby-1', 'host-1'))
  })

  test('workspace shows draft rules above game settings and pairs a setting only while its partner is shown', async () => {
    const lobby = createLobbySnapshot({ mode: '2v2' })
    const { container } = render(() => (
      <DraftSetupPage
        presentation="workspace"
        lobby={lobby}
        gameSettingsPanel={<section aria-label="Game settings slot">Settings slot</section>}
      />
    ))
    expectTextInOrder(container.querySelector('.draft-setup-settings-column') as HTMLElement, [
      'Draft rules',
      'Red Death',
      'Settings slot',
    ])
    const paired = (key: string) => container.querySelector(`[data-row="${key}"]`)?.hasAttribute('data-paired')
    expect(paired('randomDraft')).toBe(true)
    expect(paired('hiddenDraft')).toBe(true)
    expect(paired('banTimer')).toBe(true)
    fireEvent.click(screen.getByRole('switch', { name: 'Hidden draft' }))
    await waitFor(() => expect(container.querySelector('[data-row="randomDraft"]')).toBeNull())
    expect(paired('hiddenDraft')).toBe(false)
  })

  test('workspace seats show supplied ranks and RP without inventing missing ratings', () => {
    render(() => (
      <DraftSetupPage
        presentation="workspace"
        lobby={createLobbySnapshot({
          mode: '2v2',
          entries: [
            {
              playerId: 'host-1',
              displayName: 'Host Player',
              avatarUrl: null,
              rankedRole: { tier: 'tier2', sourceMode: null, label: 'Captain' },
              balanceRating: { mu: 30, sigma: 3, gamesPlayed: 4, wins: 1, ratingSystem: 'rp', publicRating: 1300 },
            },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            null,
            null,
          ],
        })}
      />
    ))
    const seat = screen.getByText('Host Player').closest('[data-slot]')!
    expect(seat.textContent).toContain('Captain')
    expect(seat.textContent).toContain('1300 RP')
    expect(screen.queryByText('1000 Rating')).toBeNull()
    expect(screen.queryAllByRole('img', { name: 'Ready' })).toHaveLength(0)
  })

  test('workspace seats with scouting summaries still open player stats on hover', async () => {
    const scouting = {
      ladder: () => 'duel' as const,
      status: () => 'ready' as const,
      season: () => null,
      card: () => null,
      checked: () => true,
    }
    render(() => (
      <ScoutingContext value={scouting}>
        <DraftSetupPage
          presentation="workspace"
          lobby={createLobbySnapshot({
            mode: '2v2',
            entries: [
              {
                playerId: 'host-1',
                displayName: 'Host Player',
                avatarUrl: null,
                balanceRating: { mu: 30, sigma: 3, gamesPlayed: 4, wins: 1, ratingSystem: 'rp', publicRating: 1300 },
              },
              null,
              null,
              null,
            ],
          })}
        />
      </ScoutingContext>
    ))
    const seat = screen.getByText('Host Player').closest('[data-slot]') as HTMLElement
    expect(seat.textContent).toContain('No games')
    nativeFireEvent.pointerOver(seat)
    const stats = await screen.findByRole('dialog', { name: 'Host Player stats' })
    expect(stats.textContent).toContain('0-0')
    expect(stats.textContent).toContain('1300')
    nativeFireEvent.pointerLeave(seat.parentElement!)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Host Player stats' })).toBeNull())
  })

  test('a workspace player card opens on hover, focus and tap, one at a time, and never from the seat buttons', async () => {
    render(() => (
      <DraftSetupPage
        presentation="workspace"
        lobby={createLobbySnapshot({
          mode: '2v2',
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            null,
            null,
          ],
        })}
      />
    ))
    const seat = (name: string) => screen.getByText(name).closest('[data-slot]') as HTMLElement
    const cards = () => screen.queryAllByRole('dialog').map(card => card.getAttribute('aria-label'))
    const host = seat('Host Player')
    const second = seat('Player 2')
    const remove = within(second).getByRole('button', { name: 'Remove Player 2' })
    vi.useFakeTimers()
    try {
      const wait = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms)
        flush()
      }

      // A card closed by an earlier test would open this one without the delay.
      await wait(5000)
      nativeFireEvent.pointerOver(host)
      await wait(300)
      expect(cards()).toEqual([])
      nativeFireEvent.pointerLeave(host.parentElement!)
      await wait(1000)
      expect(cards()).toEqual([])

      nativeFireEvent.pointerOver(host)
      await wait(500)
      expect(cards()).toEqual(['Host Player stats'])
      expect(host.getAttribute('aria-expanded')).toBe('true')
      // On the way to the card the pointer crosses the next seat and its buttons.
      nativeFireEvent.pointerLeave(host.parentElement!)
      for (const target of [second, second, second, second, remove, remove, remove]) {
        nativeFireEvent.pointerMove(target)
        await wait(120)
        expect(cards()).toEqual(['Host Player stats'])
      }
      nativeFireEvent.pointerLeave(second.parentElement!)
      nativeFireEvent.pointerEnter(screen.getByRole('dialog'))
      await wait(1000)
      expect(cards()).toEqual(['Host Player stats'])
      nativeFireEvent.pointerLeave(screen.getByRole('dialog'))
      nativeFireEvent.pointerOver(second)
      await wait(199)
      expect(cards()).toEqual(['Host Player stats'])
      await wait(1)
      expect(cards()).toEqual(['Player 2 stats'])
      nativeFireEvent.keyDown(document, { key: 'Escape' })
      flush()
      expect(cards()).toEqual([])
      nativeFireEvent.pointerLeave(second.parentElement!)
      await wait(2000)

      nativeFireEvent.pointerOver(remove)
      nativeFireEvent.focusIn(remove)
      await wait(1000)
      expect(cards()).toEqual([])
      nativeFireEvent.pointerLeave(second.parentElement!)
      nativeFireEvent.focusOut(remove)
      await wait(2000)

      nativeFireEvent.focusIn(host)
      await wait(500)
      expect(cards()).toEqual(['Host Player stats'])
      nativeFireEvent.focusOut(host)
      await wait(2000)
      expect(cards()).toEqual([])

      const tap = async (element: HTMLElement) => {
        nativeFireEvent.pointerDown(element, { pointerType: 'touch' })
        nativeFireEvent.pointerUp(element, { pointerType: 'touch' })
        nativeFireEvent.click(element)
        flush()
        await wait(0)
      }
      await tap(host)
      expect(cards()).toEqual(['Host Player stats'])
      await tap(second)
      expect(cards()).toEqual(['Player 2 stats'])
      await tap(second)
      expect(cards()).toEqual([])
      await tap(remove)
      await wait(1000)
      expect(cards()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  test('a player whose stats are still loading shows no numbers until the lobby sends a rating', async () => {
    const scouting = {
      ladder: () => 'duo' as const,
      status: () => 'loading' as const,
      season: () => null,
      card: () => null,
      checked: () => false,
    }
    const lobby = (rated: boolean) =>
      createLobbySnapshot({
        mode: '2v2',
        entries: [
          { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
          {
            playerId: 'player-2',
            displayName: 'Player 2',
            avatarUrl: null,
            ...(rated && {
              balanceRating: { mu: 30, sigma: 3, gamesPlayed: 9, publicRating: 1240, seasonGames: 6, seasonWins: 4 },
            }),
          },
          null,
          null,
        ],
      })
    const [current, setCurrent] = createSignal(lobby(false))
    render(() => (
      <ScoutingContext value={scouting}>
        <DraftSetupPage presentation="workspace" lobby={current()} />
      </ScoutingContext>
    ))
    const seat = screen.getByText('Player 2').closest('[data-slot]') as HTMLElement
    nativeFireEvent.click(seat)
    const card = await screen.findByRole('dialog', { name: 'Player 2 stats' })
    expect(card.querySelector('.cu-skeleton')).not.toBeNull()
    expect(card.textContent).not.toMatch(/1000|0-0|0%|No games/)
    setCurrent(lobby(true))
    flush()
    expect(card.textContent).toContain('1240')
    expect(card.textContent).toContain('4-2')
  })

  test('only the name on a workspace seat opens the profile, while a tap shows the card', async () => {
    const lobby = createLobbySnapshot({
      mode: '2v2',
      entries: [{ playerId: 'host-1', displayName: 'Host Player', avatarUrl: null }, null, null, null],
    })
    render(() => <DraftSetupPage presentation="workspace" lobby={lobby} />)
    const link = screen.getByText('Host Player')
    expect(link.getAttribute('href')).toBe('/p/host-1')
    const click = (pointerType: string) => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'pointerType', { value: pointerType })
      let followed = false
      const router = (seen: Event) => {
        followed = !seen.defaultPrevented
        seen.preventDefault()
      }
      window.addEventListener('click', router, { once: true })
      link.dispatchEvent(event)
      flush()
      return followed
    }
    expect(click('touch')).toBe(false)
    const card = await screen.findByRole('dialog', { name: 'Host Player stats' })
    expect(within(card).getByRole('link', { name: 'Host Player' }).getAttribute('href')).toBe('/p/host-1')
    expect(click('mouse')).toBe(true)
    expect(link.tagName).toBe('A')
    expect(link.closest('[data-slot]')!.querySelectorAll('a')).toHaveLength(1)
  })

  test('an open player card closes when its player leaves or changes seats', async () => {
    const host = { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null }
    const second = { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null }
    const lobby = (entries: (typeof host | null)[]) => createLobbySnapshot({ mode: '2v2', entries })
    const [current, setCurrent] = createSignal(lobby([host, second, null, null]))
    render(() => <DraftSetupPage presentation="workspace" lobby={current()} />)
    const open = async () => {
      nativeFireEvent.click(screen.getByText('Player 2').closest('[data-slot]')!)
      await screen.findByRole('dialog', { name: 'Player 2 stats' })
    }
    await open()
    setCurrent(lobby([second, host, null, null]))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await open()
    setCurrent(lobby([null, host, null, null]))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  test('shows the host open-lobby flow with start and cancel affordances', () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          targetSize: 4,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
          ],
        })}
      />
    ))

    expect(screen.getByRole('heading', { name: 'Draft Setup' })).toBeTruthy()
    expect(screen.getByText('Players')).toBeTruthy()
    expect(screen.getByText('Config')).toBeTruthy()
    expect(queryUiScaleControl()).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start draft' }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByRole('button', { name: 'Cancel lobby' }).hasAttribute('disabled')).toBe(false)
  })

  test('shows lobby access as an open-by-default config switch', async () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          targetSize: 4,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
          ],
        })}
      />
    ))

    const configCard = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement
    const accessSwitch = screen.getByRole('switch', { name: 'Public lobby' })

    expectTextInOrder(configCard, ['Public lobby', 'Map Vote'])
    expect(accessSwitch.getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByRole('button', { name: 'Close Lobby' })).toBeNull()

    fireEvent.click(accessSwitch)

    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([mode, lobbyId, userId, patch]) =>
            mode === '2v2' && lobbyId === 'lobby-1' && userId === 'host-1' && patch.closed === true,
        ),
      ).toBe(true),
    )

    cleanup()
    storeSpies.updateLobbyConfig.mockClear()

    const closedLobby = createLobbySnapshot()
    render(() => (
      <DraftSetupPage
        lobby={{
          ...closedLobby,
          draftConfig: { ...closedLobby.draftConfig, closed: true },
        }}
      />
    ))

    const closedSwitch = screen.getByRole('switch', { name: 'Private lobby' })
    const closedTrack = closedSwitch.querySelector('div') as HTMLElement

    expect(closedSwitch.getAttribute('aria-checked')).toBe('false')
    expect(closedTrack.className).toContain('bg-[#a78bfa]/18')

    fireEvent.click(closedSwitch)

    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([mode, lobbyId, userId, patch]) =>
            mode === 'ffa' && lobbyId === 'lobby-1' && userId === 'host-1' && patch.closed === false,
        ),
      ).toBe(true),
    )
  })

  test('shows voice channels after lobby access as a switch that stays off until the host turns it on', async () => {
    render(() => <DraftSetupPage lobby={createLobbySnapshot({ mode: '2v2', targetSize: 4 })} />)

    const configCard = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement
    const voiceSwitch = screen.getByRole('switch', { name: 'Voice Channels' })
    expectTextInOrder(configCard, ['Public lobby', 'Voice Channels', 'Map Vote'])
    expect(voiceSwitch.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(voiceSwitch)
    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([mode, lobbyId, userId, patch]) =>
            mode === '2v2' && lobbyId === 'lobby-1' && userId === 'host-1' && patch.matchVoice === true,
        ),
      ).toBe(true),
    )

    cleanup()
    storeSpies.updateLobbyConfig.mockClear()
    const lobby = createLobbySnapshot()
    render(() => <DraftSetupPage lobby={{ ...lobby, draftConfig: { ...lobby.draftConfig, matchVoice: true } }} />)
    const onSwitch = screen.getByRole('switch', { name: 'Voice Channels' })
    expect(onSwitch.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(onSwitch)
    await waitFor(() =>
      expect(storeSpies.updateLobbyConfig.mock.calls.some(([, , , patch]) => patch.matchVoice === false)).toBe(true),
    )
  })

  test('lets the host switch a lobby between Ranked and Unranked through its game settings', async () => {
    render(() => <DraftSetupPage lobby={createLobbySnapshot({ mode: '2v2', targetSize: 4 })} />)

    const configCard = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement
    const matchType = within(screen.getByRole('group', { name: 'Match type' }))
    expectTextInOrder(configCard, ['Public lobby', 'Voice Channels', 'RankedUnranked', 'Map Vote'])
    expect(configCard.textContent).not.toContain('Match type')
    expect(matchType.getByRole('button', { name: 'Ranked' }).getAttribute('aria-pressed')).toBe('true')
    expect(matchType.getByRole('button', { name: 'Unranked' }).getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(matchType.getByRole('button', { name: 'Unranked' }))
    await waitFor(() =>
      expect(matchType.getByRole('button', { name: 'Unranked' }).getAttribute('aria-pressed')).toBe('true'),
    )
    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([mode, , , patch]) =>
            mode === '2v2' &&
            !Object.hasOwn(patch, 'ranked') &&
            savedSettings(patch)?.playType === 'normal' &&
            savedSettings(patch)?.revision === 1,
        ),
      ).toBe(true),
    )

    cleanup()
    storeSpies.updateLobbyConfig.mockClear()
    const lobby = createLobbySnapshot()
    const unranked = { ...createDefaultGameSettingsAgreement({ playType: 'normal' }), revision: 3 }
    render(() => <DraftSetupPage lobby={{ ...lobby, draftConfig: { ...lobby.draftConfig, gameSettings: unranked } }} />)
    const unrankedTabs = within(screen.getByRole('group', { name: 'Match type' }))
    expect(unrankedTabs.getByRole('button', { name: 'Unranked' }).getAttribute('aria-pressed')).toBe('true')
    expect(unrankedTabs.getByRole('button', { name: 'Ranked' }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(unrankedTabs.getByRole('button', { name: 'Ranked' }))
    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([, , , patch]) =>
            savedSettings(patch)?.playType === 'ranked' &&
            savedSettings(patch)?.revision === 4 &&
            JSON.stringify(savedSettings(patch)?.values) === JSON.stringify(unranked.values),
        ),
      ).toBe(true),
    )
  })

  test('hides the match type choice for tournament lobbies and shows Unranked between seasons', () => {
    const lobby = createLobbySnapshot()
    render(() => (
      <DraftSetupPage
        lobby={{
          ...lobby,
          tournament: {
            id: 'event',
            name: 'Test Cup',
            rematchPolicy: 'allow',
            rematchWarning: null,
            configLocked: true,
          },
        }}
      />
    ))
    expect(screen.queryByRole('group', { name: 'Match type' })).toBeNull()
    const tournamentConfig = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement
    expect(tournamentConfig.textContent).not.toContain('Ranked')
    expectTextInOrder(tournamentConfig, ['Public lobby', 'Voice Channels', 'Ban Timer'])

    cleanup()
    const unranked = createDefaultGameSettingsAgreement({ playType: 'normal' })
    render(() => (
      <DraftSetupPage
        lobby={{ ...lobby, rankedAvailable: false, draftConfig: { ...lobby.draftConfig, gameSettings: unranked } }}
      />
    ))
    const configCard = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement
    expect(screen.queryByRole('group', { name: 'Match type' })).toBeNull()
    expect(configCard.textContent).not.toContain('Match type')
    expect(configCard.textContent).toContain('Unranked')
  })

  test('does not show a manual first-pick control in 1v1 lobbies', () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '1v1',
          targetSize: 2,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
          ],
        })}
      />
    ))

    expect(screen.queryByRole('button', { name: 'Randomize First Pick' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Shuffle teams' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Start draft' })).toBeTruthy()
  })

  test('uses a constrained desktop shell so the action row stays in view', () => {
    const { container } = render(() => <DraftSetupPage lobby={createLobbySnapshot({ mode: '2v2' })} />)

    const shell = container.firstElementChild as HTMLElement
    const content = shell.querySelector('.mx-auto') as HTMLElement
    const grid = content.querySelector('.grid') as HTMLElement
    const actions = content.lastElementChild as HTMLElement
    const playersCard = screen.getByText('Players').closest('.bg-bg-subtle') as HTMLElement
    const configCard = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement

    expect(shell.className).toContain('flex')
    expect(shell.className).toContain('flex-col')
    expect(shell.className).toContain('draft-setup-shell')
    expect(shell.className).toContain('lg:h-[var(--civup-scaled-viewport-height,100dvh)]')
    expect(shell.className).toContain('lg:min-h-0')
    expect(content.className).toContain('flex-1')
    expect(content.className).toContain('min-h-0')
    expect(content.className).toContain('lg:overflow-hidden')
    expect(content.className.includes('lg:h-dvh')).toBe(false)
    expect(grid.className.includes('lg:flex-1')).toBe(false)
    expect(grid.className).toContain('lg:min-h-0')
    expect(grid.className).toContain('lg:overflow-hidden')
    expect(grid.className).toContain('lg:max-h-[432px]')
    expect(actions.className).toContain('lg:mt-auto')
    expect(playersCard.className).toContain('lg:h-full')
    expect(configCard.className).toContain('lg:h-full')
  })

  test('shows host not-ready team lobby state when more players are required', () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          minPlayers: 4,
          targetSize: 4,
          entries: [{ playerId: 'host-1', displayName: 'Host Player', avatarUrl: null }, null, null, null],
        })}
      />
    ))

    expect(screen.getByText('Team A')).toBeTruthy()
    expect(screen.getByText('Team B')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start draft' }).hasAttribute('disabled')).toBe(true)
  })

  test('shows the last used arrange action with the matching icon', () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          lastArrange: { strategy: 'shuffle-teams', at: 123 },
        })}
      />
    ))

    const shuffleIndicator = screen.getByLabelText('Last used: Teams shuffled') as HTMLElement
    expect(shuffleIndicator).toBeTruthy()
    expect(shuffleIndicator.getAttribute('aria-label')).toBe('Last used: Teams shuffled')
    expect(shuffleIndicator.textContent).toBe('Teams shuffled')
    expect(hasIconClass(shuffleIndicator, 'i-ph:arrows-clockwise-bold')).toBe(true)

    cleanup()
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          lastArrange: { strategy: 'balance', at: 124 },
        })}
      />
    ))

    const balanceIndicator = screen.getByLabelText('Last used: Teams balanced') as HTMLElement
    expect(balanceIndicator).toBeTruthy()
    expect(balanceIndicator.getAttribute('aria-label')).toBe('Last used: Teams balanced')
    expect(balanceIndicator.textContent).toBe('Teams balanced')
    expect(hasIconClass(balanceIndicator, 'i-ph:scales-bold')).toBe(true)
  })

  test('shows a joined player waiting for the host and able to leave the lobby', () => {
    uiMockState.userId = 'player-2'
    uiMockState.displayName = 'Player 2'
    uiMockState.draftHostId = 'host-1'

    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)

    expect(screen.getByText('Waiting for host')).toBeTruthy()
    expect(screen.getByText('Leave lobby').closest('button')).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Join lobby' })).toBeNull()
  })

  test('shows spectator join-pending and blocked-join states', () => {
    uiMockState.userId = 'spectator-1'
    uiMockState.displayName = 'Spectator'

    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot()}
        showJoinPending
        joinEligibility={createJoinEligibility({ pendingSlot: 2 })}
      />
    ))

    const pendingJoinButton = screen.getByRole('button', { name: 'Join lobby' })
    expect(pendingJoinButton.hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('Joining lobby...')).toBeTruthy()

    cleanup()
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot()}
        joinEligibility={createJoinEligibility({
          canJoin: false,
          blockedReason: 'You are already in another open lobby.',
          pendingSlot: null,
        })}
      />
    ))

    const blockedJoinButton = screen.getByRole('button', { name: 'Join lobby' })
    expect(blockedJoinButton.hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('You are already in another open lobby.')).toBeTruthy()
    expect(screen.getByText('Spectating')).toBeTruthy()
  })

  test('shows a spectator who can join or leave through lobby affordances', () => {
    uiMockState.userId = 'spectator-1'
    uiMockState.displayName = 'Spectator'

    render(() => <DraftSetupPage lobby={createLobbySnapshot()} joinEligibility={createJoinEligibility()} />)

    expect(screen.getByRole('button', { name: 'Join lobby' }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByText('Spectating')).toBeTruthy()
  })

  test('renders the mini setup shell for compact future page flows', () => {
    uiMockState.isMiniView = true

    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)

    expect(screen.getByText('Draft Setup')).toBeTruthy()
    expect(screen.getByText('2/4')).toBeTruthy()
  })

  test('lets the host update real config toggles and numeric fields in a 2v2 lobby', async () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          targetSize: 4,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
          ],
        })}
      />
    ))

    fireEvent.click(screen.getByRole('button', { name: 'Ban Draft' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Random draft' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Duplicate leaders' }))

    const leadersInput = screen.getByRole('spinbutton', { name: 'Leaders' })
    fireEvent.input(leadersInput, { target: { value: '12' } })
    fireEvent.blur(leadersInput)

    const banInput = screen.getByRole('spinbutton', { name: 'Ban Timer (minutes)' })
    fireEvent.input(banInput, { target: { value: '2' } })
    fireEvent.blur(banInput)

    const pickInput = screen.getByRole('spinbutton', { name: 'Pick Timer (minutes)' })
    fireEvent.input(pickInput, { target: { value: '3' } })
    fireEvent.blur(pickInput)

    await waitFor(() =>
      expect(storeSpies.updateLobbyConfig.mock.calls.some(([, , , patch]) => patch.pickTimerSeconds === 180)).toBe(
        true,
      ),
    )

    const patches = storeSpies.updateLobbyConfig.mock.calls.map(call => call[3] as Record<string, unknown>)
    expect(patches.some(patch => patch.blindBans === false)).toBe(true)
    expect(patches.some(patch => patch.randomDraft === true)).toBe(true)
    expect(patches.some(patch => patch.duplicateFactions === true)).toBe(true)
    expect(patches.some(patch => patch.leaderPoolSize === 12)).toBe(true)
    expect(patches.some(patch => patch.banTimerSeconds === 120)).toBe(true)
    expect(patches.some(patch => patch.pickTimerSeconds === 180)).toBe(true)

    cleanup()
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)

    fireEvent.click(screen.getByRole('switch', { name: 'Red Death' }))

    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([, , , patch]) => (patch as Record<string, unknown>).redDeath === true && patch.targetSize === 10,
        ),
      ).toBe(true),
    )
  })

  test('hides invalid ban and pick config while hidden draft is on', () => {
    const hiddenLobby = createLobbySnapshot({
      draftConfig: {
        ...createLobbySnapshot().draftConfig,
        hiddenDraft: true,
      },
    })

    render(() => <DraftSetupPage lobby={hiddenLobby} />)

    expect(screen.getByRole('switch', { name: 'Hidden draft' })).toBeTruthy()
    expect(screen.getByText('Map Vote')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Ban Blind' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ban Draft' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Pick Blind' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Pick Draft' })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: 'Leaders' })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: 'Ban Timer (minutes)' })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: 'Pick Timer (minutes)' })).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Random draft' })).toBeNull()

    cleanup()
    uiMockState.userId = 'player-2'
    uiMockState.displayName = 'Player 2'

    render(() => <DraftSetupPage lobby={hiddenLobby} />)

    const configCard = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement
    expect(configCard.textContent).toContain('Hidden draft')
    expect(configCard.textContent).toContain('Map Vote')
    expect(configCard.textContent).not.toContain('Ban Timer')
    expect(configCard.textContent).not.toContain('Pick Timer')
    expect(configCard.textContent).not.toContain('Random draft')
    expect(configCard.textContent).not.toContain('Leaders')
  })

  test.runIf(hasBetaLeaderData)('saves the BBG Beta switch and hides it in Red Death', async () => {
    const lobby = createLobbySnapshot()
    const { setLobby } = renderLobby(lobby)
    const toggle = screen.getByRole('switch', { name: 'BBG Beta' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    await waitFor(() => expect(storeSpies.updateLobbyConfig.mock.calls.at(-1)?.[3].leaderDataVersion).toBe('beta'))
    setLobby({ ...lobby, revision: 3, draftConfig: { ...lobby.draftConfig, redDeath: true } })
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'BBG Beta' })).toBeNull())
  })

  test('renders CivBlitz setup options without the BBG Beta row', async () => {
    const lobby = createLobbySnapshot({ mode: '2v2', targetSize: 4 })
    render(() => (
      <DraftSetupPage
        lobby={{
          ...lobby,
          draftConfig: { ...lobby.draftConfig, civBlitz: true },
        }}
      />
    ))

    const configCard = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement
    const civBlitzSwitch = screen.getByRole('switch', { name: 'CivBlitz' })
    const bbgExpandedSwitch = screen.getByRole('switch', { name: 'BBG Expanded' })
    const bbgExpandedLabel = screen.getByText('BBG Expanded')
    const civBlitzTrack = civBlitzSwitch.querySelector('div') as HTMLElement
    const bbgExpandedTrack = bbgExpandedSwitch.querySelector('div') as HTMLElement

    expect(screen.getByText('CivBlitz 2v2')).toBeTruthy()
    expect(screen.queryByRole('switch', { name: 'BBG Beta' })).toBeNull()
    expectTextInOrder(configCard, ['Map Vote', 'BBG Expanded', 'Game Mode'])
    expectTextInOrder(configCard, ['CivBlitz', 'Red Death'])
    expect(civBlitzSwitch.getAttribute('aria-checked')).toBe('true')
    expect(bbgExpandedSwitch.getAttribute('aria-checked')).toBe('false')
    expect(civBlitzTrack.className).toContain('bg-cyan-300/18')
    expect(bbgExpandedLabel.className).not.toContain('cyan')
    expect(bbgExpandedTrack.className).not.toContain('cyan')

    fireEvent.click(bbgExpandedSwitch)

    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([, , , patch]) => (patch as Record<string, unknown>).civBlitzExcludeBbgExpanded === false,
        ),
      ).toBe(true),
    )
  })

  test('shows the chosen bans while saving and omits the ban controls at zero', async () => {
    const initial = createLobbySnapshot({ mode: '2v2', targetSize: 4 })
    let finish = () => {}
    const saving = new Promise<void>(resolve => {
      finish = resolve
    })
    storeSpies.updateLobbyConfig.mockImplementation(async (mode, _id, _userId, patch) => {
      await saving
      return { ok: true, lobby: createLobbySnapshotFromConfigPatch(mode, 2, patch, initial) }
    })
    renderLobby(initial)
    const bans = () => screen.getByRole('combobox', { name: 'Bans' })
    expect(bans().textContent).toBe('3')
    await selectDropdownOption('Bans', '0')
    expect(bans().textContent).toBe('0')
    expect(screen.queryByRole('spinbutton', { name: 'Ban Timer (minutes)' })).toBeNull()
    await selectDropdownOption('Bans', '5')
    expect(bans().textContent).toBe('5')
    expect(screen.getByRole('spinbutton', { name: 'Ban Timer (minutes)' })).toBeTruthy()
    finish()
    await waitFor(() =>
      expect(storeSpies.updateLobbyConfig.mock.calls.at(-1)?.[3]).toMatchObject({ banCount: 5, leaderPoolSize: 14 }),
    )
  })

  test('shows two bans for an FFA lobby without a ban count and three for 1v1', () => {
    const view = renderLobby(createLobbySnapshot({ mode: 'ffa', targetSize: 8 }))
    expect(screen.getByRole('combobox', { name: 'Bans' }).textContent).toBe('2')
    view.unmount()
    renderLobby(createLobbySnapshot({ mode: '1v1', targetSize: 2 }))
    expect(screen.getByRole('combobox', { name: 'Bans' }).textContent).toBe('3')
  })

  test('queues overlapping optimistic config saves with the latest switch state', async () => {
    let resolveFirstSave: () => void = () => {}
    const firstSave = new Promise<void>(resolve => {
      resolveFirstSave = resolve
    })
    let callIndex = 0
    let savedLobby = createLobbySnapshot({ mode: '2v2' })

    storeSpies.updateLobbyConfig.mockImplementation(async (mode, _lobbyId, _userId, patch) => {
      callIndex += 1
      if (callIndex === 1) await firstSave
      savedLobby = createLobbySnapshotFromConfigPatch(mode, callIndex + 1, patch, savedLobby)
      return { ok: true, lobby: savedLobby }
    })

    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          targetSize: 4,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
          ],
        })}
      />
    ))

    fireEvent.click(screen.getByRole('button', { name: 'Ban Draft' }))
    await waitFor(() => expect(storeSpies.updateLobbyConfig.mock.calls.length).toBe(1))

    const randomDraftSwitch = screen.getByRole('switch', { name: 'Random draft' })
    expect(randomDraftSwitch.hasAttribute('disabled')).toBe(false)

    fireEvent.click(randomDraftSwitch)
    await Promise.resolve()

    expect(storeSpies.updateLobbyConfig.mock.calls.length).toBe(1)

    resolveFirstSave()

    await waitFor(() => expect(storeSpies.updateLobbyConfig.mock.calls.length).toBe(2))

    const patches = storeSpies.updateLobbyConfig.mock.calls.map(call => call[3] as Record<string, unknown>)
    const firstPatch = patches[0]!
    const secondPatch = patches[1]!
    expect(firstPatch.blindBans).toBe(false)
    expect(secondPatch.randomDraft).toBe(true)
    await waitFor(() => expect(savedLobby.draftConfig.blindBans).toBe(false))
    expect(randomDraftSwitch.hasAttribute('disabled')).toBe(false)
  })

  test('keeps rapid changes to the same switch enabled and sends only the final queued value', async () => {
    let finishFirstSave = () => {}
    let finishLastSave = () => {}
    const firstSave = new Promise<void>(resolve => {
      finishFirstSave = resolve
    })
    const lastSave = new Promise<void>(resolve => {
      finishLastSave = resolve
    })
    const initial = createLobbySnapshot({ mode: '2v2' })
    let savedLobby = initial
    storeSpies.updateLobbyConfig.mockImplementation(async (mode, _lobbyId, _userId, patch) => {
      await (savedLobby === initial ? firstSave : lastSave)
      savedLobby = createLobbySnapshotFromConfigPatch(mode, savedLobby.revision + 1, patch, savedLobby)
      return { ok: true, lobby: savedLobby }
    })
    const { setLobby } = renderLobby(initial)

    const random = screen.getByRole('switch', { name: 'Random draft' })
    fireEvent.click(random)
    await waitFor(() => expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(1))
    expect(random).toHaveAttribute('aria-checked', 'true')

    for (const value of ['false', 'true', 'false']) {
      expect(random).toBeEnabled()
      fireEvent.click(random)
      expect(random).toHaveAttribute('aria-checked', value)
    }
    expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(1)

    finishFirstSave()
    await waitFor(() => expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(2))
    expect(random).toHaveAttribute('aria-checked', 'false')
    const olderSnapshot = savedLobby
    finishLastSave()
    await waitFor(() => expect(savedLobby.draftConfig.randomDraft).toBe(false))
    setLobby(olderSnapshot)
    flush()
    expect(random).toHaveAttribute('aria-checked', 'false')
    expect(storeSpies.updateLobbyConfig.mock.calls.map(([, , , patch]) => patch.randomDraft)).toEqual([true, false])
  })

  test('accepts newer dropdown and numeric edits while a game mode change saves', async () => {
    let finishModeChange = () => {}
    const savingMode = new Promise<void>(resolve => {
      finishModeChange = resolve
    })
    let savedLobby = createLobbySnapshot({ mode: '2v2' })
    storeSpies.fetchLobbyRankedRoles.mockResolvedValue({
      options: [
        { tier: 'bronze', rank: 1, roleId: 'bronze', label: 'Bronze', color: '#cd7f32' },
        { tier: 'gold', rank: 2, roleId: 'gold', label: 'Gold', color: '#facc15' },
      ],
    })
    storeSpies.updateLobbyMode.mockImplementation(async (_mode, _id, _userId, nextMode) => {
      await savingMode
      savedLobby = { ...savedLobby, revision: savedLobby.revision + 1, mode: nextMode }
      return { ok: true, lobby: savedLobby }
    })
    storeSpies.updateLobbyConfig.mockImplementation(async (mode, _id, _userId, patch) => {
      savedLobby = createLobbySnapshotFromConfigPatch(mode, savedLobby.revision + 1, patch, savedLobby)
      return { ok: true, lobby: savedLobby }
    })
    renderLobby(savedLobby)

    await selectDropdownOption('Game Mode', '3v3')
    await waitFor(() => expect(storeSpies.updateLobbyMode).toHaveBeenCalledTimes(1))
    const mode = screen.getByRole('combobox', { name: 'Game Mode' })
    expect(mode).toHaveTextContent('3v3')
    expect(mode).toBeEnabled()
    await selectDropdownOption('Game Mode', '4v4')
    expect(mode).toHaveTextContent('4v4')

    const rank = screen.getByRole('combobox', { name: 'Minimum matchmaking rank' })
    expect(rank).toBeEnabled()
    await selectDropdownOption('Minimum matchmaking rank', 'Bronze')
    expect(rank).toHaveTextContent('Bronze')
    await selectDropdownOption('Minimum matchmaking rank', 'Gold')
    expect(rank).toHaveTextContent('Gold')

    const timer = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Ban Timer (minutes)' })
    for (const value of ['2', '2.5']) {
      expect(timer).toBeEnabled()
      fireEvent.focus(timer)
      fireEvent.input(timer, { target: { value } })
      fireEvent.blur(timer)
      await Promise.resolve()
      expect(timer.value).toBe(value)
    }

    finishModeChange()
    await waitFor(() => expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(1))
    expect(storeSpies.updateLobbyMode.mock.calls.map(([from, , , to]) => [from, to])).toEqual([
      ['2v2', '3v3'],
      ['3v3', '4v4'],
    ])
    expect(savedLobby.mode).toBe('4v4')
    expect(savedLobby.minRole).toBe('gold')
    expect(savedLobby.draftConfig.banTimerSeconds).toBe(150)
  })

  test('holds Repeat draft through partial and intermediate snapshots during saves', async () => {
    const initial = createLobbySnapshot({ mode: '2v2', repeatDraft: { kind: 'complete', matchId: 'earlier-match' } })
    const { setLobby } = renderLobby(initial)
    let finishSave = () => {}
    const saving = new Promise<void>(resolve => {
      finishSave = resolve
    })
    storeSpies.updateLobbyConfig.mockImplementation(async (mode, _id, _userId, patch) => {
      await saving
      return { ok: true, lobby: createLobbySnapshotFromConfigPatch(mode, 4, patch) }
    })

    const repeat = screen.getByRole('button', { name: 'Repeat draft' })
    expect(repeat).toBeEnabled()
    fireEvent.click(screen.getByRole('switch', { name: 'Random draft' }))
    await waitFor(() => expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(1))
    // A settings save never disables Repeat draft; clicking it would wait for the save.
    expect(repeat).toBeEnabled()

    setLobby({ ...initial, revision: 2, repeatDraft: undefined })
    flush()
    expect(screen.getByRole('button', { name: 'Repeat draft' })).toBe(repeat)
    setLobby({ ...initial, revision: 3, repeatDraft: null })
    flush()
    expect(screen.getByRole('button', { name: 'Repeat draft' })).toBe(repeat)

    setLobby({ ...initial, revision: 4, repeatDraft: null })
    flush()
    setLobby({ ...initial, revision: 4, repeatDraft: undefined })
    flush()
    expect(screen.getByRole('button', { name: 'Repeat draft' })).toBe(repeat)

    finishSave()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Repeat draft' })).toBeNull())
  })

  test('reverts a rejected optimistic switch and shows the save error', async () => {
    let rejectSave = () => {}
    const saving = new Promise<void>(resolve => {
      rejectSave = resolve
    })
    storeSpies.updateLobbyConfig.mockImplementation(async () => {
      await saving
      return { ok: false, error: 'Someone else changed the lobby at the same time. Check the lobby and try again.' }
    })
    renderLobby(createLobbySnapshot({ mode: '2v2' }))
    const random = screen.getByRole('switch', { name: 'Random draft' })
    fireEvent.click(random)
    expect(random).toHaveAttribute('aria-checked', 'true')
    expect(random).toBeEnabled()

    rejectSave()
    await screen.findByText('Someone else changed the lobby at the same time. Check the lobby and try again.')
    expect(random).toHaveAttribute('aria-checked', 'false')
    expect(random).toBeEnabled()
  })

  test('saves input normalized in the blur event without a synchronous flush', async () => {
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)
    const banInput = screen.getByRole('spinbutton', { name: 'Ban Timer (minutes)' }) as HTMLInputElement

    nativeFireEvent.focus(banInput)
    nativeFireEvent.input(banInput, { target: { value: '999' } })
    nativeFireEvent.blur(banInput)

    await waitFor(() => expect(storeSpies.updateLobbyConfig).toHaveBeenCalled())
    expect(storeSpies.updateLobbyConfig.mock.calls[0]![3].banTimerSeconds).toBe(1800)
  })

  test('keeps a valid roles request pending across newer snapshots of the same lobby', async () => {
    let resolveRoles: (value: Awaited<ReturnType<typeof storeSpies.fetchLobbyRankedRoles>>) => void = () => {}
    storeSpies.fetchLobbyRankedRoles.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRoles = resolve
        }),
    )
    const { setLobby } = renderLobby(createLobbySnapshot({ minRole: 'gold' }))
    await waitFor(() => expect(storeSpies.fetchLobbyRankedRoles).toHaveBeenCalledTimes(1))

    setLobby(createLobbySnapshot({ revision: 2, minRole: 'gold' }))
    flush()
    resolveRoles({
      options: [{ tier: 'gold', rank: 2, roleId: 'gold', label: 'Current lobby rank', color: '#facc15' }],
    })

    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Minimum matchmaking rank' }).textContent).toContain(
        'Current lobby rank',
      ),
    )
    expect(storeSpies.fetchLobbyRankedRoles).toHaveBeenCalledTimes(1)
  })

  test('ignores roles and test-player responses from a previous lobby', async () => {
    let resolveRoles: (value: Awaited<ReturnType<typeof storeSpies.fetchLobbyRankedRoles>>) => void = () => {}
    let resolveAvailability: (value: boolean) => void = () => {}
    storeSpies.fetchLobbyRankedRoles
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveRoles = resolve
          }),
      )
      .mockResolvedValue({
        options: [{ tier: 'gold', rank: 2, roleId: 'gold', label: 'New lobby rank', color: '#facc15' }],
      })
    storeSpies.canFillLobbyWithTestPlayers
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveAvailability = resolve
          }),
      )
      .mockResolvedValue(false)
    const { setLobby } = renderLobby(createLobbySnapshot({ minRole: 'gold' }))
    await waitFor(() => expect(storeSpies.fetchLobbyRankedRoles).toHaveBeenCalledTimes(1))

    setLobby(createLobbySnapshot({ id: 'lobby-2', minRole: 'gold' }))
    flush()
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Minimum matchmaking rank' }).textContent).toContain(
        'New lobby rank',
      ),
    )
    resolveRoles({ options: [{ tier: 'gold', rank: 2, roleId: 'gold', label: 'Old lobby rank', color: '#facc15' }] })
    resolveAvailability(true)
    await Promise.all([
      storeSpies.fetchLobbyRankedRoles.mock.results[0]!.value,
      storeSpies.canFillLobbyWithTestPlayers.mock.results[0]!.value,
    ])
    flush()

    expect(screen.getByRole('combobox', { name: 'Minimum matchmaking rank' }).textContent).toContain('New lobby rank')
    expect(screen.queryByText('Old lobby rank')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Fill with test players' })).toBeNull()
  })

  test('does not replace a newer config snapshot with an older save response', async () => {
    let resolveSave = () => {}
    const save = new Promise<void>(resolve => {
      resolveSave = resolve
    })
    storeSpies.updateLobbyConfig.mockImplementation(async (mode, _lobbyId, _userId, patch) => {
      await save
      return { ok: true, lobby: createLobbySnapshotFromConfigPatch(mode, 2, { ...patch, banTimerSeconds: 120 }) }
    })
    const initial = createLobbySnapshot({ mode: '2v2' })
    const { setLobby } = renderLobby(initial)
    fireEvent.click(screen.getByRole('button', { name: 'Ban Draft' }))
    await waitFor(() => expect(storeSpies.updateLobbyConfig).toHaveBeenCalledTimes(1))

    setLobby({ ...initial, revision: 5, draftConfig: { ...initial.draftConfig, blindBans: false } })
    flush()
    resolveSave()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ban Draft' }).hasAttribute('disabled')).toBe(false))

    expect((screen.getByRole('spinbutton', { name: 'Ban Timer (minutes)' }) as HTMLInputElement).value).toBe('1')
  })

  test('keeps a refocused timer input active when an older blur save finishes', async () => {
    let resolveSave: () => void = () => {}
    const save = new Promise<void>(resolve => {
      resolveSave = resolve
    })

    storeSpies.updateLobbyConfig.mockImplementation(async (mode, _lobbyId, _userId, patch) => {
      await save
      return { ok: true, lobby: createLobbySnapshotFromConfigPatch(mode, 2, patch) }
    })

    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)

    const banInput = screen.getByRole('spinbutton', { name: 'Ban Timer (minutes)' }) as HTMLInputElement

    banInput.focus()
    fireEvent.focus(banInput)
    fireEvent.input(banInput, { target: { value: '2' } })
    banInput.blur()

    await waitFor(() => expect(storeSpies.updateLobbyConfig.mock.calls.length).toBe(1))

    banInput.focus()
    fireEvent.focus(banInput)
    fireEvent.input(banInput, { target: { value: '2.5' } })

    resolveSave()

    await waitFor(() => expect((document.activeElement as HTMLInputElement | null)?.value).toBe('2.5'))
    expect(document.activeElement).toBe(banInput)
  })

  test('covers the host 2v2 extra-team toggle flow', async () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          targetSize: 4,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
          ],
        })}
      />
    ))

    fireEvent.click(screen.getByRole('button', { name: 'Add two extra teams' }))

    await waitFor(() =>
      expect(storeSpies.updateLobbyConfig.mock.calls.some(([, , , patch]) => patch.targetSize === 8)).toBe(true),
    )
  })

  test('covers the host FFA extra-seat toggle flow', async () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: 'ffa',
          targetSize: 8,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            null,
            null,
            null,
            null,
            null,
            null,
          ],
        })}
      />
    ))

    fireEvent.click(screen.getByRole('button', { name: 'Add more seats' }))

    await waitFor(() =>
      expect(storeSpies.updateLobbyConfig.mock.calls.some(([, , , patch]) => patch.targetSize === 12)).toBe(true),
    )
  })

  test('covers ranked host dropdown flows with fetched matchmaking roles', async () => {
    uiMockState.fetchLobbyRankedRolesResult = {
      options: [
        { tier: 'bronze', rank: 1, roleId: 'bronze', label: 'Bronze', color: '#cd7f32' },
        { tier: 'gold', rank: 2, roleId: 'gold', label: 'Gold', color: '#facc15' },
        { tier: 'platinum', rank: 3, roleId: 'platinum', label: 'Platinum', color: '#67e8f9' },
      ],
    }

    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)

    await selectDropdownOption('Game Mode', '3v3')
    await waitFor(() => expect(storeSpies.updateLobbyMode).toHaveBeenCalledWith('ffa', 'lobby-1', 'host-1', '3v3'))

    cleanup()
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot()}
        prefetchedRankedRoleOptions={uiMockState.fetchLobbyRankedRolesResult?.options ?? []}
      />
    ))

    await selectDropdownOption('Minimum matchmaking rank', 'Gold')
    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([, , , patch]) => patch.minRole === 'gold' && patch.maxRole === null,
        ),
      ).toBe(true),
    )
    await waitFor(() => expect(storeSpies.fetchLobbyRankedRoles).toHaveBeenCalledWith('ffa', 'lobby-1'))
    expect(screen.getAllByText('Gold').length).toBeGreaterThan(0)

    cleanup()
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot()}
        prefetchedRankedRoleOptions={uiMockState.fetchLobbyRankedRolesResult?.options ?? []}
      />
    ))

    await selectDropdownOption('Maximum matchmaking rank', 'Bronze')
    await waitFor(() =>
      expect(
        storeSpies.updateLobbyConfig.mock.calls.some(
          ([, , , patch]) => patch.minRole === null && patch.maxRole === 'bronze',
        ),
      ).toBe(true),
    )
  })

  test('shows fill-test-players availability and action feedback for hosts', async () => {
    uiMockState.canFillLobbyWithTestPlayersResult = true
    uiMockState.fillLobbyWithTestPlayersResult = { ok: true, addedCount: 2 }

    render(() => <DraftSetupPage lobby={createLobbySnapshot()} prefetchedFillTestPlayersAvailable />)

    const fillButton = await screen.findByRole('button', { name: 'Fill test players' })
    fireEvent.click(fillButton)

    await waitFor(() => expect(storeSpies.fillLobbyWithTestPlayers).toHaveBeenCalledWith('ffa', 'lobby-1', 'host-1'))
  })

  test.each(['spectator', 'player-2'])('previews open seats locally and restores the headers for %s', viewer => {
    uiMockState.userId = viewer
    const lobby = createLobbySnapshot({
      mode: '2v2',
      placement: {
        policy: 'placement-v1',
        startsAt: Date.now(),
        statesByPlayerId: {},
        modeStatesByPlayerId: {},
        viewerIncluded: true,
      },
    })
    lobby.entries[2] = { playerId: 'opponent', displayName: 'Opponent', avatarUrl: null }
    const { container } = render(() => <DraftSetupPage lobby={lobby} />)
    const seat = container.querySelector<HTMLElement>('[data-slot="3"]')!
    const header = () => container.querySelector('div[aria-label*="%"]')!.textContent
    const before = header()
    fireEvent.pointerEnter(seat, { pointerType: 'touch' })
    expect(header()).toBe(before)
    fireEvent.pointerEnter(seat, { pointerType: 'mouse' })
    expect(header()).toMatch(/[%)]-/)
    fireEvent.pointerLeave(seat)
    expect(header()).toBe(before)
    const join = seat.querySelector('button')!
    join.focus()
    flush()
    expect(header()).toMatch(/[%)]-/)
    join.blur()
    flush()
    expect(header()).toBe(before)
    expect(storeSpies.placeLobbySlot).not.toHaveBeenCalled()
  })

  test('keeps the viewer’s Placement ratings when the leave response follows the socket update', async () => {
    uiMockState.userId = 'player-2'
    const veteran = { m: 1, v: 0.4, k: 30, e: 30, last: 0 }
    const placement = {
      policy: 'placement-v1' as const,
      startsAt: Date.now(),
      statesByPlayerId: { 'player-2': veteran },
      modeStatesByPlayerId: { 'player-2': { ...veteran, m: -1 } },
    }
    const initial = createLobbySnapshot({ mode: '2v2', placement })
    initial.entries[2] = { playerId: 'opponent', displayName: 'Opponent', avatarUrl: null }
    const { container, setLobby } = renderLobby(initial)
    const header = () => container.querySelector('div[aria-label*="%"]')!.textContent
    const seated = header()
    expect(seated).toMatch(/[%)]\+/)
    const response = Promise.withResolvers<Awaited<ReturnType<typeof storeSpies.removeLobbySlot>>>()
    storeSpies.removeLobbySlot.mockReturnValueOnce(response.promise)
    fireEvent.click(screen.getByText('Leave lobby'))
    await waitFor(() => expect(storeSpies.removeLobbySlot).toHaveBeenCalled())
    const left = {
      ...initial,
      revision: 2,
      memberPlayerIds: ['host-1', 'opponent'],
      entries: [initial.entries[0]!, null, initial.entries[2]!, null],
    }
    setLobby({ ...left, placement: { ...placement, viewerIncluded: true } })
    flush()
    response.resolve({
      ok: true,
      lobby: {
        ...left,
        entries: [{ ...left.entries[0]!, displayName: 'Updated host' }, ...left.entries.slice(1)],
        placement: { ...placement, statesByPlayerId: {}, modeStatesByPlayerId: {} },
      },
    })
    await screen.findByText('Updated host')
    expect(header()).not.toMatch(/[%)][-+]/)
    fireEvent.pointerEnter(container.querySelector('[data-slot="1"]')!, { pointerType: 'mouse' })
    expect(header()).toBe(seated)
  })

  test('lets non-host users join and leave the lobby through page actions', async () => {
    uiMockState.userId = 'spectator-1'
    uiMockState.displayName = 'Spectator'

    const lobby = createLobbySnapshot()
    lobby.draftConfig.closed = true
    render(() => <DraftSetupPage lobby={lobby} joinEligibility={createJoinEligibility({ pendingSlot: 2 })} />)
    expect(screen.getByText('Private lobby')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Join lobby' }))
    await waitFor(() =>
      expect(storeSpies.placeLobbySlot).toHaveBeenCalledWith('ffa', {
        lobbyId: 'lobby-1',
        userId: 'spectator-1',
        targetSlot: 2,
        displayName: 'Spectator',
        avatarUrl: null,
      }),
    )

    cleanup()
    uiMockState.userId = 'player-2'
    uiMockState.displayName = 'Player 2'

    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)

    fireEvent.click(screen.getByText('Leave lobby'))
    await waitFor(() =>
      expect(storeSpies.removeLobbySlot).toHaveBeenCalledWith('ffa', {
        lobbyId: 'lobby-1',
        userId: 'player-2',
        slot: 1,
      }),
    )
  })

  test('drops a dragged player when hovering the realistic chip surface', async () => {
    render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)

    const draggedChip = screen.getByText('Player 2').closest('[data-slot="1"]') as HTMLElement
    const emptyChip = screen.getAllByText('[empty]')[0]!.closest('[data-slot="2"]') as HTMLElement
    const emptyLabel = emptyChip.querySelector('span') as HTMLElement
    dragSeat(draggedChip, emptyLabel)

    await waitFor(() =>
      expect(storeSpies.placeLobbySlot).toHaveBeenCalledWith('ffa', {
        lobbyId: 'lobby-1',
        userId: 'host-1',
        targetSlot: 2,
        playerId: 'player-2',
        displayName: 'Host Player',
        avatarUrl: null,
      }),
    )
  })

  test('keeps occupied-seat dragging on the row while leaving nested content interactive', async () => {
    const { container } = render(() => <DraftSetupPage lobby={createLobbySnapshot()} />)
    const arrangeOverlay = container.querySelector('[data-arrange-overlay]') as HTMLElement

    const hostChip = screen.getByText('Host Player').closest('[data-slot="0"]') as HTMLElement
    const playerChip = screen.getByText('Player 2').closest('[data-slot="1"]') as HTMLElement
    const hostBadge = screen.getByRole('img', { name: 'Host' })
    expect(hostChip.contains(hostBadge)).toBe(true)
    dragSeat(playerChip, hostBadge)

    await waitFor(() =>
      expect(storeSpies.placeLobbySlot).toHaveBeenCalledWith('ffa', {
        lobbyId: 'lobby-1',
        userId: 'host-1',
        targetSlot: 0,
        playerId: 'player-2',
        displayName: 'Host Player',
        avatarUrl: null,
      }),
    )

    const gold = hostBadge.querySelector('svg')!
    const outline = screen.getByRole('button', { name: 'Make Player 2 host' }).querySelector('svg')!
    expect(gold.getAttribute('fill')).toBe('currentColor')
    expect(outline.getAttribute('fill')).toBe('none')
    expect(gold.style.width).toBe('14px')
    expect(gold.style.width).toBe(outline.style.width)
    expect(gold.style.height).toBe(outline.style.height)
    expect(gold.querySelector('path')!.getAttribute('d')).toBe(outline.querySelector('path')!.getAttribute('d'))
    expect(hostBadge.className).toContain('text-accent')
    expect(arrangeOverlay.className).toContain('pointer-events-none')
  })

  test('player popover shows mode RP, position and record under the current and past roles', async () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          entries: [
            {
              playerId: 'host-1',
              displayName: 'Host Player',
              avatarUrl: null,
              rankedRole: { tier: 'tier1', sourceMode: 'duo', overallRating: 1712 },
              balanceRating: {
                mu: 30,
                sigma: 3,
                gamesPlayed: 40,
                wins: 20,
                rank: 3,
                ratingSystem: 'rp',
                publicRating: 1240,
                seasonGames: 6,
                seasonWins: 4,
                seasonNumber: 9,
                pastRanks: [{ seasonNumber: 8, tier: 'tier2', division: 2 }],
                modeRank: { tier: 'tier3', division: 1 },
              },
            },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            null,
            null,
          ],
        })}
      />
    ))
    const hostSeat = screen.getByText('Host Player').closest('[data-slot]') as HTMLElement

    fireEvent.focus(hostSeat)
    const popover = await screen.findByRole('dialog', { name: /Host Player/ })
    expect(popover.textContent).toContain(`S9 ${formatRankedRole({ tier: 'tier1', sourceMode: null }, []).label}`)
    expect(popover.textContent).toContain('S8 ')
    expect(popover.textContent).toContain('2v2 Stats')
    expect(popover.textContent).toContain('4-2')
    expect(popover.textContent).toContain('1240')
    expect(popover.textContent).not.toContain('1712')
    expect(popover.textContent).toContain('#3')
    expect(popover.textContent).not.toContain('Provisional')
    expect(popover.textContent).toContain(formatRankedRole({ tier: 'tier3', sourceMode: null, division: 1 }, []).label)
  })

  test.each([4, 5, 6])('provisional mode RP shows no Provisional label at %i games', async seasonGames => {
    const lobby = createLobbySnapshot({ placement: { policy: 'placement-v1', startsAt: 0, statesByPlayerId: {} } })
    const host = lobby.entries[0]!
    host.balanceRating = { mu: 30, sigma: 3, gamesPlayed: 60, publicRating: 1211, seasonGames, seasonWins: 3, rank: 1 }
    const scouting = {
      ladder: () => 'ffa' as const,
      status: () => 'ready' as const,
      season: () => null,
      checked: () => true,
      card: () => ({
        player: { ...host, avatarUrl: null },
        record: { games: seasonGames, wins: 3 },
        recent: [],
        leaders: [],
        tags: [],
        rank: {
          mode: 'ffa' as const,
          system: 'rp' as const,
          rating: 1211,
          rank: 1,
          provisional: true,
          games: seasonGames,
          wins: 3,
          champion: false,
          tier: null,
          divisionMinimum: null,
          label: null,
          peak: null,
          averageEnemy: null,
        },
      }),
    }
    render(() => (
      <ScoutingContext value={scouting}>
        <DraftSetupPage lobby={lobby} />
      </ScoutingContext>
    ))
    const seat = screen.getByText('Host Player').closest('[data-slot]') as HTMLElement
    fireEvent.focus(seat)
    const card = await screen.findByRole('dialog', { name: /Host Player/ })
    expect(card.textContent).toContain('1211')
    expect(card.textContent).not.toContain('Provisional')
    expect(seat.textContent).not.toContain('Provisional')
    expect(card.textContent?.includes('#1')).toBe(seasonGames >= 5)
    if (seasonGames < 5) expect(card.textContent).toContain('Unranked')
  })

  test.each([0, 1, 3, 4, 5])(
    'Placement checks this season before showing a mode rank or position at %i games',
    async seasonGames => {
      const lobby = createLobbySnapshot({ placement: { policy: 'placement-v1', startsAt: 0, statesByPlayerId: {} } })
      const modeRank = { tier: 'tier4', division: 1 } as const
      lobby.entries[0]!.balanceRating = {
        mu: 30,
        sigma: 3,
        gamesPlayed: 60,
        publicRating: 973,
        seasonGames,
        modeRank,
        rank: 4,
      }
      render(() => <DraftSetupPage lobby={lobby} />)
      fireEvent.focus(screen.getByText('Host Player').closest('[data-slot]')!)
      const card = await screen.findByRole('dialog', { name: /Host Player/ })
      const label = formatRankedRole({ ...modeRank, sourceMode: null }, []).label
      expect(card.textContent?.includes(label)).toBe(seasonGames >= 4)
      expect(card.textContent?.includes('#4')).toBe(seasonGames >= 5)
      expect(card.textContent).not.toContain('Not enough games this season.')
    },
  )

  test.each([0, 1, 5])('unranked Placement modes hide positions at %i season games', async seasonGames => {
    const lobby = createLobbySnapshot({ placement: { policy: 'placement-v1', startsAt: 0, statesByPlayerId: {} } })
    lobby.entries[0]!.balanceRating = {
      mu: 30,
      sigma: 3,
      gamesPlayed: 60,
      publicRating: 973,
      seasonGames,
      modeRank: null,
      rank: 4,
    }
    render(() => <DraftSetupPage lobby={lobby} />)
    fireEvent.focus(screen.getByText('Host Player').closest('[data-slot]')!)
    const card = await screen.findByRole('dialog', { name: /Host Player/ })
    expect(card.textContent).toContain('Unranked')
    expect(card.textContent).not.toContain('#4')
    expect(card.textContent?.includes('973')).toBe(seasonGames > 0)
    expect(card.textContent).not.toContain('Not enough games this season.')
  })

  test('Red Death keeps its leaderboard position without a season game minimum', async () => {
    const lobby = createLobbySnapshot()
    lobby.draftConfig.redDeath = true
    lobby.entries[0]!.balanceRating = { mu: 30, sigma: 3, gamesPlayed: 60, publicRating: 1211, seasonGames: 2, rank: 4 }
    render(() => <DraftSetupPage lobby={lobby} />)
    fireEvent.focus(screen.getByText('Host Player').closest('[data-slot]')!)
    expect((await screen.findByRole('dialog', { name: /Host Player/ })).textContent).toContain('#4')
  })

  test('formats missing player popover stats as starting values', () => {
    expect(formatRating(null)).toBe('750')
    expect(formatRating(null, true)).toBe('Unranked')
    expect(formatRecord(null)).toBe('0-0')
    expect(formatWinRate(null)).toBe('0%')
    const rp = {
      mu: 30,
      sigma: 3,
      gamesPlayed: 100,
      wins: 70,
      ratingSystem: 'rp' as const,
      publicRating: 1300,
      seasonGames: 4,
      seasonWins: 1,
    }
    expect(formatRecord(rp)).toBe('1-3')
    expect(formatWinRate(rp)).toBe('25%')
    expect(formatRecord({ ...rp, seasonGames: 0, seasonWins: 0 })).toBe('0-0')
  })

  test('rank badges use the division role, then the tier role, then a neutral style', () => {
    const roles = [
      {
        tier: 'tier2' as const,
        rank: 2,
        roleId: 'role-2',
        label: 'Captain',
        color: '#123456',
        divisions: [
          { division: 3, minimum: 1200, roleId: 'role-2-3', label: 'Captain Third', color: '#654321' },
          { division: 2, minimum: 1300, roleId: 'role-2-2', label: 'Captain Second', color: null },
        ],
      },
      { tier: 'tier3' as const, rank: 3, roleId: 'role-3', label: 'Scout', color: null },
    ]
    expect(formatRankedRole({ tier: 'tier2', sourceMode: null, division: 3 }, roles)).toEqual({
      label: 'Captain Third',
      color: '#654321',
    })
    expect(formatRankedRole({ tier: 'tier2', sourceMode: null, division: 2 }, roles)).toEqual({
      label: 'Captain Second',
      color: '#123456',
    })
    expect(formatRankedRole({ tier: 'tier2', sourceMode: null, division: 1 }, roles)).toEqual({
      label: 'Captain I',
      color: '#123456',
    })
    expect(formatRankedRole({ tier: 'tier3', sourceMode: null, division: 2 }, roles)).toEqual({
      label: 'Scout II',
      color: null,
    })
    expect(formatRankedRole({ tier: 'tier4', sourceMode: null, division: 2 }, roles)).toEqual({
      label: 'Rank 4 II',
      color: null,
    })
  })

  test('rank range options show rank icons in the live role colors', async () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot()}
        prefetchedRankedRoleOptions={[
          { tier: 'tier1', rank: 1, roleId: 'role-1', label: 'Top', color: '#70BCE8' },
          { tier: 'tier2', rank: 2, roleId: 'role-2', label: 'Middle', color: null },
          { tier: 'tier6', rank: 6, roleId: 'role-6', label: 'Sixth', color: '#ABCDEF' },
        ]}
      />
    ))

    const trigger = screen.getByRole('combobox', { name: 'Minimum matchmaking rank' })
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
    fireEvent.click(trigger)
    const icon = async (name: string) =>
      (await screen.findByRole('option', { name })).querySelector<HTMLElement>('[data-rank-icon]')!

    expect((await icon('Anyone')).className).toContain('i-ph:users-three-duotone')
    expect((await icon('Anyone')).style.color.toLowerCase()).toBe('#979c9f')
    expect((await icon('Top')).className).toContain('i-ph:crown-simple-duotone')
    expect((await icon('Top')).style.color.toLowerCase()).toBe('#70bce8')
    expect((await icon('Middle')).className).toContain('i-ph:flag-banner-duotone')
    expect((await icon('Middle')).style.color.toLowerCase()).toBe('#979c9f')
    expect((await icon('Sixth')).className).toContain('i-ph:medal-duotone')
    expect((await icon('Sixth')).style.color.toLowerCase()).toBe('#abcdef')
  })

  test('division badges use configured role names and colors while honoring saved historical labels', () => {
    const roles = [{ tier: 'tier2' as const, rank: 2, roleId: 'role', label: 'Captain', color: '#123456' }]
    expect(formatRankedRole({ tier: 'tier2', sourceMode: null, division: 2 }, roles)).toEqual({
      label: 'Captain II',
      color: '#123456',
    })
    expect(formatRankedRole({ tier: 'tier2', sourceMode: null }, roles).label).toBe('Captain')
    expect(
      formatRankedRole({ tier: 'tier2', sourceMode: null, division: 2, label: 'Archived Officer II' }, roles).label,
    ).toBe('Archived Officer II')
  })

  test('blocks removing extra 2v2 teams while Teams C and D are occupied', () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          targetSize: 8,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
            { playerId: 'player-5', displayName: 'Player 5', avatarUrl: null },
            { playerId: 'player-6', displayName: 'Player 6', avatarUrl: null },
            null,
            null,
          ],
        })}
      />
    ))

    const removeExtraTeamsButton = screen.getByRole('button', { name: 'Remove extra teams' })
    expect(removeExtraTeamsButton.hasAttribute('disabled')).toBe(true)
    expect(removeExtraTeamsButton.getAttribute('title')).toBeNull()
  })

  test('covers host lobby actions and non-host read-only config states through the page shell', async () => {
    render(() => (
      <DraftSetupPage
        lobby={createLobbySnapshot({
          mode: '2v2',
          targetSize: 4,
          entries: [
            { playerId: 'host-1', displayName: 'Host Player', avatarUrl: null },
            { playerId: 'player-2', displayName: 'Player 2', avatarUrl: null },
            { playerId: 'player-3', displayName: 'Player 3', avatarUrl: null },
            { playerId: 'player-4', displayName: 'Player 4', avatarUrl: null },
          ],
        })}
        onLobbyStarted={onLobbyStarted}
      />
    ))

    const shuffle = screen.getByRole('button', { name: 'Shuffle players' })
    fireEvent.keyDown(document.body, { key: 'Tab' })
    fireEvent.focusIn(shuffle)
    expect((await screen.findByRole('tooltip')).textContent).toBe('Shuffle players')
    fireEvent.focusOut(shuffle)
    fireEvent.click(shuffle)
    await waitFor(() =>
      expect(storeSpies.arrangeLobbySlots).toHaveBeenCalledWith('2v2', 'lobby-1', 'host-1', 'randomize'),
    )

    expect(screen.queryByRole('button', { name: 'Shuffle teams' })).toBeNull()

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Auto-balance teams' }).hasAttribute('disabled')).toBe(false),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Auto-balance teams' }))
    await waitFor(() =>
      expect(storeSpies.arrangeLobbySlots).toHaveBeenCalledWith('2v2', 'lobby-1', 'host-1', 'balance'),
    )

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Start draft' }).hasAttribute('disabled')).toBe(false),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start draft' }))
    await waitFor(() => expect(storeSpies.startLobbyDraft).toHaveBeenCalledWith('2v2', 'lobby-1', 'host-1'))
    await waitFor(() =>
      expect(onLobbyStarted).toHaveBeenCalledWith('match-1', 'steam://joinlobby/289070/example', 'session-token'),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Cancel lobby' }))
    await waitFor(() => expect(storeSpies.cancelLobby).toHaveBeenCalledWith('2v2', 'lobby-1', 'host-1'))

    cleanup()
    uiMockState.userId = 'player-2'
    uiMockState.displayName = 'Player 2'

    render(() => <DraftSetupPage lobby={createLobbySnapshot({ mode: '2v2' })} />)

    expect(screen.getByText('Waiting for host')).toBeTruthy()
    expectTextInOrder(screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement, [
      'Public lobby',
      'Voice Channels',
      'Ranked',
      'Map Vote',
    ])
    const readonlyLobbyAccess = screen.getByText('Public lobby') as HTMLElement
    expect(readonlyLobbyAccess.className).toContain('text-note')
    expect(screen.queryByRole('switch', { name: 'Public lobby' })).toBeNull()
    expect(screen.queryByRole('switch', { name: 'Blind Bans' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ban Draft' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Start draft' })).toBeNull()
    expect(screen.getByText('Pick')).toBeTruthy()
    expect(screen.getByText('Ban')).toBeTruthy()
    expect(screen.getByText('Map Vote')).toBeTruthy()
    expect(screen.getByText('Random draft')).toBeTruthy()
    expect(screen.getByText('Leave lobby')).toBeTruthy()

    const configCard = screen.getByText('Config').closest('.bg-bg-subtle') as HTMLElement
    expectTextInOrder(configCard, [
      'Public lobby',
      'Ban',
      'Pick',
      'Map Vote',
      'Leaders',
      'Ban Timer',
      'Pick Timer',
      'Random draft',
      'Hidden draft',
      'Duplicate leaders',
    ])
    expect((screen.getByText('Blind') as HTMLElement).className).toContain('text-accent')
    expect((screen.getByText('Draft') as HTMLElement).className).toContain('text-accent')
    expect(configCard.textContent?.includes('Game Mode')).toBe(false)
    // This server has no rank roles, so there is no rank range to show.
    expect(configCard.textContent?.includes('Min rank')).toBe(false)
    expect(configCard.textContent?.includes('Red Death')).toBe(false)
  })
})
