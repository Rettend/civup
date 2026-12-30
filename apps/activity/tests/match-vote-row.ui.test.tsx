import type { MatchVotes } from '../src/client/client/match-votes'
import type { PublicMatch } from '../src/client/client/public-data'
import { createRouter } from '@solidjs/router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { getLeaders } from '@civup/game'
import { ApiError } from '@civup/utils'
import { createMatchVote, openMatchVote } from '../src/client/client/match-votes'
import { MatchPageView } from '../src/client/client/MatchPage'
import { chooseLanguage } from '../src/client/client/preferences'
import { forgetPublicPages } from '../src/client/client/public-data'
import { forgetServer } from '../src/client/client/server-features'

const mocks = vi.hoisted(() => ({ request: vi.fn(), viewer: '1', desktop: true }))
vi.mock('@tauri-apps/api/core', async importOriginal => ({
  ...(await importOriginal<object>()),
  invoke: vi.fn(async () => null),
}))
vi.mock('../src/client/platform/native-transport', async importOriginal => ({
  ...(await importOriginal<object>()),
  nativeApiRequest: mocks.request,
}))
vi.mock('../src/client/platform/desktop-platform', async importOriginal => ({
  ...(await importOriginal<object>()),
  isDesktop: () => mocks.desktop,
  isEmbedded: () => !mocks.desktop,
}))
vi.mock('../src/client/client/account', async importOriginal => ({
  ...(await importOriginal<object>()),
  account: () => ({ accountId: 'sample', playerId: mocks.viewer }),
}))

const leaders = getLeaders()
/** Players 1 to 3 are on the second team and 4 to 6 on the first. */
function game(size = 3): PublicMatch {
  return {
    id: 'sample-match',
    gameMode: `${size}v${size}`,
    modeLabel: `${size}v${size}`,
    seasonId: null,
    createdAt: Date.now() - 7_200_000,
    completedAt: Date.now() - 3_600_000,
    legacy: false,
    tournament: false,
    playType: null,
    ruleset: null,
    gameSettings: null,
    resolvedMap: null,
    draft: null,
    leaderDataVersion: 'live',
    participants: Array.from({ length: size * 2 }, (_, index) => ({
      playerId: String(index + 1),
      displayName: `Player ${index + 1}`,
      avatarUrl: null,
      leaderId: leaders[index]!.id,
      team: index < size ? 1 : 0,
      placement: index < size ? 1 : 2,
      rating: { system: null, before: null, after: null, delta: null, ready: true },
      build: null,
    })),
    analysis: { status: 'unavailable' },
  }
}

let match = game()
let votes: MatchVotes
beforeEach(() => {
  cleanup()
  forgetPublicPages()
  forgetServer()
  localStorage.clear()
  localStorage.setItem('civup.match-votes', 'yes')
  mocks.viewer = '1'
  mocks.desktop = true
  match = game()
  votes = { open: true, picks: { 0: null, 1: null } }
  mocks.request.mockReset()
  mocks.request.mockImplementation(async (_path: string, init?: object) => (init ? null : votes))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  chooseLanguage('en')
  flush()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/statistics/matches/') ? Response.json(match) : new Response(null, { status: 404 }),
    ),
  )
})

function open() {
  window.history.replaceState(null, '', '/match/sample-match')
  const Router = createRouter({ routes: [{ path: '/match/:sessionId', component: () => <MatchPageView /> }] })
  return render(() => <Router />)
}
const row = () => screen.findByRole('region', { name: 'Who played best?' })
const choice = (name: string) => within(screen.getByRole('region')).getByRole('button', { name })
const pressed = (name: string) => choice(name).getAttribute('aria-pressed') === 'true'
const writes = () => mocks.request.mock.calls.filter(call => call[1]).map(call => call[1].body)

async function openWithoutRow() {
  const view = open()
  await waitFor(() => expect(view.container.querySelector('.cu-scoreboard, .cu-scoreboards')).toBeTruthy())
  await waitFor(() => expect(view.container.querySelector('h1')?.textContent).toBeTruthy())
  expect(screen.queryByText('Who played best?')).toBeNull()
  return view
}

test('offers both teams under the header, own team first, without the player themselves', async () => {
  const { container } = open()
  const groups = within(await row()).getAllByRole('group')
  expect(groups.map(group => group.getAttribute('aria-label'))).toEqual(['Your team', 'Team 1'])
  expect(groups.map(group => within(group).getAllByRole('button').length)).toEqual([2, 3])
  expect(within(await row()).queryByRole('button', { name: 'Player 1' })).toBeNull()
  const parts = [...container.querySelector('.cu-match-page')!.children]
  const place = parts.indexOf(await row())
  expect(parts.findIndex(part => part.querySelector('h1'))).toBeLessThan(place)
  expect(parts.findIndex(part => part.matches('.cu-scoreboards'))).toBeGreaterThan(place)
})

test('a click picks right away, another player replaces the pick and the same player takes it back', async () => {
  open()
  await row()
  fireEvent.click(choice('Player 2'))
  flush()
  expect(pressed('Player 2')).toBe(true)
  await waitFor(() => expect(writes()).toHaveLength(1))
  fireEvent.click(choice('Player 3'))
  flush()
  expect([pressed('Player 2'), pressed('Player 3')]).toEqual([false, true])
  await waitFor(() => expect(writes()).toHaveLength(2))
  fireEvent.click(choice('Player 3'))
  flush()
  expect(pressed('Player 3')).toBe(false)
  await waitFor(() =>
    expect(writes()).toEqual([
      { team: 1, playerId: '2' },
      { team: 1, playerId: '3' },
      { team: 1, playerId: null },
    ]),
  )
})

test('quick clicks are saved one after another and end on the last pick', async () => {
  let release = () => {}
  mocks.request.mockImplementation((_path: string, init?: object) =>
    init ? new Promise<void>(resolve => (release = resolve)) : Promise.resolve(votes),
  )
  open()
  await row()
  for (const name of ['Player 4', 'Player 5', 'Player 6']) fireEvent.click(choice(name))
  flush()
  await waitFor(() => expect(writes()).toEqual([{ team: 0, playerId: '6' }]))
  for (const name of ['Player 4', 'Player 5']) fireEvent.click(choice(name))
  flush()
  expect(writes()).toHaveLength(1)
  release()
  await waitFor(() => expect(writes()).toHaveLength(2))
  expect(writes()[1]).toEqual({ team: 0, playerId: '5' })
  expect(pressed('Player 5')).toBe(true)
})

test('a pick that cannot be saved goes back with a short message, which the next click clears', async () => {
  votes.picks[0] = '4'
  open()
  await row()
  await waitFor(() => expect(pressed('Player 4')).toBe(true))
  mocks.request.mockRejectedValueOnce(new ApiError('Unavailable', 503))
  fireEvent.click(choice('Player 5'))
  await waitFor(() => expect(within(screen.getByRole('region')).getByRole('alert').textContent).toBe('Vote not saved'))
  expect([pressed('Player 4'), pressed('Player 5')]).toEqual([true, false])
  fireEvent.click(choice('Player 5'))
  flush()
  expect(within(screen.getByRole('region')).getByRole('alert').textContent).toBe('')
})

test('earlier picks stay visible after both teams are picked', async () => {
  votes.picks = { 0: '4', 1: '2' }
  open()
  await row()
  await waitFor(() => expect([pressed('Player 4'), pressed('Player 2')]).toEqual([true, true]))
})

test('in 2v2 only the other team is offered', async () => {
  match = game(2)
  votes.picks = { 0: null }
  open()
  const names = within(await row()).getAllByRole('group')
  expect(names.map(group => group.getAttribute('aria-label'))).toEqual(['Team 1'])
})

test('skipping hides the row and this computer remembers it for this match only', async () => {
  const view = open()
  await row()
  fireEvent.click(choice('Skip'))
  flush()
  expect(screen.queryByRole('region', { name: 'Who played best?' })).toBeNull()
  view.unmount()
  mocks.request.mockClear()
  await openWithoutRow()
  expect(mocks.request).not.toHaveBeenCalled()
  expect(openMatchVote({ ...match, id: 'another-match' }, '1')).not.toBeNull()
})

test('a server not known to have votes is asked, and the row waits for the next visit', async () => {
  localStorage.removeItem('civup.match-votes')
  const view = await openWithoutRow()
  await waitFor(() => expect(localStorage.getItem('civup.match-votes')).toBe('yes'))
  flush()
  expect(screen.queryByText('Who played best?')).toBeNull()
  view.unmount()
  open()
  expect(await row()).toBeTruthy()
})

test('an older server shows nothing and is asked only once', async () => {
  localStorage.removeItem('civup.match-votes')
  mocks.request.mockRejectedValue(new ApiError('Not found', 404))
  const view = await openWithoutRow()
  view.unmount()
  await openWithoutRow()
  expect(mocks.request).toHaveBeenCalledTimes(1)
})

test('a closed vote stays in place with the saved picks and drops an early click', async () => {
  let answer = (_: MatchVotes) => {}
  mocks.request.mockImplementation(() => new Promise<MatchVotes>(resolve => (answer = resolve)))
  open()
  await row()
  fireEvent.click(choice('Player 5'))
  flush()
  answer({ open: false, picks: { 0: '4', 1: null } })
  await waitFor(() => expect(choice('Player 5').hasAttribute('disabled')).toBe(true))
  expect([pressed('Player 4'), pressed('Player 5')]).toEqual([true, false])
  expect(mocks.request).toHaveBeenCalledTimes(1)
})

test('a vote still works when the saved picks could not be read', async () => {
  mocks.request.mockRejectedValueOnce(new ApiError('Unavailable', 503))
  open()
  await row()
  fireEvent.click(choice('Player 5'))
  await waitFor(() => expect(writes()).toEqual([{ team: 0, playerId: '5' }]))
  expect(pressed('Player 5')).toBe(true)
})

test('does not ask outside the app, for others, or for duels, FFA and old matches', async () => {
  mocks.viewer = '99'
  const view = await openWithoutRow()
  view.unmount()
  mocks.viewer = '1'
  mocks.desktop = false
  await openWithoutRow()
  mocks.desktop = true
  for (const change of [{ gameMode: '1v1' }, { gameMode: 'ffa' }, { completedAt: 1000 }])
    expect(openMatchVote({ ...match, ...change }, '1')).toBeNull()
  expect(mocks.request).not.toHaveBeenCalled()
})

test('the row shows before the saved picks, and an earlier click wins over them', async () => {
  let answer = (_: MatchVotes) => {}
  mocks.request.mockImplementation((_path: string, init?: object) =>
    init ? Promise.resolve() : new Promise<MatchVotes>(resolve => (answer = resolve)),
  )
  open()
  await row()
  fireEvent.click(choice('Player 5'))
  flush()
  expect([pressed('Player 5'), pressed('Player 2')]).toEqual([true, false])
  answer({ open: true, picks: { 0: '4', 1: '2' } })
  await waitFor(() => expect(pressed('Player 2')).toBe(true))
  expect([pressed('Player 4'), pressed('Player 5')]).toEqual([false, true])
  await waitFor(() => expect(writes()).toEqual([{ team: 0, playerId: '5' }]))
})

test('a match is settled once every offered team has a pick or it was skipped', async () => {
  const vote = createMatchVote(match, '1', Promise.resolve({ open: true, picks: { 0: null, 1: '2' } }))
  await waitFor(() => expect(vote.picks()[1]).toBe('2'))
  expect(vote.settled()).toBe(false)
  vote.pick(0, '4')
  flush()
  expect(vote.settled()).toBe(true)
  vote.pick(0, '4')
  flush()
  expect(vote.settled()).toBe(false)
  vote.skip()
  flush()
  expect(vote.settled()).toBe(true)
})
