import type { AccountUser } from '../src/client/client/account'
import type { ParentProps } from 'solid-js'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'

const mocks = vi.hoisted(() => ({ account: (): AccountUser | null => null, resolve: vi.fn() }))
vi.mock('../src/client/client/account', async original => ({
  ...(await original<typeof import('../src/client/client/account')>()),
  account: () => mocks.account(),
}))
vi.mock('../src/client/platform/session-resolver', () => ({ resolveSessionId: mocks.resolve }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true, isEmbedded: () => false }))
vi.mock('../src/client/components/ui/UiScaleController', () => ({ UiScaleController: () => null }))
vi.mock('../src/client/client/MatchSignIn', () => ({ MatchSignIn: () => <p>Sign in</p> }))
vi.mock('../src/client/client/ClientShell', () => ({
  default: (props: ParentProps) => (
    <>
      <a href="/lobby/second-room">Other match</a>
      {props.children}
    </>
  ),
}))

function deferred() {
  let resolve!: (value: string) => void
  let reject!: (error: Error) => void
  const promise = new Promise<string>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

test('legacy links track sign-in and route changes without untracked reads or stale redirects', async () => {
  const [actor, setActor] = createSignal<AccountUser | null>(null)
  mocks.account = actor
  const first = deferred(),
    second = deferred()
  mocks.resolve.mockImplementation((id: string) => (id === 'first-room' ? first.promise : second.promise))
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const capture = OBSERVE?.diagnostics.capture()
  if (!capture) throw new Error('Expected Solid development diagnostics')
  try {
    window.history.replaceState(null, '', '/lobby/first-room')
    const { default: App } = await import('../src/client/App')
    render(() => <App />)
    await screen.findByText('Sign in')
    expect(mocks.resolve).not.toHaveBeenCalled()
    setActor({
      accountId: 'account-one',
      playerId: 'player-one',
      discordId: 'player-one',
      displayName: 'Player One',
      avatarUrl: null,
      steamId: null,
      isModerator: false,
    })
    flush()
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledWith('first-room'))
    fireEvent.click(screen.getByRole('link', { name: 'Other match' }))
    flush()
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledWith('second-room'))
    first.resolve('stale-session')
    await first.promise
    flush()
    expect(window.location.pathname).toBe('/lobby/second-room')
    second.reject(new Error('Resolution failed'))
    await screen.findByRole('button', { name: 'Try again' })
    expect(capture.events.filter(event => event.code === 'STRICT_READ_UNTRACKED')).toEqual([])
  } finally {
    capture.stop()
  }
})
