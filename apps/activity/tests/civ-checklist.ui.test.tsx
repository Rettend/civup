import type { ChecklistSession } from '../src/client/client/CivChecklist'
import type { LobbyPreview } from '../src/client/platform/companion'
import type { SessionServerMessage } from '@civup/session'
import { cleanup, screen, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import { ApiError } from '@civup/utils'
import { createCompleteDraftState, renderUi as render } from './ui-fixtures'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  notify: null as ((message: SessionServerMessage) => void) | null,
}))
vi.mock('../src/client/lib/activity-request', async original => ({
  ...(await original<object>()),
  activityApiGet: mocks.get,
  activityApiPost: mocks.post,
}))
vi.mock('../src/client/stores/connection-store', async original => ({
  ...(await original<object>()),
  subscribeSelectedNotifications: (_id: string, accept: (message: SessionServerMessage) => void) => {
    mocks.notify = accept
    return () => {
      mocks.notify = null
    }
  },
}))
vi.mock('../src/client/client/i18n', () => ({
  t: (key: string, values?: Record<string, string>) => (values?.player ? `${key} ${values.player}` : key),
}))
const { CivChecklist } = await import('../src/client/client/CivChecklist')
const { differenceRows } = await import('../src/client/client/CivLobbyParts')
const { initDraft, resetDraft } = await import('../src/client/stores/draft-store')
const { setConnectionStatus } = await import('../src/client/stores/connection-store')

const session: ChecklistSession = {
  sessionId: 'session-1',
  matchId: 'match-1',
  mode: '2v2',
  version: 3,
  phase: 'active',
  gameSettings: createDefaultGameSettingsAgreement({ playType: 'ranked' }),
}
const names = ['Aster', 'Briar', 'Cedar', 'Dune']
function context(order = [0, 1, 2, 3], version = 0, host = false) {
  return {
    sessionId: 'session-1',
    matchId: 'match-1',
    host,
    seats: names.map((displayName, slot) => ({
      playerId: `player-${slot + 1}`,
      lobbySlot: slot,
      civSlot: order[slot],
      draftSeat: slot,
      team: slot < 2 ? 0 : 1,
      displayName,
      leaderName: 'Trajan',
    })),
    civLobby: { version },
  }
}
const rows = () => [...document.querySelectorAll<HTMLElement>('.civ-lobby-seat')]
const players = () => rows().map(row => row.querySelector('strong')!.textContent)
async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0))
  flush()
}
async function open(props: { playerId?: string; member?: boolean; session?: ChecklistSession } = {}) {
  render(() => (
    <CivChecklist
      session={props.session ?? session}
      playerId={props.playerId ?? 'player-2'}
      member={props.member ?? true}
    />
  ))
  await settle()
}

beforeEach(() => {
  mocks.get.mockReset().mockImplementation(async () => context())
  mocks.post.mockReset()
  initDraft(createCompleteDraftState(), 'live', 'host-1', 0, null, 1, { bans: {}, picks: {} }, null)
  setConnectionStatus('connected')
  flush()
})
afterEach(() => {
  cleanup()
  resetDraft()
  flush()
})

test('players see the shared order, their own row and the preset before the other settings', async () => {
  await open()
  expect(mocks.get).toHaveBeenCalledWith('/api/games/session-1/lobby-context')
  expect(players()).toEqual(names)
  expect(rows().map(row => row.hasAttribute('data-own'))).toEqual([false, true, false, false])
  const tiles = [...document.querySelectorAll('.civ-lobby-diff-text > span')].map(tile => tile.textContent)
  expect(tiles[0]).toBe('settings_preset')
  expect(tiles).toContain('hut_types')
  expect(tiles).not.toContain('speed')
  expect(tiles).not.toContain('barbarians')
  expect(tiles).not.toContain('stats_ruleset')
  expect(document.querySelector('.civ-lobby-manual')).toBeNull()

  mocks.get.mockImplementation(async () => context([1, 0, 2, 3], 1))
  mocks.notify!({ type: 'civ-lobby', sessionId: 'session-1', revision: 1 })
  await settle()
  expect(players()).toEqual(['Briar', 'Aster', 'Cedar', 'Dune'])
})

const tile = (label: string) =>
  [...document.querySelectorAll('.civ-lobby-diff-text')].find(text => text.firstElementChild!.textContent === label)

test('only the alliances and map that the preset gets wrong are listed', async () => {
  const agreement = createDefaultGameSettingsAgreement()
  await open({ session: { ...session, mode: '1v1', gameSettings: agreement } })
  expect(tile('lobby_alliances_on')!.lastElementChild!.textContent).toBe(
    'alliance_religious, alliance_economic, alliance_research',
  )
  expect(tile('map')).toBeTruthy()
  cleanup()
  await open({ session: { ...session, mode: '2v2', gameSettings: agreement } })
  expect(tile('lobby_alliances_on')).toBeUndefined()
  cleanup()
  await open({ session: { ...session, mode: '4v4', gameSettings: agreement } })
  expect(tile('lobby_alliances_on')!.lastElementChild!.textContent).toBe('alliance_military')
})

test('disabled victories share one tile, and matches with every victory have none', async () => {
  const { preset: _preset, ...saved } = session.gameSettings!
  const values = {
    scoreVictory: false,
    religiousVictory: false,
    cultureVictory: true,
    wraparound: 'map-default',
  } as const
  await open({ session: { ...session, gameSettings: { ...saved, values } } })
  expect(tile('lobby_victories_off')!.querySelector('strong')!.textContent).toBe('victory_score, victory_religious')
  expect(tile('lobby_victories_on')).toBeUndefined()
  expect(tile('wraparound')).toBeUndefined()
  cleanup()
  await open({ session: { ...session, gameSettings: { ...saved, values: { scoreVictory: true } } } })
  expect(tile('lobby_victories_off')).toBeUndefined()
})

test('hut types are icons that name every type', async () => {
  const { preset: _preset, ...saved } = session.gameSettings!
  await open({ session: { ...session, gameSettings: { ...saved, values: { hutTypes: ['gold', 'faith'] } } } })
  const icons = tile('hut_types')!.querySelector('[role="img"]')!
  expect(icons.getAttribute('aria-label')).toBe('Gold, Faith')
  expect(icons.children).toHaveLength(2)
})

test('the connected lobby groups victories and hut types by what the host has to do', () => {
  const row = (field: string, display: string | boolean, enabled: boolean) =>
    ({ field, display, enabled, manual: false }) as LobbyPreview['differences'][number]
  const result = differenceRows([
    row('speed', 'online', true),
    row('wraparound', 'map-default', true),
    row('scoreVictory', false, false),
    row('cultureVictory', true, true),
    row('hutTypes', 'Gold', false),
    row('hutTypes', 'Faith', true),
  ])
  expect(result.map(({ field, value }) => [field, value])).toEqual([
    ['speed', expect.any(String)],
    ['victoriesOff', 'victory_score'],
    ['victoriesOn', 'victory_culture'],
    ['hutTypesOff', 'Gold'],
    ['hutTypesOn', 'Faith'],
  ])
})

test('a player swaps with a teammate, and a swap that came too late shows the new order', async () => {
  await open()
  screen.getByRole('button', { name: 'lobby_swap Briar' }).click()
  flush()
  expect(screen.queryByRole('button', { name: 'lobby_swap_with Cedar' })).toBeNull()
  mocks.post.mockImplementationOnce(async () => context([1, 0, 2, 3], 1))
  screen.getByRole('button', { name: 'lobby_swap_with Aster' }).click()
  await settle()
  expect(mocks.post).toHaveBeenCalledWith('/api/games/session-1/civ-lobby', {
    change: 'swap',
    a: 'player-2',
    b: 'player-1',
    version: 0,
  })
  expect(players().slice(0, 2)).toEqual(['Briar', 'Aster'])

  mocks.post.mockImplementationOnce(async () => {
    throw new ApiError('The places changed.', 409)
  })
  mocks.get.mockImplementation(async () => context([0, 1, 2, 3], 2))
  screen.getByRole('button', { name: 'lobby_swap Briar' }).click()
  flush()
  screen.getByRole('button', { name: 'lobby_swap_with Aster' }).click()
  await settle()
  await settle()
  expect(players()).toEqual(names)
  expect(screen.getByRole('alert')).toBeTruthy()
})

test('moderators and Red Death matches keep the draft order without asking for the saved one', async () => {
  await open({ member: false })
  expect(mocks.get).not.toHaveBeenCalled()
  expect(rows().length).toBeGreaterThan(1)
  expect(rows().map(row => row.dataset.team)).toEqual(
    rows()
      .map(row => row.dataset.team)
      .sort(),
  )
  expect(screen.queryByRole('button')).toBeNull()
  cleanup()
  await open({ session: { ...session, gameSettings: createDefaultGameSettingsAgreement({ redDeath: true }) } })
  expect(mocks.get).not.toHaveBeenCalled()
  expect(document.querySelector('.civ-lobby-diff')).toBeNull()
})

test('a refused request keeps the draft order and does not repeat', async () => {
  vi.useFakeTimers()
  try {
    mocks.get.mockImplementation(async () => {
      throw new ApiError('Could not load the draft for this Civ lobby.', 409)
    })
    render(() => <CivChecklist session={session} playerId="player-2" member />)
    await vi.advanceTimersByTimeAsync(60_000)
    flush()
    expect(mocks.get).toHaveBeenCalledTimes(1)
    expect(within(rows()[0]!).getByText(/./, { selector: 'strong' })).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
})
