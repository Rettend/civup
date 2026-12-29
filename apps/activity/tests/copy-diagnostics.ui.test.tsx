import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { ActivityErrorPage, ActivityLoadingPage } from '../src/client/activity/activity-context'

afterEach(() => cleanup())

test('keeps diagnostics available while loading and confirms a successful copy', async () => {
  Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) })
  render(() => <ActivityLoadingPage />)
  expect(screen.getByText('Connecting to CivUp...')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }))
  expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
  expect(screen.getByRole('status').textContent).toBe('Diagnostics copied.')
})

test('labels the icon on hover and focus, and dismisses its tooltip with Escape', async () => {
  render(() => <ActivityLoadingPage />)
  const button = screen.getByRole('button', { name: 'Copy diagnostics' })
  expect(button.textContent).toBe('')
  expect(screen.queryByRole('tooltip')).toBeNull()
  fireEvent.pointerEnter(button.parentElement!)
  const tooltip = await screen.findByRole('tooltip')
  fireEvent.pointerEnter(tooltip)
  expect(screen.getByRole('tooltip').textContent).toBe('Copy diagnostics')
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  fireEvent.pointerLeave(button.parentElement!)
  fireEvent.pointerLeave(tooltip)
  fireEvent.focusIn(button)
  expect(await screen.findByRole('tooltip')).toBeTruthy()
  fireEvent.keyDown(button, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
})

test('offers selectable text if both clipboard methods fail, without hiding Retry', async () => {
  Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) } })
  const retry = vi.fn()
  render(() => <ActivityErrorPage message="Could not open the activity." onRetry={retry} />)
  fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }))
  const field = (await screen.findByRole('textbox', { name: 'Connection diagnostics' })) as HTMLTextAreaElement
  expect(field.readOnly).toBe(true)
  expect(field.value).toContain('CivUp connection diagnostics')
  field.focus()
  expect(field.selectionEnd).toBe(field.value.length)
  fireEvent.click(screen.getByRole('button', { name: 'Close diagnostics' }))
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(retry).toHaveBeenCalledOnce()
})
