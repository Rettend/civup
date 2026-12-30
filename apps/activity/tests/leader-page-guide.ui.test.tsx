import { createRouter } from '@solidjs/router'
import { render, screen, waitFor } from '@solidjs/testing-library'
import { expect, test, vi } from 'vite-plus/test'
import { getLeaders } from '@civup/game'
import * as benchmarks from '../src/client/client/benchmarks'
import LeadersPage from '../src/client/client/LeadersPage'

vi.mock('virtual:civup/leader-guide', () => ({ default: { speed: 'GAMESPEED_ONLINE', entries: [] } }))

test.each([
  ['hides', 10],
  ['shows', 0],
] as const)('a leader page %s the empty guide with %i games on the page', async (_, picks) => {
  const leader = getLeaders()[0]!
  vi.spyOn(benchmarks, 'loadBenchmarks').mockResolvedValue([])
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/matches')) return Response.json({ items: [], nextCursor: null })
    if (url.pathname.endsWith('/leaders')) {
      return Response.json({
        ready: true,
        completedMatchCount: 20,
        period: { label: 'Guide sample' },
        nextOffset: null,
        items: [{ leaderId: leader.id, leaderName: leader.name, picks, bans: 2, wins: 0, poolGames: 20 }],
      })
    }
    if (!url.pathname.endsWith(leader.id)) return Response.json({ error: 'Not found.' }, { status: 404 })
    return Response.json({
      leaderId: leader.id,
      scope: 'squad',
      season: { label: 'Season 1' },
      players: [],
      partners: [],
      opponents: [],
    })
  })
  window.history.replaceState(null, '', `/leaders/${leader.id}?scope=squad&season=${picks + 1}`)
  const Router = createRouter({ routes: [{ path: '/leaders/:leaderId?', component: LeadersPage }] })
  render(() => <Router />)
  await screen.findByText('Guide sample')
  if (picks) await waitFor(() => expect(screen.queryByText('Leader guide')).toBeNull())
  else await screen.findByText('No games with this leader yet.')
  expect(!!screen.queryByText('No games with this leader yet.')).toBe(!picks)
})
