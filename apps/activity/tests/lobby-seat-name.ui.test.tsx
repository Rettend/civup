import { fireEvent, render, screen } from '@solidjs/testing-library'
import { expect, test } from 'vitest'
import { LobbySeats } from '../src/client/client/LobbyCard'

test('hovering a player in a lobby card shows their name', async () => {
  const seat = { key: 'a', filled: true, name: 'Ana', avatarUrl: 'https://example.test/a.png', team: null, own: false }
  const { container } = render(() => <LobbySeats seats={[seat]} />)
  fireEvent.pointerEnter(container.querySelector('.lobby-seat img')!.parentElement!, { pointerType: 'mouse' })
  expect((await screen.findByRole('tooltip')).textContent).toBe('Ana')
})
