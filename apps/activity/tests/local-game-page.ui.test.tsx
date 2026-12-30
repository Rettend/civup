import { createRouter } from '@solidjs/router'
import { render, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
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
