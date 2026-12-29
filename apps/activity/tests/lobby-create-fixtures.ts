import type userEvent from '@testing-library/user-event'
import { screen, within } from '@solidjs/testing-library'

/** Opens Create lobby, picks the mode and the match type (Normal unless given), and submits. */
export async function createLobby(
  user: ReturnType<typeof userEvent.setup>,
  choice: { mode?: string; playType?: 'Unranked' | 'Ranked' } = {},
) {
  await user.click(await screen.findByRole('button', { name: 'Create lobby' }))
  const menu = await screen.findByRole('dialog', { name: 'Create lobby' })
  if (choice.mode) await user.click(within(menu).getByRole('button', { name: choice.mode }))
  // New lobbies start as Ranked while a season runs, so tests that want a Normal lobby choose it.
  await user.click(within(menu).getByRole('button', { name: choice.playType ?? 'Unranked' }))
  await user.click(within(menu).getByRole('button', { name: 'Create' }))
}
