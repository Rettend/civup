import type { Env } from '../../src/env.ts'
import { afterEach, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createDb } from '@civup/db'
import { CIVUP_ACTIVITY_USER_ID_HEADER, CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { registerUploadRoutes } from '../../src/routes/uploads.ts'
import { reserveUploadInitialization } from '../../src/services/uploads/initialization.ts'
import { recordInitializedMultipartUpload, recoverStaleAutosaveUploads } from '../../src/services/uploads/multipart.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

const SECRET = 'synthetic-upload-init-secret'
const metadata = {
  fileName: 'recording.zip',
  fileSizeBytes: 1,
  contentType: 'application/zip',
  channelId: null,
  matchId: null,
}
const closes: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of closes.splice(0)) await close()
})

test('a lost init acknowledgement is recovered by request ID, including normalized metadata', async () => {
  const h = await harness()
  // Intentionally discard the first HTTP response, like a process dying before saving its ID.
  expect((await h.init('lost-ack')).status).toBe(200)
  h.restart()
  const recovered = await h.init('lost-ack', {
    fileName: ' recording.zip ',
    contentType: 'APPLICATION/ZIP; charset=utf-8',
  })
  expect(recovered.status).toBe(200)
  expect(await recovered.json<any>()).toEqual({
    ok: true,
    id: h.receipt('lost-ack')!.upload_id,
    requestId: 'lost-ack',
    partSizeBytes: 80 * 1024 * 1024,
    status: 'pending_upload',
  })
  expect(recovered.headers.get('Cache-Control')).toBe('private, no-store')
  expect(h.bucket.creates).toBe(1)
  expect(h.count('autosave_uploads')).toBe(1)
  expect(h.count('autosave_upload_init_receipts')).toBe(1)
})

test('concurrent exact init requests reserve one catalog row and call R2 create once', async () => {
  const h = await harness()
  const held = h.bucket.holdCreate()
  const original = h.init('concurrent')
  await held.started
  const retry = await h.init('concurrent')
  expect(retry.status).toBe(202)
  expect(retry.headers.get('Retry-After')).toBe('2')
  const inFlight = await retry.json<any>()
  expect(inFlight.status).toBe('initializing')
  expect(h.count('autosave_uploads')).toBe(1)
  expect(h.bucket.creates).toBe(1)
  held.release()
  const ready = await (await original).json<any>()
  expect(ready.id).toBe(inFlight.id)
  expect(ready.status).toBe('pending_upload')
})

test('conflicting metadata never changes an in-flight receipt or its quota reservation', async () => {
  const h = await harness()
  const held = h.bucket.holdCreate()
  const original = h.init('conflict')
  await held.started
  for (const change of [
    { fileSizeBytes: 2 },
    { fileName: 'different.zip' },
    { contentType: 'application/x-zip-compressed' },
    { channelId: 'different' },
    { matchId: 'different' },
  ])
    expect((await h.init('conflict', change)).status).toBe(409)
  expect(h.receipt('conflict')!.metadata_json).toBe(JSON.stringify(metadata))
  expect(h.count('autosave_uploads')).toBe(1)
  expect(h.bucket.creates).toBe(1)
  held.release()
  expect((await original).status).toBe(200)
})

test('request IDs are owner-scoped and never reveal another uploader ticket', async () => {
  const h = await harness()
  const owner = await (await h.init('shared-key')).json<any>()
  const other = await (await h.init('shared-key', {}, 'other')).json<any>()
  expect(other.id).not.toBe(owner.id)
  expect(h.receipt('shared-key', 'other')!.upload_id).toBe(other.id)
  expect(
    (
      await h.request(
        `/api/uploads/autosaves/${owner.id}/parts/1`,
        { method: 'PUT', body: new Uint8Array([1]) },
        'other',
      )
    ).status,
  ).toBe(403)
  expect((await h.init('shared-key', {}, null)).status).toBe(401)
  expect(h.count('autosave_uploads')).toBe(2)
})

test('keyed retries consume quota exactly once and new over-quota receipts roll back atomically', async () => {
  const h = await harness()
  const first = await (await h.init('quota')).json<any>()
  expect((await h.init('quota')).status).toBe(200)
  expect((await h.init('another')).status).toBe(429)
  expect(h.count('autosave_upload_init_receipts')).toBe(1)
  await h.abort(first.id)
  h.sqlite.run(
    `WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<100) INSERT INTO autosave_uploads(id,uploaded_at,uploader_user_id,file_name,file_size_bytes,r2_key,status) SELECT 'quota-'||v,0,'owner','synthetic.zip',1,'quota/'||v,'uploaded' FROM n`,
  )
  expect((await h.init('over-count')).status).toBe(413)
  expect(h.receipt('over-count')).toBeNull()
  // A consumed terminal key is still a lookup, even when the owner is at its quota.
  expect((await (await h.init('quota')).json<any>()).status).toBe('closed')
  expect(h.bucket.creates).toBe(1)
})

test('completed, aborted and deleted receipts remain consumed and cannot recreate an upload', async () => {
  const h = await harness()
  const active = await (await h.init('completed')).json<any>()
  h.sqlite.run(
    `INSERT INTO game_attempts (id,session_id,match_id,ordinal,session_version,settings_revision,roster_hash,settings_hash,mapping_json,approved_by,command_key,command_hash,created_at) VALUES ('synthetic-attempt','synthetic-session','synthetic-match',1,1,1,'r','s','[]','owner','approve','hash',0)`,
  )
  h.sqlite.run(
    `INSERT INTO game_artifacts (id,attempt_id,upload_id,contributed_by,expected_sha256,byte_length,source_kind,capture_version,created_at) VALUES ('synthetic-artifact','synthetic-attempt',?,'owner',?,1,'autosave-zip','synthetic',0)`,
    [active.id, 'a'.repeat(64)],
  )
  expect(
    (
      await h.request(`/api/uploads/autosaves/${active.id}/parts/1`, {
        method: 'PUT',
        body: new Uint8Array([1]),
        headers: { 'Content-Length': '1' },
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await h.request(`/api/uploads/autosaves/${active.id}/complete`, {
        method: 'POST',
        body: JSON.stringify({ parts: [{ partNumber: 1, etag: 'part' }] }),
      })
    ).status,
  ).toBe(200)
  expect((await (await h.init('completed')).json<any>()).status).toBe('uploaded')
  expect(h.count('game_analysis_jobs')).toBe(1)
  h.sqlite.run('DELETE FROM autosave_uploads WHERE id=?', [active.id])
  expect((await (await h.init('completed')).json<any>()).status).toBe('deleted')
  const aborted = await (await h.init('aborted')).json<any>()
  await h.abort(aborted.id)
  const replay = await (await h.init('aborted')).json<any>()
  expect(replay).toMatchObject({ id: aborted.id, status: 'closed' })
  expect(h.bucket.creates).toBe(2)
  expect(h.count('autosave_uploads')).toBe(0)
  expect(h.count('game_analysis_jobs')).toBe(1)
})

test('D1 commit acknowledgement loss keeps one receipt and reservation without issuing a second create', async () => {
  const h = await harness({ loseReservationAck: true })
  expect((await h.init('d1-ack')).status).toBe(500)
  const id = h.receipt('d1-ack')!.upload_id
  h.restart()
  expect((await h.init('d1-ack')).status).toBe(202)
  expect(h.count('autosave_uploads')).toBe(1)
  expect(h.bucket.creates).toBe(0)
  h.expire(id)
  expect((await (await h.init('d1-ack')).json<any>()).status).toBe('closed')
  expect(h.count('autosave_uploads')).toBe(0)
})

test('a keyed init cannot bypass the existing storage quota and failed reservation leaves no receipt', async () => {
  const h = await harness()
  for (let n = 0; n < 4; n++) {
    h.sqlite.run(
      `INSERT INTO autosave_uploads(id,uploaded_at,uploader_user_id,file_name,file_size_bytes,r2_key,status) VALUES (?,0,'owner','synthetic.zip',536870912,?,'uploaded')`,
      [`stored-${n}`, `synthetic/${n}`],
    )
  }
  expect((await h.init('over-storage')).status).toBe(413)
  expect(h.receipt('over-storage')).toBeNull()
  expect(h.bucket.creates).toBe(0)
})

test('R2 creation failure and recording failure retain terminal receipts rather than retry create', async () => {
  for (const failure of ['create', 'record'] as const) {
    const h = await harness({ failRecord: failure === 'record' })
    h.bucket.failCreate = failure === 'create'
    expect((await h.init(failure)).status).toBe(502)
    await h.drain()
    expect((await (await h.init(failure)).json<any>()).status).toBe('closed')
    expect(h.bucket.creates).toBe(1)
    expect(h.count('autosave_uploads')).toBe(0)
  }
})

for (const afterCreate of [false, true]) {
  test(`restart after D1 reservation ${afterCreate ? 'and unknown R2 create' : 'before R2 create'} closes only the expired ticket`, async () => {
    const h = await harness()
    await reserveUploadInitialization(h.d1, {
      owner: 'owner',
      requestId: 'crashed',
      uploadId: 'crashed-upload',
      metadataJson: JSON.stringify(metadata),
      r2Key: 'synthetic/crashed.zip',
      operationId: 'crashed-op',
      displayName: null,
      createdAt: Date.now(),
    })
    if (afterCreate) await h.bucket.createMultipartUpload('synthetic/crashed.zip')
    expect((await h.init('crashed')).status).toBe(202)
    h.expire('crashed-upload')
    expect((await (await h.init('crashed')).json<any>()).status).toBe('closed')
    expect(h.count('autosave_uploads')).toBe(0)
    expect((await (await h.init('crashed')).json<any>()).id).toBe('crashed-upload')
    expect(h.bucket.creates).toBe(afterCreate ? 1 : 0)
    const fresh = await (await h.init('explicit-new-request')).json<any>()
    expect(fresh.id).not.toBe('crashed-upload')
    expect(
      await recordInitializedMultipartUpload(
        createDb(h.d1),
        'crashed-upload',
        'crashed-op',
        'stale-r2-handle',
        'pending_upload',
      ),
    ).toBe(false)
    expect(h.row(fresh.id)!.status).toBe('pending_upload')
  })
}

test('a late R2 create response cannot overwrite or clean another attempt after expiry', async () => {
  const h = await harness()
  const held = h.bucket.holdCreate()
  const old = h.init('late')
  await held.started
  const oldId = h.receipt('late')!.upload_id
  h.expire(oldId)
  expect((await (await h.init('late')).json<any>()).status).toBe('closed')
  const fresh = await (await h.init('replacement')).json<any>()
  held.release()
  expect((await old).status).toBe(502)
  expect(h.row(fresh.id)!.status).toBe('pending_upload')
  expect(h.bucket.active.has(h.row(fresh.id)!.r2_key as string)).toBe(true)
  expect(h.bucket.active.size).toBe(1)
})

test('scheduled cleanup preserves consumed receipts and retry recovers stale completion', async () => {
  const h = await harness()
  const first = await (await h.init('cleanup')).json<any>()
  h.sqlite.run("UPDATE autosave_uploads SET status='initializing',multipart_upload_id=NULL WHERE id=?", [first.id])
  h.expire(first.id)
  await recoverStaleAutosaveUploads(h.env)
  expect((await (await h.init('cleanup')).json<any>()).status).toBe('closed')
  const complete = await (await h.init('finishing')).json<any>()
  h.sqlite.run(
    "UPDATE autosave_uploads SET status='completing',multipart_operation_id='completion',multipart_state_updated_at=0 WHERE id=?",
    [complete.id],
  )
  h.bucket.objects.set(h.row(complete.id)!.r2_key as string, { size: 1, etag: 'completed' })
  expect((await (await h.init('finishing')).json<any>()).status).toBe('uploaded')
  expect(h.bucket.creates).toBe(2)
})

test('malformed request IDs do not reserve receipts or affect legacy initialization', async () => {
  const h = await harness()
  for (const requestId of ['', null, 1, 'x'.repeat(101), 'with spaces'])
    expect((await h.init(requestId)).status).toBe(400)
  expect(h.count('autosave_upload_init_receipts')).toBe(0)
  const legacy = await h.request('/api/uploads/autosaves/init', { method: 'POST', body: JSON.stringify(metadata) })
  expect(await legacy.json<any>()).toEqual({ ok: true, id: expect.any(String), partSizeBytes: 80 * 1024 * 1024 })
})

async function harness(options: { failRecord?: boolean; loseReservationAck?: boolean } = {}) {
  const { sqlite } = await createTestDatabase()
  const base = createSqliteD1Database(sqlite)
  const tasks: Promise<unknown>[] = []
  const drain = async () => {
    while (tasks.length) await Promise.allSettled(tasks.splice(0))
  }
  closes.push(async () => {
    await drain()
    sqlite.close()
  })
  let failures = options.failRecord ? 3 : 0
  let loseReservationAck = options.loseReservationAck ?? false
  const d1 = {
    ...base,
    prepare(sql: string) {
      if (failures && /update "autosave_uploads"/i.test(sql) && /"multipart_upload_id"/.test(sql)) {
        failures--
        throw new Error('Synthetic record failure')
      }
      if (loseReservationAck && sql.startsWith('INSERT INTO autosave_upload_init_receipts')) {
        return {
          bind(...values: unknown[]) {
            const statement = base.prepare(sql).bind(...values)
            return {
              ...statement,
              async run() {
                const result = await statement.run()
                if (loseReservationAck) {
                  loseReservationAck = false
                  throw new Error('Synthetic reservation acknowledgement loss')
                }
                return result
              },
            }
          },
        } as D1PreparedStatement
      }
      return base.prepare(sql)
    },
  } as D1Database
  const bucket = new InitBucket()
  const env = { DB: d1, CIVUP_SECRET: SECRET, AUTOSAVE_UPLOADS: bucket } as unknown as Env['Bindings']
  let app = new Hono<Env>()
  registerUploadRoutes(app)
  const request = (path: string, init: RequestInit, owner: string | null = 'owner') => {
    const headers = new Headers(init.headers)
    headers.set('Content-Type', 'application/json')
    if (owner) {
      headers.set(CIVUP_INTERNAL_SECRET_HEADER, SECRET)
      headers.set(CIVUP_ACTIVITY_USER_ID_HEADER, owner)
    }
    return app.request(`https://bot.test${path}`, { ...init, headers }, env, {
      waitUntil: (p: Promise<unknown>) => tasks.push(p),
      passThroughOnException() {},
    } as unknown as ExecutionContext)
  }
  return {
    sqlite,
    d1,
    bucket,
    env,
    drain,
    request,
    restart: () => {
      app = new Hono<Env>()
      registerUploadRoutes(app)
    },
    init: (requestId: unknown, changes: Record<string, unknown> = {}, owner: string | null = 'owner') =>
      request(
        '/api/uploads/autosaves/init',
        { method: 'POST', body: JSON.stringify({ ...metadata, requestId, ...changes }) },
        owner,
      ),
    abort: async (id: string) => {
      expect((await request(`/api/uploads/autosaves/${id}/abort`, { method: 'POST' })).status).toBe(200)
    },
    row: (id: string) =>
      sqlite.query('SELECT * FROM autosave_uploads WHERE id=?').get(id) as Record<string, unknown> | null,
    receipt: (key: string, owner = 'owner') =>
      sqlite
        .query('SELECT * FROM autosave_upload_init_receipts WHERE uploader_user_id=? AND request_id=?')
        .get(owner, key) as { upload_id: string; metadata_json: string } | null,
    count: (table: string) => (sqlite.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
    expire: (id: string) => sqlite.run('UPDATE autosave_uploads SET multipart_state_updated_at=0 WHERE id=?', [id]),
  }
}

class InitBucket {
  creates = 0
  failCreate = false
  active = new Map<string, string>()
  objects = new Map<string, { size: number; etag: string }>()
  private gate?: { started: () => void; wait: Promise<void> }
  holdCreate() {
    let started!: () => void
    let release!: () => void
    const entered = new Promise<void>(resolve => {
      started = resolve
    })
    const wait = new Promise<void>(resolve => {
      release = resolve
    })
    this.gate = { started, wait }
    return { started: entered, release }
  }
  async createMultipartUpload(key: string) {
    const id = `synthetic-r2-${++this.creates}`
    if (this.failCreate) throw new Error('Synthetic R2 creation failure')
    this.active.set(key, id)
    const gate = this.gate
    this.gate = undefined
    if (gate) {
      gate.started()
      await gate.wait
    }
    return this.resumeMultipartUpload(key, id)
  }
  resumeMultipartUpload(key: string, id: string) {
    return {
      uploadId: id,
      key,
      uploadPart: async (partNumber: number, body: ReadableStream) => {
        await new Response(body).arrayBuffer()
        return { partNumber, etag: 'part' }
      },
      abort: async () => {
        if (this.active.get(key) !== id) throw new Error('Unknown multipart')
        this.active.delete(key)
      },
      complete: async () => {
        this.active.delete(key)
        const object = { size: 1, etag: 'completed' }
        this.objects.set(key, object)
        return object
      },
    }
  }
  async head(key: string) {
    return this.objects.get(key) ?? null
  }
  async get() {
    return null
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
}
