import { afterEach, expect, spyOn, test } from 'bun:test'
import { unlink } from 'node:fs/promises'
import { fileURLToPath, URL } from 'node:url'
import { CIVUP_ANALYSIS_METRICS, parsePostgameReport } from '@civup/analyzer/postgame'
import { encodeAnalysisCompletion, runGameAnalysisWorker } from '../../scripts/game-analysis-worker.ts'
import { archiveHash } from '../../src/services/game-archive.ts'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

async function harness() {
  const bytes = new TextEncoder().encode('synthetic recording')
  const sha256 = await archiveHash(bytes)
  const job = {
    id: 'synthetic-job',
    attempt_id: null,
    external_game_id: 'synthetic-game',
    expected_sha256: sha256,
    byte_length: bytes.length,
    lease_token: 'synthetic-lease',
    generation: 1,
    lease_until: Date.now() + 15 * 60_000,
  }
  const calls: { action: string; init: RequestInit }[] = []
  const replies = new Map<string, (init: RequestInit) => Response | Promise<Response>>()
  let complete: Uint8Array | undefined
  let failed: Record<string, unknown> | undefined
  const report = {
    tool: 'civup-analyzer',
    kind: 'postgame-analysis',
    schemaVersion: 1,
    analysisVersion: 1,
    generatedAt: '2026-01-01T00:00:00Z',
    attempt: { id: 'synthetic', authority: 'local-unverified' },
    source: {
      kind: 'autosave-zip',
      sha256,
      byteLength: bytes.length,
      parserVersion: 'synthetic',
      inputSchemaVersion: null,
    },
    contexts: [],
    metrics: { unreviewed: 'must not be forwarded' },
    coverage: {
      state: 'unavailable',
      wholeMatch: 'unknown',
      turns: [],
      gaps: [],
      failed: [],
      unnumberedSourceIndexes: [],
      duplicateSnapshots: 0,
      excludedSlots: [],
    },
    captures: [],
    players: [],
    teams: [],
    events: [],
    logs: {
      combat: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        excessRemoved: 0,
        firstTurn: null,
        lastTurn: null,
      },
      mayhem: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        firstTurn: null,
        lastTurn: null,
      },
      deals: {
        status: 'unavailable',
        sha256: null,
        rows: 0,
        skippedRows: 0,
        reloads: 0,
        supersededRows: 0,
        firstTurn: null,
        lastTurn: null,
      },
    },
    goldTransfers: null,
    performance: { status: 'unavailable', reason: 'not-calibrated' },
  }
  const path = new URL(`../../../../.local/analysis-transport-${crypto.randomUUID()}.json`, import.meta.url)
  await Bun.write(path, JSON.stringify(report))
  cleanup.push(() => unlink(path))
  const request = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const action = new URL(String(input)).pathname.split('/').at(-1)!
    calls.push({ action, init })
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    if (action === 'complete') {
      expect(init.body).toBeInstanceOf(Uint8Array)
      complete = init.body as Uint8Array
    }
    if (action === 'fail') failed = JSON.parse(init.body as string)
    const reply = replies.get(action)
    if (reply) return reply(init)
    if (action === 'claim') return Response.json({ job })
    if (action === 'source') return new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } })
    return Response.json({ ok: true })
  }) as typeof fetch
  return {
    bytes,
    job,
    sha256,
    report,
    path,
    replies,
    calls,
    run: () =>
      runGameAnalysisWorker({
        url: 'http://localhost:8787',
        secret: 'synthetic',
        reportPath: fileURLToPath(path),
        fetch: request,
      }),
    receipt: () => ({ complete, failed }),
  }
}

function stream(chunks: Uint8Array[], close = true) {
  let pulled = 0
  let cancelled = false
  return {
    body: new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled < chunks.length) controller.enqueue(chunks[pulled++]!)
          else if (close) controller.close()
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    ),
    stats: () => ({ pulled, cancelled }),
  }
}

test('processor sends one checked UTF-8 envelope containing the compact imported report', async () => {
  const h = await harness()
  const encoded = spyOn(TextEncoder.prototype, 'encode')
  cleanup.push(() => encoded.mockRestore())
  expect(await h.run()).toMatchObject({ processed: true, jobId: 'synthetic-job' })
  const body = h.receipt().complete!
  const payload = JSON.parse(new TextDecoder().decode(body))
  expect(payload.report.schemaVersion).toBe(2)
  expect(payload.report.metrics).toBeUndefined()
  expect(parsePostgameReport(payload.report).metrics).toEqual(CIVUP_ANALYSIS_METRICS)
  expect(payload.verifiedSha256).toBe(h.sha256)
  const envelopes = encoded.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('"report":'))
  expect(envelopes).toHaveLength(1)
  expect(new TextDecoder().decode(body)).toBe(envelopes[0]![0]!)
})

test('completion envelope accepts exactly 4 MiB of UTF-8 and rejects one extra byte', () => {
  const envelope = { leaseToken: 'synthetic', generation: 1, verifiedSha256: 'a'.repeat(64), report: { text: '' } }
  const overhead = Buffer.byteLength(JSON.stringify(envelope))
  const remaining = 4 * 1024 * 1024 - overhead
  envelope.report.text = 'é'.repeat(Math.floor(remaining / 2)) + (remaining % 2 ? 'x' : '')
  expect(encodeAnalysisCompletion(envelope).byteLength).toBe(4 * 1024 * 1024)
  envelope.report.text += 'x'
  expect(() => encodeAnalysisCompletion(envelope)).toThrow('report limit')
})

test('invalid claimed byte lengths fail before downloading and never attest a hash', async () => {
  for (const value of [0, -1, 1.5, 512 * 1024 * 1024 + 1, null, '18']) {
    const h = await harness()
    h.job.byte_length = value as number
    await expect(h.run()).rejects.toThrow('upload limit')
    expect(h.calls.map(call => call.action)).toEqual(['claim', 'fail'])
    expect(h.receipt().failed).not.toHaveProperty('verifiedSha256')
  }
})

test('mismatched or malformed Content-Length cancels without consuming the source', async () => {
  for (const length of ['999999999', '1', '-1', 'invalid']) {
    const h = await harness()
    const source = stream([h.bytes])
    h.replies.set('source', () => new Response(source.body, { headers: { 'Content-Length': length } }))
    await expect(h.run()).rejects.toThrow('size mismatch')
    expect(source.stats()).toEqual({ pulled: 0, cancelled: true })
    expect(h.receipt().failed).not.toHaveProperty('verifiedSha256')
  }
})

test('headerless overrun cancels at the first excess chunk rather than draining the body', async () => {
  const h = await harness()
  const source = stream([h.bytes, new Uint8Array(1), new Uint8Array(1024 * 1024)])
  h.replies.set('source', () => new Response(source.body))
  await expect(h.run()).rejects.toThrow('size limit')
  expect(source.stats()).toEqual({ pulled: 2, cancelled: true })
  expect(h.receipt().failed).not.toHaveProperty('verifiedSha256')
})

test('truncated and errored source streams fail without completion or verified-source receipt', async () => {
  for (const errored of [false, true]) {
    const h = await harness()
    h.replies.set(
      'source',
      () =>
        new Response(
          errored
            ? new ReadableStream({
                start(controller) {
                  controller.error(new Error('synthetic stream failure'))
                },
              })
            : stream([h.bytes.subarray(0, 1)]).body,
        ),
    )
    await expect(h.run()).rejects.toThrow(errored ? 'synthetic stream failure' : 'size mismatch')
    expect(h.receipt().complete).toBeUndefined()
    expect(h.receipt().failed).not.toHaveProperty('verifiedSha256')
  }
})

test('headerless exact source chunks verify normally; a wrong digest never attests verification', async () => {
  for (const mismatch of [false, true]) {
    const h = await harness()
    h.replies.set('source', () => new Response(stream([h.bytes.subarray(0, 3), h.bytes.subarray(3)]).body))
    if (mismatch) {
      h.job.expected_sha256 = 'b'.repeat(64)
      await expect(h.run()).rejects.toThrow('hash mismatch')
      expect(h.receipt().failed).not.toHaveProperty('verifiedSha256')
    } else {
      expect((await h.run()).processed).toBe(true)
    }
  }
})

test('parsing and report-size failures retain the verified source hash', async () => {
  for (const oversized of [false, true]) {
    const h = await harness()
    await Bun.write(h.path, oversized ? 'x'.repeat(4 * 1024 * 1024 + 1) : '{}')
    await expect(h.run()).rejects.toThrow()
    expect(h.receipt().failed).toMatchObject({ verifiedSha256: h.sha256, retry: true })
  }
})

test('claim bodies are bounded and error bodies are cancelled without exposing their contents', async () => {
  for (const status of [200, 503]) {
    const h = await harness()
    const body = stream([new Uint8Array(16_385), new Uint8Array(1024)])
    h.replies.set('claim', () => new Response(body.body, { status }))
    await expect(h.run()).rejects.toThrow(status === 200 ? 'size limit' : 'Analysis request failed (503).')
    expect(body.stats()).toEqual({ pulled: status === 200 ? 1 : 0, cancelled: true })
  }
  const h = await harness()
  h.replies.set('claim', () => new Response('synthetic-private-response'))
  await expect(h.run()).rejects.toThrow('Could not read the analysis task.')
})

test('network deadlines cover stalled response bodies and a separate failure request remains usable', async () => {
  const h = await harness()
  h.job.lease_until = Date.now() + 60_000
  const nativeTimeout = globalThis.setTimeout
  const delays: number[] = []
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    delays.push(ms ?? 0)
    return nativeTimeout(fn, Math.min(ms ?? 0, 25))
  }) as typeof setTimeout)
  cleanup.push(() => timer.mockRestore())
  const body = stream([], false)
  let sourceSignal: AbortSignal | null | undefined
  h.replies.set('source', init => {
    sourceSignal = init.signal
    return new Response(body.body)
  })
  h.replies.set('fail', init => {
    expect(sourceSignal?.aborted).toBe(true)
    expect(init.signal?.aborted).toBe(false)
    expect(init.signal).not.toBe(sourceSignal)
    return Response.json({ ok: true })
  })
  await expect(h.run()).rejects.toThrow('timed out')
  expect(delays[1]).toBeGreaterThan(0)
  expect(delays[1]).toBeLessThan(60_000)
  expect(body.stats().cancelled).toBe(true)
  expect(h.receipt().failed).not.toHaveProperty('verifiedSha256')
})

test('an expired job deadline still attempts failure reporting with a fresh signal', async () => {
  const h = await harness()
  h.job.lease_until = Date.now() - 1
  await expect(h.run()).rejects.toThrow('deadline has passed')
  expect(h.calls.map(call => call.action)).toEqual(['claim', 'fail'])
  expect(h.calls.at(-1)!.init.signal?.aborted).toBe(false)
})

test('unread completion and failure replies are cancelled rather than drained', async () => {
  for (const failure of [false, true]) {
    const h = await harness()
    if (failure) await Bun.write(h.path, '{}')
    const reply = stream([new Uint8Array(1024 * 1024)], false)
    h.replies.set(failure ? 'fail' : 'complete', () => new Response(reply.body))
    if (failure) await expect(h.run()).rejects.toThrow()
    else expect((await h.run()).processed).toBe(true)
    expect(reply.stats()).toEqual({ pulled: 0, cancelled: true })
  }
})

test('request and completion deadlines abort fetch; completion failure retains verification', async () => {
  const nativeTimeout = globalThis.setTimeout
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
    nativeTimeout(fn, Math.min(ms ?? 0, 25))) as typeof setTimeout)
  cleanup.push(() => timer.mockRestore())
  for (const action of ['claim', 'complete']) {
    const h = await harness()
    h.replies.set(
      action,
      init =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
        }),
    )
    await expect(h.run()).rejects.toThrow('timed out')
    if (action === 'complete') expect(h.receipt().failed).toMatchObject({ verifiedSha256: h.sha256 })
  }
})
