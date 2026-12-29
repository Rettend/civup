import type { CompanionState, LobbyPreview } from '../src/client/platform/companion'
import { cleanup, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { renderUi as render } from './ui-fixtures'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(() => Promise.resolve(() => undefined)) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('../src/client/client/i18n', () => ({ t: (key: string) => key }))
vi.mock('../src/client/client/Link', () => ({
  A: (props: { href: string; children: string }) => <a href={props.href}>{props.children}</a>,
}))
const { CivLobby, useCivLobby } = await import('../src/client/client/CivLobby')
const { companionBusy, companionError, refreshCompanion, setCompanionVisibleSession } =
  await import('../src/client/platform/companion')

let version = 1000
let value: CompanionState
const commands = (kind: string) =>
  native.invoke.mock.calls.filter(
    ([command, args]) => command === 'companion_game' && args.action.command?.kind === kind,
  )

function preview(): LobbyPreview {
  return {
    sessionId: 'session-a',
    key: 'players-a',
    revision: 1,
    bound: true,
    editable: true,
    link: false,
    seats: [
      {
        lobbySlot: 0,
        place: 0,
        draftSeat: 0,
        team: 0,
        player: 'Aster',
        leader: 'Trajan',
        slot: 0,
        status: 'matched',
      },
    ],
    differences: [],
  }
}
function set(game: Partial<CompanionState['game']>) {
  value = { ...value, game: { ...value.game, ...game, version: ++version } }
}
async function wait(ms: number) {
  await vi.advanceTimersByTimeAsync(ms)
  flush()
}
async function push(game: Partial<CompanionState['game']>) {
  set(game)
  await refreshCompanion(undefined, true)
  flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  native.invoke.mockReset()
  value = {
    preferences: { bridgeEnabled: true },
    captureOptions: { running: true },
    game: { version: 0, enabled: true, connected: true, observationIntent: 'intent', lobbyAvailable: true },
  } as CompanionState
  set({})
  native.invoke.mockImplementation(async (command: string) => (command === 'companion_state' ? value : []))
  setCompanionVisibleSession('session-a', 'account-a')
})
afterEach(() => {
  cleanup()
  setCompanionVisibleSession(null, null)
  vi.useRealTimers()
})

async function open() {
  await refreshCompanion(undefined, true)
  flush()
  function Page() {
    const state = useCivLobby(() => 'session-a')
    return <CivLobby sessionId="session-a" state={state} />
  }
  render(() => <Page />)
  await wait(50)
}

test('opening the match page sends nothing by itself, however long it stays open', async () => {
  await open()
  await push({ lobby: { ...preview(), link: true, bound: false, follow: true } })
  expect(screen.getByText('Aster')).toBeTruthy()
  await wait(600_000)
  expect(native.invoke.mock.calls.some(([command]) => command === 'companion_game')).toBe(false)
})

test('a failed check keeps the last lobby and shows no error message', async () => {
  await open()
  expect(screen.queryByRole('status')).toBeNull()
  await push({ lobbyFailed: true })
  expect(screen.getByText('lobby_unavailable')).toBeTruthy()
  await push({ lobby: preview(), lobbyFailed: false })
  await push({ lobby: null, lobbyFailed: true })
  expect(screen.getByText('Aster')).toBeTruthy()
  expect(companionError()).toBeNull()
  expect(companionBusy()).toBe(false)
})

test('the lobby offers the link button only when the app will not link it', async () => {
  await open()
  await push({ lobby: { ...preview(), bound: false, link: true } })
  expect(screen.queryByRole('button', { name: 'lobby_pair' })).toBeNull()
  await push({ lobby: { ...preview(), bound: false } })
  screen.getByRole('button', { name: 'lobby_pair' }).click()
  await wait(50)
  expect(commands('pair').map(([, args]) => args.action.command)).toEqual([{ kind: 'pair', key: 'players-a' }])
})

test('a short gap keeps the lobby on screen, and a lost game says so', async () => {
  await open()
  await push({ lobby: preview() })
  await push({ lobbyAvailable: false, lobby: null })
  await wait(2_000)
  expect(screen.getByText('Aster')).toBeTruthy()
  await wait(5_000)
  expect(screen.queryByText('Aster')).toBeNull()
  expect(screen.getByText('lobby_none')).toBeTruthy()
  await push({ connected: false, lost: true })
  expect(screen.getByText('lobby_lost')).toBeTruthy()
  await push({ lost: false, error: { code: 'evidence_invalid' } })
  expect(screen.getByText('bridge_disconnected')).toBeTruthy()
  await push({ lost: true, error: null })
  value.captureOptions = { ...value.captureOptions!, running: false }
  await push({ lost: false })
  expect(screen.getByText('lobby_civ_closed')).toBeTruthy()
})

const squad = (changes: Partial<LobbyPreview> = {}): LobbyPreview => ({
  ...preview(),
  order: 4,
  applied: true,
  seats: ['Aster', 'Briar', 'Cedar', 'Dune'].map((player, place) => ({
    lobbySlot: place,
    place,
    draftSeat: place,
    team: place < 2 ? 0 : 1,
    player,
    leader: 'Trajan',
    slot: place,
    own: place === 0,
    status: 'matched' as const,
  })),
  ...changes,
})

test('a player can only swap places with a teammate, and the host with anyone', async () => {
  await open()
  await push({ lobby: squad() })
  expect(screen.queryByRole('button', { name: 'lobby_apply' })).toBeNull()
  expect(screen.getAllByRole('button', { name: 'lobby_swap' })).toHaveLength(1)
  screen.getByRole('button', { name: 'lobby_swap' }).click()
  flush()
  expect(screen.getAllByRole('button', { name: 'lobby_swap_with' })).toHaveLength(1)
  screen
    .getByRole('button', { name: 'lobby_swap' })
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  flush()
  expect(screen.queryByRole('button', { name: 'lobby_swap_with' })).toBeNull()

  await push({ lobby: squad({ host: true }) })
  screen.getAllByRole('button', { name: 'lobby_swap' })[1]!.click()
  flush()
  screen.getAllByRole('button', { name: 'lobby_swap_with' })[2]!.click()
  await wait(50)
  expect(commands('swap').map(([, args]) => args.action.command)).toEqual([{ kind: 'swap', a: 1, b: 3, version: 4 }])
  expect(screen.queryByRole('button', { name: 'lobby_swap_with' })).toBeNull()
})

test('only someone Civ cannot match gets a player picker', async () => {
  await open()
  await push({ lobby: squad({ host: true, people: [] }) })
  expect(screen.queryByText('lobby_choose_player')).toBeNull()
  await push({ lobby: squad({ host: true, people: [{ slot: 5, seat: null }] }) })
  expect(screen.getByText('lobby_choose_player')).toBeTruthy()
})

test('a wrong leader shows the one picked in Civ beside the drafted one', async () => {
  const seat = preview().seats[0]!
  await open()
  await push({ lobby: { ...preview(), seats: [{ ...seat, status: 'leader', actual: 'LEADER_GILGAMESH' }] } })
  await wait(1000)
  const portraits = () => [...document.querySelectorAll('.civ-lobby-seat .cu-portrait')]
  expect(portraits().map(node => node.getAttribute('data-size'))).toEqual(['32', '20'])
  await push({ lobby: preview() })
  expect(portraits().map(node => node.getAttribute('data-size'))).toEqual(['32'])
})

type Difference = LobbyPreview['differences'][number]
const difference = (field: Difference['field'], display: Difference['display'], enabled = true): Difference => ({
  field,
  display,
  enabled,
  manual: false,
})
const DIFFERENCES = [
  difference('mapScript', 'pangaea'),
  difference('speed', 'online'),
  difference('alliances', 'military', false),
  difference('alliances', 'research', false),
  difference('scoreVictory', false, false),
]
const outline = () =>
  [...document.querySelectorAll('.civ-lobby-seat strong, .civ-lobby-diff')].map(node => node.textContent)
const checks = () => document.querySelectorAll('.civ-lobby-diff[data-done]').length

test('applying keeps every row and tile in place, then clears the finished tiles once', async () => {
  const host = { host: true, applied: false }
  const wrong = squad().seats.map(seat => ({ ...seat, status: 'leader' as const }))
  let finish = () => {}
  native.invoke.mockImplementation((command: string) => {
    if (command === 'companion_game') return new Promise<void>(resolve => (finish = resolve))
    return Promise.resolve(command === 'companion_state' ? value : [])
  })
  await open()
  await push({ lobby: squad({ ...host, seats: wrong, differences: DIFFERENCES }) })
  const before = outline()
  const nodes = [...document.querySelectorAll('.civ-lobby-seat, .civ-lobby-diff')]
  expect(before).toHaveLength(8)
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'lobby_apply' })
  button.click()
  flush()
  const steady = (done: number) => {
    expect(outline()).toEqual(before)
    expect([...document.querySelectorAll('.civ-lobby-seat, .civ-lobby-diff')]).toEqual(nodes)
    expect(checks()).toBe(done)
    expect(button.isConnected && button.disabled && button.getAttribute('aria-busy') === 'true').toBe(true)
    expect(screen.queryByRole('status')).toBeNull()
  }
  steady(0)
  // The preset changes a value nobody asked about, and a computer leaves while the map changes.
  const fewer = wrong.map((seat, i) => (i === 3 ? { ...seat, status: 'missing' as const, slot: null } : seat))
  const changed = [...DIFFERENCES.slice(2), difference('cityStateCount', 12)]
  await push({ pending: true, lobby: squad({ ...host, seats: fewer, differences: changed }) })
  steady(2)
  expect(screen.queryByText('lobby_missing')).toBeNull()
  // One alliance is done, the other is not.
  await push({ lobby: squad({ ...host, seats: wrong, differences: DIFFERENCES.slice(3, 4) }) })
  steady(3)
  await push({ lobby: null })
  await wait(1_000)
  expect(outline()).toEqual(before)
  await push({ pending: false, lobby: squad({ ...host, differences: [] }) })
  steady(4)
  finish()
  await wait(300)
  steady(4)
  await push({ lobby: squad({ ...host, applied: true, follow: true }) })
  await wait(2_000)
  steady(4)
  await push({ lobby: squad({ ...host, applied: true, follow: false }) })
  await wait(1_000)
  expect(outline()).toEqual(['Aster', 'Briar', 'Cedar', 'Dune'])
  expect(button.hasAttribute('aria-busy')).toBe(false)
})

test('a setting Civ did not take stays with its explanation', async () => {
  await open()
  await push({ lobby: squad({ host: true, applied: false, differences: DIFFERENCES }) })
  screen.getByRole('button', { name: 'lobby_apply' }).click()
  await wait(50)
  await push({
    result: { code: 'partial', differences: [] },
    lobby: squad({ host: true, differences: DIFFERENCES.slice(0, 1) }),
  })
  await wait(1_000)
  expect(document.querySelectorAll('.civ-lobby-diff')).toHaveLength(1)
  expect(checks()).toBe(0)
  expect(screen.getByText('bridge_differences')).toBeTruthy()
})

test('waiting for Civ shows only after a while', async () => {
  await open()
  await push({ pending: true, lobby: preview() })
  await wait(4_000)
  expect(screen.queryByText('bridge_waiting')).toBeNull()
  await wait(1_500)
  expect(screen.getByText('bridge_waiting').closest('.civ-lobby-head')).toBeTruthy()
  await push({ pending: false })
  expect(screen.queryByText('bridge_waiting')).toBeNull()
})
