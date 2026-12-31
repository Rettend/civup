import { createRouter } from '@solidjs/router'
import { render, screen, waitFor } from '@solidjs/testing-library'
import { invoke } from '@tauri-apps/api/core'
import { flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { civHash } from '../../../packages/civup-analyzer/src/civ-hash'
import { queryFixture } from '../../../packages/civup-analyzer/src/query.fixture'
import LocalGamePage from '../src/client/client/LocalGamePage'
import { PACE_CHARTS } from '../src/client/client/pace-review'
import { chooseLanguage } from '../src/client/client/preferences'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => new Promise(() => {})) }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true, isEmbedded: () => false }))

test('a recorded game holds the place of its header and charts while it loads, without visible text', () => {
  chooseLanguage('en')
  flush()
  window.history.replaceState(null, '', '/game')
  const Router = createRouter({ routes: [{ path: '/game', component: () => <LocalGamePage id={'a'.repeat(64)} /> }] })
  render(() => <Router />)
  const placeholder = screen.getByRole('status')
  expect(placeholder.getAttribute('aria-label')).toBeTruthy()
  expect(placeholder.textContent).toBe('')
  expect(placeholder.firstElementChild?.className).toBe('pg-game')
  expect(placeholder.querySelectorAll('.pg-chart')).toHaveLength(PACE_CHARTS.length)
})

test('saved team games show scores and wait for a confirmed winner to label them', async () => {
  for (const [count, ended] of [
    [6, false],
    [6, true],
    [4, false],
  ] as const) {
    const report = queryFixture(count)
    report.ratings = report.players.map(({ slot }) => ({
      slot,
      score: 71 - slot,
      parts: { economy: 21 - slot, timing: 0, expansion: 0, fighting: 0, front: 0 },
    }))
    const ending = {
      at: 1000,
      turn: 60,
      concession: true,
      winningTeam: 0,
      slots: report.players.map(p => p.identities[0]),
    }
    vi.mocked(invoke).mockResolvedValueOnce(
      JSON.stringify({ report, newestSaveAt: 1000, endings: ended ? [ending] : [] }),
    )
    window.history.replaceState(null, '', '/game')
    const Router = createRouter({ routes: [{ path: '/game', component: () => <LocalGamePage id={'a'.repeat(64)} /> }] })
    const view = render(() => <Router />)
    await waitFor(() => expect(view.container.querySelectorAll('.pg-players button')).toHaveLength(count))
    expect(view.container.querySelectorAll('.rt-chip')).toHaveLength(count)
    expect(view.container.querySelector('.rt-score strong')?.textContent).toBe('71')
    expect(view.container.querySelector('.rt-badge')?.textContent).toBe(ended ? 'MVP' : undefined)
    view.unmount()
  }
})

test('spawns are scored in a team game and only described in a free-for-all', async () => {
  for (const ffa of [false, true]) {
    const report = queryFixture(6)
    if (ffa) {
      report.pace!.mode = 'ffa'
      for (const player of report.players) player.identities[0]!.team = null
    }
    report.spawns = report.players.map(({ slot }) => ({
      slot,
      score: ffa ? null : 70 - slot * 8,
      parts: ffa ? null : { capital: 15 - slot * 5, cities: 5 - slot * 3 },
      enemyTiles: 12 + slot,
      water: 'coast',
      hills: 3 + slot,
      luxuries: [civHash('RESOURCE_SILK')],
      wonders: slot ? [] : [civHash('FEATURE_CRATER_LAKE')],
      spots: [{ plot: slot, water: 'dry', luxuries: [civHash('RESOURCE_TEA')] }],
    }))
    vi.mocked(invoke).mockResolvedValueOnce(JSON.stringify({ report, newestSaveAt: 1000, endings: [] }))
    window.history.replaceState(null, '', '/game')
    const Router = createRouter({ routes: [{ path: '/game', component: () => <LocalGamePage id={'a'.repeat(64)} /> }] })
    const view = render(() => <Router />)
    const table = await screen.findByRole('table', { name: 'Spawns' })
    const heads = [...table.querySelectorAll('[role=columnheader]')].map(node => node.textContent)
    const score = ffa ? [] : ['Score']
    expect(heads).toEqual(['Player', ...score, 'Capital', 'City spots', 'Natural wonder', 'Nearest enemy'])
    const rows = [...table.querySelectorAll('.sw-row:not(.sw-head)')]
    const cells = (row: Element) => [...row.querySelectorAll('[role=cell]')].map(node => node.textContent)
    expect(rows).toHaveLength(6)
    expect(cells(rows[0]!)).toEqual(
      ffa ? ['3', '', 'Crater Lake', '12 tiles'] : ['70', '3+15', '+5', 'Crater Lake', '12 tiles'],
    )
    const icons = [...rows[0]!.querySelectorAll('[role=cell] [aria-label], [role=cell] img')].map(
      node => node.getAttribute('aria-label') ?? node.getAttribute('alt'),
    )
    expect(icons).toEqual(expect.arrayContaining(['Coast', 'Hills', 'Silk', 'No fresh water', 'Tea']))
    expect(table.querySelectorAll('.rt-lane')).toHaveLength(ffa ? 0 : 12)
    view.unmount()
  }
})
