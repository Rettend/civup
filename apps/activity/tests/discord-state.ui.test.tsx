import type { DiscordSnapshot } from '../src/client/platform/native-voice'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { createDiscordState } from '../src/client/client/discord-state'
import { DiscordSocialPanel } from '../src/client/client/DiscordSocialPanel'
import { chooseLanguage } from '../src/client/client/preferences'
import { deferred, discordSnapshot } from './voice-fixtures'

beforeEach(() => {
  chooseLanguage('en')
})
function friend(name: string) {
  return {
    relationshipId: `relationship-${name}`,
    displayName: name,
    username: name.toLowerCase(),
    avatarUrl: null,
    kind: 'friend' as const,
    online: true,
    playing: false,
    operations: [],
  }
}
test('an A snapshot read resolving after a B event cannot restore A friends across random owner replacement', async () => {
  const reading = deferred<DiscordSnapshot>()
  let receive!: (snapshot: DiscordSnapshot) => void
  const state = createDiscordState({
    snapshot: () => reading.promise,
    subscribe: async callback => {
      receive = callback
      return vi.fn(() => {})
    },
  })
  state.identify('account-one')
  render(() => <DiscordSocialPanel snapshot={state.snapshot()} pending={false} failed={false} onAction={() => {}} />)
  const starting = state.start()
  await waitFor(() => expect(receive).toBeTypeOf('function'))
  receive(discordSnapshot({ revision: 12, ownerId: 'owner-new', friends: [friend('Jun')] }))
  await screen.findByText('Jun')
  reading.resolve(discordSnapshot({ revision: 11, ownerId: 'owner-old', friends: [friend('Rye')] }))
  await starting
  flush()
  expect(screen.queryByText('Rye')).toBeNull()
  expect(screen.getByText('Jun')).toBeTruthy()
  expect(state.current()?.ownerId).toBe('owner-new')
  state.dispose()
})
test('account replacement clears rendered friends immediately and fences an old-account pending read', async () => {
  const oldRead = deferred<DiscordSnapshot>()
  const newRead = deferred<DiscordSnapshot>()
  const snapshot = vi.fn().mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise)
  let receive!: (snapshot: DiscordSnapshot) => void
  const state = createDiscordState({
    snapshot,
    subscribe: async callback => {
      receive = callback
      return vi.fn(() => {})
    },
  })
  state.identify('account-one')
  render(() => <DiscordSocialPanel snapshot={state.snapshot()} pending={false} failed={false} onAction={() => {}} />)
  const starting = state.start()
  await waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1))
  receive(discordSnapshot({ friends: [friend('Rye')] }))
  await screen.findByText('Rye')
  state.identify('account-two')
  flush()
  expect(screen.queryByText('Rye')).toBeNull()
  receive(discordSnapshot({ revision: 4, ownerId: 'owner-two', accountId: 'account-two', friends: [friend('Jun')] }))
  newRead.resolve(
    discordSnapshot({ revision: 4, ownerId: 'owner-two', accountId: 'account-two', friends: [friend('Jun')] }),
  )
  oldRead.resolve(discordSnapshot({ revision: 2, friends: [friend('Rye')] }))
  await starting
  await screen.findByText('Jun')
  expect(screen.queryByText('Rye')).toBeNull()
  state.dispose()
})
test('a listener that completes registration after disposal is removed without reading or repopulating friends', async () => {
  const registration = deferred<() => void>()
  const cleanup = vi.fn()
  const snapshot = vi.fn(async () => discordSnapshot({ friends: [friend('Rye')] }))
  const state = createDiscordState({ snapshot, subscribe: () => registration.promise })
  state.identify('account-one')
  const starting = state.start()
  state.dispose()
  registration.resolve(cleanup)
  await starting
  expect(cleanup).toHaveBeenCalledTimes(1)
  expect(snapshot).not.toHaveBeenCalled()
  expect(state.current()).toBeNull()
})

test('refresh after a failed listener registration restores both the snapshot and live updates', async () => {
  let receive!: (snapshot: DiscordSnapshot) => void
  const cleanup = vi.fn()
  const subscribe = vi
    .fn(async (callback: typeof receive) => {
      receive = callback
      return cleanup
    })
    .mockRejectedValueOnce({ code: 'sdk_failed' })
  const state = createDiscordState({ snapshot: async () => discordSnapshot(), subscribe })
  state.identify('account-one')
  await state.start()
  flush()
  expect(state.failed()).toBe(true)
  await state.refresh()
  flush()
  expect(state.failed()).toBe(false)
  expect(subscribe).toHaveBeenCalledTimes(2)
  receive(discordSnapshot({ revision: 2, callStatus: 'connected' }))
  flush()
  expect(state.snapshot()?.callStatus).toBe('connected')
  state.dispose()
  expect(cleanup).toHaveBeenCalledTimes(1)
})

test('a same-revision refresh clears a failed read after an event without accepting stale owners, accounts or tickets', async () => {
  const reading = deferred<DiscordSnapshot>()
  let receive!: (snapshot: DiscordSnapshot) => void
  const snapshot = vi.fn().mockReturnValueOnce(reading.promise)
  const state = createDiscordState({
    snapshot,
    subscribe: async callback => {
      receive = callback
      return () => {}
    },
  })
  state.identify('account-one')
  const starting = state.start()
  await waitFor(() => expect(snapshot).toHaveBeenCalledTimes(1))
  const accepted = discordSnapshot({ revision: 4, friends: [friend('Rye')] })
  receive(accepted)
  reading.reject({ code: 'sdk_failed' })
  await starting
  flush()
  expect(state.failed()).toBe(true)
  for (const rejected of [
    { ...accepted, revision: 3 },
    { ...accepted, ownerId: 'stale-owner' },
    { ...accepted, accountId: 'other-account' },
    { ...accepted, playerId: 'other-player' },
    { ...accepted, voiceIntentTicket: 'stale-ticket' },
  ]) {
    snapshot.mockResolvedValueOnce(rejected)
    await state.refresh()
    flush()
    expect(state.failed()).toBe(true)
    expect(state.current()).toBe(accepted)
  }
  state.receipt(accepted.ownerId, { revision: 5, voiceIntentTicket: 'newer-receipt-ticket' })
  snapshot.mockResolvedValueOnce({ ...accepted })
  await state.refresh()
  flush()
  expect(state.failed()).toBe(false)
  expect(state.current()).toBe(accepted)
  expect(state.currentIntent()?.voiceIntentTicket).toBe('newer-receipt-ticket')
  state.dispose()
})

test('a newer native account event arriving before the shared account refresh clears old rows and can be reread for that account', async () => {
  let receive!: (snapshot: DiscordSnapshot) => void
  const snapshot = vi.fn(async () => discordSnapshot({ revision: 1, friends: [friend('Rye')] }))
  const state = createDiscordState({
    snapshot,
    subscribe: async callback => {
      receive = callback
      return () => {}
    },
  })
  state.identify('account-one')
  render(() => <DiscordSocialPanel snapshot={state.snapshot()} pending={false} failed={false} onAction={() => {}} />)
  await state.start()
  await screen.findByText('Rye')
  const next = discordSnapshot({
    revision: 5,
    ownerId: 'owner-two',
    accountId: 'account-two',
    friends: [friend('Jun')],
  })
  receive(next)
  flush()
  expect(screen.queryByText('Rye')).toBeNull()
  expect(screen.queryByText('Jun')).toBeNull()
  snapshot.mockResolvedValue(next)
  state.identify('account-two')
  await screen.findByText('Jun')
  expect(screen.queryByText('Rye')).toBeNull()
  state.dispose()
})

test('voice snapshots do not replace a focused Discord relationship action or change its stored-CivUp scope', async () => {
  const first = discordSnapshot({ friends: [{ ...friend('Rye'), operations: ['block'] }] })
  const state = createDiscordState({ snapshot: async () => first, subscribe: async () => () => {} })
  state.identify('account-one')
  render(() => <DiscordSocialPanel snapshot={state.snapshot()} pending={false} failed={false} onAction={() => {}} />)
  await state.start()
  fireEvent.click(await screen.findByRole('button', { name: 'Friend options' }))
  flush()
  const block = await screen.findByRole('button', { name: 'Block on Discord' })
  fireEvent.click(screen.getByRole('button', { name: 'Add friend' }))
  flush()
  expect(screen.getByLabelText('Discord username')).toHaveProperty('maxLength', 64)
  block.focus()
  state.receive(
    discordSnapshot({
      ...first,
      revision: 2,
      callStatus: 'connected',
      friends: [{ ...first.friends[0]!, online: false }],
    }),
  )
  flush()
  expect(screen.getByRole('button', { name: 'Block on Discord' })).toBe(block)
  expect(document.activeElement).toBe(block)
  expect(screen.queryByText('This changes your block on Discord, not only CivUp.')).toBeNull()
  fireEvent.click(block)
  flush()
  expect(screen.getByText('Block this person on Discord? This also affects your Discord account.')).toBeTruthy()
  state.dispose()
})

test('receipts order only tickets: an equal-revision full snapshot still delivers friends and call state', async () => {
  const state = createDiscordState({ snapshot: async () => discordSnapshot(), subscribe: async () => () => {} })
  state.identify('account-one')
  render(() => <DiscordSocialPanel snapshot={state.snapshot()} pending={false} failed={false} onAction={() => {}} />)
  await state.start()
  expect(state.receipt('owner-one', { revision: 5, voiceIntentTicket: 'ticket-five' })).toBe(true)
  state.receive(discordSnapshot({ revision: 3, friends: [friend('Rye')] }))
  await screen.findByText('Rye')
  expect(state.currentIntent()?.voiceIntentTicket).toBe('ticket-five')
  state.receive(
    discordSnapshot({
      revision: 5,
      voiceIntentTicket: 'ticket-five',
      callStatus: 'connected',
      friends: [friend('Jun')],
    }),
  )
  await screen.findByText('Jun')
  expect(screen.queryByText('Rye')).toBeNull()
  expect(state.current()?.callStatus).toBe('connected')
  expect(state.receipt('owner-one', { revision: 4, voiceIntentTicket: 'stale-join' })).toBe(false)
  state.receive(discordSnapshot({ revision: 6, ownerId: 'owner-two', friends: [] }))
  expect(state.receipt('owner-one', { revision: 8, voiceIntentTicket: 'foreign-owner' })).toBe(false)
  expect(state.currentIntent()?.ownerId).toBe('owner-two')
  state.dispose()
})

test('a full snapshot older than a newer receipt cannot replace its owner, even if it is newer than the last full frame', async () => {
  const state = createDiscordState({ snapshot: async () => discordSnapshot(), subscribe: async () => () => {} })
  state.identify('account-one')
  await state.start()
  state.receipt('owner-one', { revision: 5, voiceIntentTicket: 'ticket-five' })
  state.receive(discordSnapshot({ revision: 4, ownerId: 'random-older-owner', friends: [friend('Rye')] }))
  expect(state.current()?.ownerId).toBe('owner-one')
  expect(state.currentIntent()?.voiceIntentTicket).toBe('ticket-five')
  state.dispose()
})
