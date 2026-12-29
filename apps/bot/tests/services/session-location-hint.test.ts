import { describe, expect, mock, test } from 'bun:test'
import { withSessionLocationHint } from '../../src/services/location-hint.ts'
import { SessionDO } from '../../src/session-runtime/session-do.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createFakeDurableObjectState } from '../helpers/session-runtime.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}))

function recordingNamespace() {
  const contacts: unknown[] = []
  const namespace = {
    idFromName: (name: string) => name,
    get: (id: string, options?: unknown) => {
      contacts.push([id, options])
      return { fetch: async () => new Response(null, { status: 404 }) }
    },
  } as unknown as DurableObjectNamespace
  return { namespace, contacts }
}

describe('session location hint', () => {
  test.each([undefined, '', 'europe'])('leaves the bindings alone when the setting is %p', value => {
    const env = { SessionDO: recordingNamespace().namespace, SESSION_LOCATION_HINT: value }
    expect(withSessionLocationHint(env)).toBe(env)
  })

  test('is passed when a socket reaches a session', async () => {
    const { default: worker } = await import('../../src/index.ts')
    const { namespace, contacts } = recordingNamespace()
    await worker.fetch!(
      new Request('https://bot.local/parties/session/match-1') as Parameters<NonNullable<typeof worker.fetch>>[0],
      { SessionDO: namespace, SESSION_LOCATION_HINT: 'eeur' } as unknown as Parameters<
        NonNullable<typeof worker.fetch>
      >[1],
      {} as ExecutionContext,
    )
    expect(contacts).toEqual([['match-1', { locationHint: 'eeur' }]])
  })

  test('is passed when one session object reaches another', async () => {
    const { namespace, contacts } = recordingNamespace()
    const { sqlite } = await createTestDatabase()
    try {
      const room = new SessionDO(createFakeDurableObjectState(), {
        DB: createSqliteD1Database(sqlite),
        KV: createTestKv(),
        SessionDO: namespace,
        SESSION_LOCATION_HINT: ' EEUR ',
      } as unknown as Cloudflare.Env)
      await room.fetch(
        new Request('https://session.local/commands/standalone-admission', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: 'new-session',
            actor: { userId: '1', displayName: null, avatarUrl: null },
          }),
        }),
      )
      expect(contacts).toEqual([['new-session', { locationHint: 'eeur' }]])
    } finally {
      sqlite.close()
    }
  })
})
