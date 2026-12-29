/** @jsxImportSource @solidjs/web */

import { cleanup, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, expect, test } from 'vitest'
import { DraftView } from '../src/client/components/draft/DraftView'
import { draftStore, initDraft, resetDraft, updateDraft } from '../src/client/stores/draft-store'
import { setGridOpen } from '../src/client/stores/ui-store'
import { setAuthenticatedUser } from '../src/client/stores/user-store'
import { createActiveDraftState, fireUiEvent as fireEvent, renderUi as render, TEST_LEADER_IDS } from './ui-fixtures'

afterEach(() => {
  cleanup()
  resetDraft()
  setGridOpen(false)
  setAuthenticatedUser(null)
  flush()
})

function mountDraft() {
  const state = createActiveDraftState({
    formatId: '2v2',
    steps: [1, 2, 0].map(seat => ({ action: 'pick', seats: [seat], count: 1, timer: 90 })),
  })
  setAuthenticatedUser({ userId: 'host-1', displayName: 'Host Player', avatarUrl: null })
  initDraft(state, 'live', 'host-1', 0, null, null, { bans: {}, picks: {} }, null)
  setGridOpen(false)
  const { container } = render(() => <DraftView matchId={state.matchId} />)
  const pick = () => {
    const next = structuredClone(state)
    next.currentStepIndex = 1
    next.picks = [{ seatIndex: 1, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 }]
    next.availableCivIds = next.availableCivIds.filter(id => id !== TEST_LEADER_IDS.abrahamLincoln)
    updateDraft(next, 'live', 'host-1', [], null, null, { bans: {}, picks: {} }, null)
    flush()
  }
  return { container, pick }
}

test('another player picking keeps the host controls, seats and timeline mounted', () => {
  const { container, pick } = mountDraft()
  const revert = screen.getByRole('button', { name: 'Revert' })
  const controls = [revert, screen.getByRole('button', { name: 'Scrub' })]
  const steps = [...container.querySelectorAll('[data-current-step]')]
  const names = [...container.querySelectorAll('.slot-strip-team .cu-hover-anchor')]
  const seats = [...draftStore.state!.seats]
  expect(steps).toHaveLength(3)
  expect(names).toHaveLength(4)
  revert.focus()
  fireEvent.click(revert)
  expect(container.textContent).toContain('Click again to confirm.')
  pick()
  const detached = (nodes: Element[]) => nodes.filter(node => !node.isConnected).length
  expect({
    controls: detached(controls),
    steps: detached(steps),
    names: detached(names),
    seats: seats.filter((seat, index) => seat !== draftStore.state!.seats[index]).length,
    focused: document.activeElement === revert,
    armed: container.textContent?.includes('Click again to confirm.'),
  }).toEqual({ controls: 0, steps: 0, names: 0, seats: 0, focused: true, armed: true })
  expect(steps[1]?.getAttribute('data-current-step')).toBe('true')
  expect(container.querySelector('.slot-strip-team')?.textContent).toContain('Abraham Lincoln')
})

test('an open display menu survives another player picking', () => {
  const { pick } = mountDraft()
  fireEvent.click(screen.getByRole('button', { name: 'UI Scale' }))
  const menu = screen.getByRole('dialog', { name: 'UI scale settings' })
  pick()
  expect(screen.getByRole('dialog', { name: 'UI scale settings' })).toBe(menu)
})

test('a remote pick preserves the open leader grid, scroll position and hover', async () => {
  const { pick } = mountDraft()
  setGridOpen(true)
  flush()
  const card = screen.getByAltText('John Curtin').closest('button')!
  const viewport = card.closest('.overflow-y-auto')!
  viewport.scrollTop = 73
  fireEvent.mouseMove(card, { clientX: 120, clientY: 140 })
  const tooltip = await screen.findByRole('tooltip')
  expect(tooltip.textContent).toContain('John Curtin')
  pick()
  expect(card.isConnected).toBe(true)
  expect(viewport.scrollTop).toBe(73)
  expect(tooltip.isConnected).toBe(true)
})
