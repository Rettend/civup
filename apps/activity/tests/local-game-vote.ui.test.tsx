import type { PublicMatch } from '../src/client/client/public-data'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import LocalGamePage from '../src/client/client/LocalGamePage'
import { chooseLanguage } from '../src/client/client/preferences'
import { MATCH_4V4 } from '../src/client/gallery/fixtures'
import { localGameView } from '../src/client/gallery/fixtures-game'

const mocks = vi.hoisted(() => ({ request: vi.fn(), viewer: '' }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) =>
    command === 'companion_analysis'
      ? JSON.stringify({
          report: {
            coverage: { turns: [], gaps: [], failed: [] },
            players: [],
            events: [],
            ratings: Array.from({ length: 8 }, (_, slot) => ({
              slot,
              score: 61,
              parts: { economy: 11, timing: 0, expansion: 0, fighting: 0, front: 0 },
            })),
          },
          matchIds: ['m-4v4'],
        })
      : null,
  ),
}))
vi.mock('../src/client/platform/desktop-platform', () => ({
  desktopPlatform: { setLocale: async () => {} },
  isDesktop: () => true,
  isEmbedded: () => false,
}))
vi.mock('../src/client/platform/native-transport', async importOriginal => ({
  ...(await importOriginal<object>()),
  nativeApiRequest: mocks.request,
}))
vi.mock('../src/client/client/account', async importOriginal => ({
  ...(await importOriginal<object>()),
  account: () => ({ accountId: 'sample', playerId: mocks.viewer }),
}))
vi.mock('@civup/analyzer/postgame', async importOriginal => ({
  ...(await importOriginal<object>()),
  parseLocalPostgameReport: (report: unknown) => report,
}))
vi.mock('../src/client/client/game-outcome', async importOriginal => ({
  ...(await importOriginal<object>()),
  withEnding: (view: unknown) => view,
  withMatchResult: () => localGameView(),
}))

test('a recorded CivUp match asks in the Overview only, and looking at another player changes nothing', async () => {
  chooseLanguage('en')
  flush()
  localStorage.removeItem('civup.match-votes')
  const match: PublicMatch = { ...MATCH_4V4, completedAt: Date.now() - 1000 }
  const [viewer, , mate] = match.participants
  mocks.viewer = viewer!.playerId
  mocks.request.mockImplementation(async (_path: string, init?: object) =>
    init ? null : { open: true, picks: { 0: null, 1: null } },
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/matches/') ? Response.json(match) : new Response(null, { status: 404 }),
    ),
  )
  window.history.replaceState(null, '', '/game')
  const Router = createRouter({ routes: [{ path: '/game', component: () => <LocalGamePage id={'a'.repeat(64)} /> }] })
  const { container } = render(() => <Router />)
  const question = () => screen.queryByRole('region', { name: 'Who played best?' })
  await waitFor(() => expect(question()).toBeTruthy())
  const score = () => container.querySelector('.rt-score strong')?.textContent
  expect(score()).toBe('')
  const pressed = () => container.querySelector('.cu-vote [aria-pressed="true"]')?.textContent
  fireEvent.click(
    [...container.querySelectorAll('.cu-vote-team button')].find(b => b.textContent === mate!.displayName)!,
  )
  flush()
  expect(pressed()).toBe(mate!.displayName)
  fireEvent.click(container.querySelectorAll('.pg-players button')[3]!)
  await waitFor(() => expect(window.location.search).toContain('pacePlayer'))
  expect(pressed()).toBe(mate!.displayName)
  fireEvent.click(screen.getByText('Military'))
  await waitFor(() => expect(question()).toBeNull())
  fireEvent.click(screen.getByText('Overview'))
  await waitFor(() => expect(pressed()).toBe(mate!.displayName))
  expect(score()).toBe('')
  fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
  await waitFor(() => expect(score()).toBe('61'))
})
