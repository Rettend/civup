import type userEvent from '@testing-library/user-event'
import { screen } from '@solidjs/testing-library'
import { vi } from 'vitest'

export async function chooseDropdown(user: ReturnType<typeof userEvent.setup>, label: string, option: string | RegExp) {
  const trigger = await screen.findByRole('combobox', { name: label })
  // Happy DOM has no layout; the real dropdown hides its popup until measured.
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
  await user.click(trigger)
  await user.click(await screen.findByRole('option', { name: option }))
}
