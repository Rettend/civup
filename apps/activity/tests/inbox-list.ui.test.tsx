import type { PlayerIdentity } from '../src/client/client/public-data'
import type { InboxItem } from '@civup/session'
import { createRouter } from '@solidjs/router'
import { render, screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { InboxList } from '../src/client/client/InboxList'
import { chooseLanguage } from '../src/client/client/preferences'

test('a friend request can be answered once its sender is known or could not be read', () => {
  chooseLanguage('en')
  const item = {
    id: 'request',
    event: 'friend_request',
    actionable: true,
    actionId: 'action',
    createdAt: 1000,
    payload: { fromPlayerId: 'p-ana' },
  } as unknown as InboxItem
  const [player, setPlayer] = createSignal<PlayerIdentity | null | undefined>(undefined)
  const Page = () => (
    <InboxList
      items={[item]}
      playerId="p-me"
      match={() => null}
      player={player}
      isNew={() => false}
      busy={() => false}
      failed={() => false}
      onOpenMatch={vi.fn()}
      onRespond={vi.fn()}
    />
  )
  window.history.replaceState(null, '', '/inbox')
  const Router = createRouter({ routes: [{ path: '/inbox', component: Page }] })
  render(() => <Router />)
  const disabled = () =>
    ['Accept', 'Decline'].map(name => screen.getByRole<HTMLButtonElement>('button', { name }).disabled)
  expect(disabled()).toEqual([true, true])
  setPlayer(null)
  flush()
  expect(disabled()).toEqual([false, false])
})
