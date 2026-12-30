import type { AnalysisView } from '../src/client/client/analysis-view'
import { createRouter } from '@solidjs/router'
import { render, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import * as benchmarks from '../src/client/client/benchmarks'
import { AnalysisExplorer } from '../src/client/client/MatchAnalysis'
import { chooseLanguage } from '../src/client/client/preferences'
import { concededView, unknownWinnerView } from '../src/client/gallery/fixtures-game'

const desktop = vi.hoisted(() => ({ embedded: false }))
vi.mock('../src/client/platform/desktop-platform', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/client/platform/desktop-platform')>()),
  isEmbedded: () => desktop.embedded,
}))

beforeEach(() => {
  chooseLanguage('en')
  flush()
  vi.spyOn(benchmarks, 'loadBenchmarks').mockResolvedValue([])
  vi.spyOn(benchmarks, 'benchmarkReferences').mockResolvedValue([])
})
afterEach(() => {
  desktop.embedded = false
  vi.restoreAllMocks()
})

function show(view: AnalysisView, pacePlayer?: string) {
  window.history.replaceState(null, '', '/game')
  const Page = () => <AnalysisExplorer view={view} teamMode search={{ pacePlayer }} update={() => {}} />
  const Router = createRouter({ routes: [{ path: '/game', component: Page }] })
  return render(() => <Router />).container
}
const slotOf = (view: AnalysisView, won: boolean) =>
  String(view.subjects.find(subject => (subject.placement === 1) === won)!.slot)

test('the header names the winner once and shows whether the selected player won', () => {
  const view = concededView()
  const lost = show(view, slotOf(view, false))
  expect(lost.querySelectorAll('.pg-game')).toHaveLength(1)
  expect(lost.querySelector('.pg-game-winner')!.textContent).toMatch(/ won$/)
  expect(lost.querySelector('.pg-game')!.getAttribute('data-result')).toBe('loss')
  expect(lost.querySelector('.pg-player-result strong')!.textContent).toBe('Defeat')
  expect(lost.querySelector('.pg-head')).toBeNull()
  const won = show(view, slotOf(view, true))
  expect(won.querySelector('.pg-player-result strong')!.textContent).toBe('Victory')
})

test('without a known winner the header keeps the turn, the mode and the players', () => {
  const page = show(unknownWinnerView())
  expect(page.querySelector('.pg-game-winner')).toBeNull()
  expect(page.querySelector('.pg-player-result')).toBeNull()
  expect(page.querySelector('.pg-game')!.hasAttribute('data-compact')).toBe(true)
  expect(page.querySelector('.pg-game-facts')!.textContent).toMatch(/^Turn \d+\dv\d$/)
  expect(page.querySelector('.pg-players')).toBeTruthy()
})

test('the review inside Discord keeps its own player banner', () => {
  desktop.embedded = true
  const page = show(concededView())
  expect(page.querySelector('.pg-head')).toBeTruthy()
  expect(page.querySelector('.pg-game, .pg-strip')).toBeNull()
  expect(screen.getByRole('combobox', { name: 'Player' })).toBeTruthy()
})
