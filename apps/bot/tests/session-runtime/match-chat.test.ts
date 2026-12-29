import type { ChatContext } from '../../src/session-runtime/match-chat.ts'
import { expect, test } from 'bun:test'
import { MatchChat } from '../../src/session-runtime/match-chat.ts'

const host = '100000000000000001',
  participant = '100000000000000002',
  spectator = '100000000000000003',
  moderator = '100000000000000004'
const context: ChatContext = {
  sessionId: 'session',
  hostId: host,
  participants: [host, participant],
  cancelled: false,
}
const player = (id: string) => ({ playerId: id, username: 'player', displayName: 'Player', avatarUrl: null })
function setup() {
  const data = new Map<string, unknown>()
  let reads = 0
  const storage = {
    get: async (key: string) => {
      reads++
      return data.get(key)
    },
    put: async (key: string, value: unknown) => {
      data.set(key, structuredClone(value))
    },
  } as unknown as DurableObjectStorage
  return { chat: new MatchChat(storage), data, reads: () => reads }
}

test("history author filtering and broadcast removal sets reuse each operation's loaded chat state", async () => {
  const { chat, reads } = setup()
  const result = await chat.apply(context, player(host), false, {
    type: 'chat-moderate',
    sequence: 1,
    action: 'remove',
    targetId: spectator,
    reason: 'Removed',
  })
  expect(result.removedPlayerIds).toEqual(new Set([spectator]))
  expect(reads()).toBe(1)
  await chat.apply(context, player(host), false, { type: 'chat-send', sequence: 2, text: 'Hello' })
  expect(reads()).toBe(2)
  const history = await chat.read(context, participant, false, undefined, 40, async authors => {
    expect(authors).toEqual([host])
    return new Set([host])
  })
  expect(history).toMatchObject({ type: 'chat-history', messages: [] })
  expect(reads()).toBe(3)
})

test('spectators can chat without receiving draft intent; unauthorized moderation is rejected', async () => {
  const { chat } = setup()
  await chat.apply(context, player(spectator), false, {
    type: 'chat-send',
    sequence: 1,
    text: '<script>plain text</script>',
  })
  const history = await chat.read(context, participant, false)
  expect(history.type).toBe('chat-history')
  expect(JSON.stringify(history)).toContain('<script>plain text</script>')
  expect(JSON.stringify(history)).not.toMatch(/previews|civPool|draftState/)
  await expect(
    chat.apply(context, player(spectator), false, {
      type: 'chat-moderate',
      sequence: 2,
      action: 'restrict',
      targetId: participant,
      reason: 'Reason',
    }),
  ).rejects.toMatchObject({ status: 403 })
  await expect(
    chat.apply(context, player(participant), false, {
      type: 'chat-moderate',
      sequence: 1,
      action: 'restrict',
      targetId: host,
      reason: 'Reason',
    }),
  ).rejects.toMatchObject({ status: 403 })
})

test('moderation checks current roster roles, logs actions, and distinguishes personal mute from match-wide restrictions', async () => {
  const { chat } = setup()
  await chat.apply(context, player(participant), false, {
    type: 'chat-moderate',
    sequence: 1,
    action: 'restrict',
    targetId: spectator,
    reason: 'Please stop flooding chat.',
  })
  await expect(
    chat.apply(context, player(spectator), false, { type: 'chat-send', sequence: 1, quickKey: 'two_minutes' }),
  ).rejects.toMatchObject({ status: 403 })
  expect((await chat.read(context, spectator, false)).type).toBe('chat-history')
  await expect(
    chat.apply({ ...context, participants: [host, participant, spectator] }, player(participant), false, {
      type: 'chat-moderate',
      sequence: 2,
      action: 'remove',
      targetId: spectator,
      reason: 'Changed role',
    }),
  ).rejects.toMatchObject({ status: 403 })
  await chat.apply(context, player(host), false, {
    type: 'chat-moderate',
    sequence: 1,
    action: 'remove',
    targetId: participant,
    reason: 'Host restriction',
  })
  await expect(chat.read(context, participant, false)).rejects.toMatchObject({ status: 403 })
  await chat.apply(context, player(moderator), true, {
    type: 'chat-moderate',
    sequence: 1,
    action: 'restore',
    targetId: participant,
    reason: 'Reviewed',
  })
  const log = await chat.audit(context, host, false)
  expect(log.map(entry => entry.action)).toEqual(['restore', 'remove', 'restrict'])
  await expect(chat.audit(context, spectator, false)).rejects.toMatchObject({ status: 403 })
})

test('exact latest retries do not duplicate broadcasts, stale/conflicting sequences and floods are rejected', async () => {
  const { chat } = setup()
  const message = { type: 'chat-send', sequence: 1, quickKey: 'hosting_now' }
  expect((await chat.apply(context, player(host), false, message, 100000)).event?.type).toBe('chat-message')
  expect(await chat.apply(context, player(host), false, message, 100001)).toMatchObject({
    ack: { alreadyApplied: true },
    event: null,
  })
  expect(
    await chat.apply(context, player(host), false, { quickKey: 'hosting_now', sequence: 1, type: 'chat-send' }, 100002),
  ).toMatchObject({ ack: { alreadyApplied: true }, event: null })
  await expect(
    chat.apply(context, player(host), false, { ...message, text: 'Different' }, 100002),
  ).rejects.toMatchObject({ status: 409 })
  for (let sequence = 2; sequence <= 6; sequence++)
    await chat.apply(context, player(host), false, { ...message, sequence }, 100003)
  await expect(chat.apply(context, player(host), false, { ...message, sequence: 7 }, 100004)).rejects.toMatchObject({
    status: 429,
  })
  await expect(chat.apply(context, player(host), false, { ...message, sequence: 1 }, 111000)).rejects.toMatchObject({
    status: 409,
  })
})

test('chat storage and paging stay bounded, deleted text is erased, postgame history survives without reopening a cancelled chat', async () => {
  const { chat, data } = setup()
  for (let sequence = 1; sequence <= 180; sequence++) {
    await chat.apply(
      context,
      player(host),
      false,
      { type: 'chat-send', sequence, text: `${sequence} ${'x'.repeat(400)}` },
      sequence * 2000,
    )
  }
  expect(new TextEncoder().encode(JSON.stringify([...data.values()])).length).toBeLessThan(101000)
  const history = await chat.read(context, host, false)
  if (history.type !== 'chat-history') throw new Error('Expected history')
  expect(history.messages).toHaveLength(40)
  expect(history.nextBefore).toBeNumber()
  await chat.apply(
    context,
    player(moderator),
    true,
    {
      type: 'chat-moderate',
      sequence: 1,
      action: 'delete_message',
      targetId: host,
      messageId: history.messages[0]!.id,
      reason: 'Removed',
    },
    500000,
  )
  const deleted = await chat.read({ ...context, cancelled: true }, host, false)
  if (deleted.type !== 'chat-history') throw new Error('Expected history')
  expect(deleted.messages[0]).toMatchObject({ deleted: true, text: null, quickKey: null })
  await expect(
    chat.apply(
      { ...context, cancelled: true },
      player(host),
      false,
      { type: 'chat-send', sequence: 181, text: 'not accepted' },
      500000,
    ),
  ).rejects.toMatchObject({ status: 403 })
  await expect(
    chat.apply(context, player(host), false, { type: 'chat-send', sequence: 181, text: '🛡'.repeat(300) }, 500000),
  ).rejects.toMatchObject({ status: 400 })
})

test('writer limits keep room state bounded without preventing the current host from moderating a full spectator chat', async () => {
  const { chat, data } = setup()
  for (let index = 0; index < 256; index++) {
    await chat.apply(
      context,
      player(String(200000000000000000n + BigInt(index))),
      false,
      { type: 'chat-send', sequence: 1, quickKey: 'two_minutes' },
      index * 1000,
    )
  }
  await expect(
    chat.apply(
      context,
      player('300000000000000001'),
      false,
      { type: 'chat-send', sequence: 1, text: 'overflow' },
      300000,
    ),
  ).rejects.toMatchObject({ status: 409 })
  expect(
    (
      await chat.apply(
        context,
        player(host),
        false,
        {
          type: 'chat-moderate',
          sequence: 1,
          action: 'restrict',
          targetId: '200000000000000001',
          reason: 'Host can still moderate',
        },
        300000,
      )
    ).event,
  ).toMatchObject({ type: 'chat-moderated' })
  expect(new TextEncoder().encode(JSON.stringify([...data.values()])).length).toBeLessThan(101000)
})

test('the room send cap bounds many actors without blocking moderation, and malformed payloads do not advance a sequence', async () => {
  const { chat } = setup()
  for (let index = 0; index < 30; index++) {
    await chat.apply(
      context,
      player(String(200000000000000000n + BigInt(index))),
      false,
      { type: 'chat-send', sequence: 1, text: 'Hello' },
      100000,
    )
  }
  await expect(
    chat.apply(context, player(spectator), false, { type: 'chat-send', sequence: 1, text: 'Busy' }, 100000),
  ).rejects.toMatchObject({ status: 429 })
  expect(
    (
      await chat.apply(
        context,
        player(host),
        false,
        { type: 'chat-moderate', sequence: 1, action: 'restrict', targetId: spectator, reason: 'Pause' },
        100000,
      )
    ).event?.type,
  ).toBe('chat-moderated')
  for (const command of [
    { text: 'Hello', quickKey: '' },
    { text: 5, quickKey: 'two_minutes' },
    { text: 'Hello', quickKey: false },
  ]) {
    await expect(
      chat.apply(context, player(participant), false, { type: 'chat-send', sequence: 1, ...command }, 111000),
    ).rejects.toMatchObject({ status: 400 })
  }
  expect(
    (
      await chat.apply(
        context,
        player(participant),
        false,
        { type: 'chat-send', sequence: 1, quickKey: 'two_minutes' },
        111000,
      )
    ).ack,
  ).toMatchObject({ nextSequence: 2 })
})
