import { screen, within } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import { LobbiesView } from '../src/client/client/LobbyBrowser'
import { renderUi as render } from './ui-fixtures'

const OFF_SEASON_NOTE = 'Ranked games are off until the next season starts. You can still play unranked games.'

function view(overrides: Partial<Parameters<typeof LobbiesView>[0]> = {}) {
  const onCreate = vi.fn()
  render(() => (
    <LobbiesView
      lobbies={[]}
      filter={undefined}
      loading={false}
      failed={false}
      more={false}
      createDisabled={false}
      onFilter={vi.fn()}
      onRefresh={vi.fn()}
      onMore={vi.fn()}
      onCreate={onCreate}
      {...overrides}
    />
  ))
  return onCreate
}

async function openCreateMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Create lobby' }))
  return await screen.findByRole('dialog', { name: 'Create lobby' })
}

test('new lobbies start as Ranked while a season is running', async () => {
  const user = userEvent.setup()
  const onCreate = view({ rankedAvailable: true })
  const menu = await openCreateMenu(user)
  expect(within(menu).getByRole('button', { name: 'Ranked' }).getAttribute('aria-pressed')).toBe('true')
  expect(within(menu).queryByText(OFF_SEASON_NOTE)).toBeNull()
  await user.click(within(menu).getByRole('button', { name: 'Create' }))
  expect(onCreate).toHaveBeenCalledWith('2v2', 'ranked', false)
})

test('a lobby can be created closed, so it is private from the start', async () => {
  const user = userEvent.setup()
  const onCreate = view({ rankedAvailable: true })
  const menu = await openCreateMenu(user)
  await user.click(within(menu).getByRole('switch', { name: 'Public lobby' }))
  expect(within(menu).getByRole('switch', { name: 'Private lobby' })).toBeTruthy()
  await user.click(within(menu).getByRole('button', { name: 'Create' }))
  expect(onCreate).toHaveBeenCalledWith('2v2', 'ranked', true)
})

test('between seasons Ranked is off, the reason is shown as text, and lobbies are created as Normal', async () => {
  const user = userEvent.setup()
  const onCreate = view({ rankedAvailable: false })
  const menu = await openCreateMenu(user)
  const ranked = within(menu).getByRole('button', { name: 'Ranked' })
  expect(ranked.hasAttribute('disabled')).toBe(true)
  expect(within(menu).getByRole('button', { name: 'Unranked' }).getAttribute('aria-pressed')).toBe('true')
  expect(within(menu).getByText(OFF_SEASON_NOTE)).toBeTruthy()
  await user.click(within(menu).getByRole('button', { name: 'Create' }))
  expect(onCreate).toHaveBeenCalledWith('2v2', 'normal', false)
})

test('filters and creation offer the same sizes and 4v4+ starts at four per team', async () => {
  const user = userEvent.setup()
  const filter = vi.fn()
  const create = view({ onFilter: filter })
  await user.click(await screen.findByRole('button', { name: '3v3' }))
  expect(filter).toHaveBeenCalledWith('3v3')
  await user.click(screen.getByRole('button', { name: '4v4+' }))
  expect(filter).toHaveBeenCalledWith('4v4')
  const menu = await openCreateMenu(user)
  await user.click(within(menu).getByRole('button', { name: '4v4+' }))
  await user.click(within(menu).getByRole('button', { name: 'Create' }))
  expect(create).toHaveBeenCalledWith('4v4', 'ranked', false)
})
