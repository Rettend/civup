import type { CivupPostgameReport } from '@civup/analyzer'
/** Run once, or keep processing: bun run bot:analysis --target <name> --watch
 * Set botOrigin in config/cloudflare-targets.local.json (or CIVUP_LOCAL_TARGETS_FILE)
 * and GAME_ANALYSIS_SECRET in .local/secrets/<target>.env.
 * The watch poll defaults to 60 seconds (--poll-seconds <seconds>); Ctrl+C finishes the active job.
 * For local development, set GAME_ANALYSIS_SECRET in the environment and use --url http://localhost:8787.
 * --report <path> imports a report for the exact source claimed in a single run.
 */
import { setTimeout as wait } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { analyzePostgameReportWithPace, parsePace, zipGameLogs } from '@civup/analyzer'
import { compactPostgameReport, CIVUP_REPORT_IMPORT_LIMITS, parsePostgameReport } from '@civup/analyzer/postgame'
import { CIVUP_INTERNAL_SECRET_HEADER } from '@civup/utils'
import { resolveCloudflareTarget } from '../../../config/cloudflare-targets.ts'
import { readTargetSecrets } from '../../../scripts/worker-secrets.ts'
import { ARCHIVE_LEASE_MS, archiveHash, MAX_ARCHIVE_REPORT_BYTES } from '../src/services/game-archive.ts'
import { MAX_AUTOSAVE_UPLOAD_BYTES } from '../src/services/uploads/policy.ts'

export function archivePaceRows(report: CivupPostgameReport, stats: readonly string[]) {
  return parsePace(
    stats,
    report.players
      .filter(p => p.classification === 'major')
      .map(p => ({
        slot: p.slot,
        civilization: p.identities[0]?.civilization ?? null,
        points: p.turns.map(({ turn, values: { cities, population } }) => ({ turn, cities, population })),
      })),
  )
}

const CONTROL_TIMEOUT_MS = 30_000
const LEASE_RESERVE_MS = 30_000
const DEFAULT_POLL_SECONDS = 60
const MAX_NETWORK_BACKOFF_MS = 5 * 60_000

class AnalysisNetworkError extends Error {}

class AnalysisJobError extends Error {
  constructor(
    readonly jobId: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : 'Analysis failed.', { cause })
  }
}

function cancelBody(response: Response) {
  void response.body?.cancel().catch(() => undefined)
}

/** One destination buffer, not retained chunks followed by another ZIP-sized allocation. */
async function readResponseBytes(response: Response, signal: AbortSignal, limit: number, exact = false) {
  const length = response.headers.get('Content-Length')
  if (
    length !== null &&
    (!/^\d+$/.test(length) ||
      !Number.isSafeInteger(Number(length)) ||
      (exact ? Number(length) !== limit : Number(length) > limit))
  ) {
    cancelBody(response)
    throw new Error('Analysis response size mismatch.')
  }
  if (!response.body) throw new Error('Analysis response is empty.')
  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const bytes = new Uint8Array(limit)
    let size = 0
    for (;;) {
      const part = await reader.read()
      signal.throwIfAborted()
      if (part.done) break
      if (part.value.byteLength > limit - size) throw new Error('Analysis response exceeds its size limit.')
      bytes.set(part.value, size)
      size += part.value.byteLength
    }
    if (exact && size !== limit) throw new Error('Source size mismatch.')
    return exact ? bytes : bytes.subarray(0, size)
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

/** Reuse the exact checked UTF-8 envelope as the request body. Report stays an object. */
export function encodeAnalysisCompletion(payload: unknown): Uint8Array {
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  if (bytes.byteLength > MAX_ARCHIVE_REPORT_BYTES) throw new Error('Analysis exceeds the report limit.')
  return bytes
}

interface WorkerOptions {
  url: string
  secret: string
  reportPath?: string
  fetch?: typeof fetch
}

function analysisOrigin(url: string): URL {
  const base = new URL(url)
  if (
    base.username ||
    base.password ||
    (base.protocol !== 'https:' &&
      !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))
  )
    throw new Error('Use HTTPS or a local Worker URL.')
  return base
}

export async function runGameAnalysisWorker(options: WorkerOptions) {
  const base = analysisOrigin(options.url)
  const request = options.fetch ?? fetch
  const api = async <T>(
    path: string,
    body: string | Uint8Array,
    deadline: number,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
  ) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('The analysis request deadline has passed.')
    const controller = new AbortController()
    // Keep the signal active through response consumption, not just until headers arrive.
    const timer = setTimeout(
      () => controller.abort(new AnalysisNetworkError(`Analysis request timed out (${path}).`)),
      remaining,
    )
    try {
      const response = await request(new URL(`/api/internal/game-analysis/${path}`, base), {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', [CIVUP_INTERNAL_SECRET_HEADER]: options.secret },
        body: body as BodyInit,
      }).catch(() => {
        controller.signal.throwIfAborted()
        throw new AnalysisNetworkError(`Could not reach the analysis endpoint (${path}).`)
      })
      if (!response.ok) {
        cancelBody(response)
        const message = `Analysis request failed (${response.status}).`
        if (response.status === 429 || response.status >= 500) throw new AnalysisNetworkError(message)
        throw new Error(message)
      }
      try {
        return await consume(response, controller.signal)
      } catch (error) {
        controller.signal.throwIfAborted()
        if (error instanceof TypeError) throw new AnalysisNetworkError(`Analysis response was interrupted (${path}).`)
        throw error
      }
    } finally {
      clearTimeout(timer)
    }
  }
  const discard = async (response: Response) => {
    cancelBody(response)
  }
  const { job } = (await api('claim', '{}', Date.now() + CONTROL_TIMEOUT_MS, async (response, signal) => {
    const bytes = await readResponseBytes(response, signal, 16_384)
    try {
      return JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      throw new Error('Could not read the analysis task.')
    }
  })) as {
    job: null | {
      id: string
      attempt_id: string | null
      external_game_id: string | null
      expected_sha256: string
      byte_length: number
      lease_token: string
      generation: number
      lease_until: number
    }
  }
  if (!job) return { processed: false }
  const lease = { leaseToken: job.lease_token, generation: job.generation }
  let verifiedSha256: string | undefined
  try {
    if (!Number.isSafeInteger(job.byte_length) || job.byte_length <= 0 || job.byte_length > MAX_AUTOSAVE_UPLOAD_BYTES)
      throw new Error('Source exceeds the upload limit.')
    if (!Number.isSafeInteger(job.lease_until)) throw new Error('Invalid analysis lease.')
    const deadline = Math.min(job.lease_until, Date.now() + ARCHIVE_LEASE_MS) - LEASE_RESERVE_MS
    const bytes = await api(`${job.id}/source`, JSON.stringify(lease), deadline, (response, signal) =>
      readResponseBytes(response, signal, job.byte_length, true),
    )
    const sha256 = await archiveHash(bytes)
    if (sha256 !== job.expected_sha256) throw new Error('Source hash mismatch.')
    verifiedSha256 = sha256
    if (options.reportPath && Bun.file(options.reportPath).size > CIVUP_REPORT_IMPORT_LIMITS.bytes)
      throw new Error('Analysis exceeds the report limit.')
    const gameLogs = options.reportPath ? undefined : zipGameLogs(bytes)
    const report = options.reportPath
      ? parsePostgameReport(JSON.parse(await Bun.file(options.reportPath).text()))
      : analyzePostgameReportWithPace('recording.zip', bytes, {
          gameLogs,
          includeStarts: job.attempt_id != null,
          attemptId: job.attempt_id ?? job.external_game_id ?? job.id,
        })
    // Deadlines bound I/O; they cannot interrupt the synchronous local parser.
    const completion = {
      ...lease,
      verifiedSha256: sha256,
      report: compactPostgameReport(report),
    }
    let payload = encodeAnalysisCompletion(completion)
    const stats = gameLogs?.['Player_Stats.csv']
    if (job.attempt_id && stats) {
      try {
        payload = encodeAnalysisCompletion({ ...completion, pace: archivePaceRows(report, stats) })
      } catch (error) {
        console.warn('Skipping pace data for this recording.', error)
      }
    }
    await api(`${job.id}/complete`, payload, Math.min(deadline, Date.now() + CONTROL_TIMEOUT_MS), discard)
    return { processed: true, jobId: job.id, turns: report.coverage.turns.length }
  } catch (error) {
    // A parsing failure cannot touch match reports, result revisions, or ratings.
    await api(
      `${job.id}/fail`,
      JSON.stringify({ ...lease, retry: true, verifiedSha256 }),
      Date.now() + CONTROL_TIMEOUT_MS,
      discard,
    ).catch(() => undefined)
    throw new AnalysisJobError(job.id, error)
  }
}

export async function watchGameAnalysisWorker(options: WorkerOptions, pollMs: number, signal: AbortSignal) {
  analysisOrigin(options.url)
  let backoffMs = 0
  while (!signal.aborted) {
    let delayMs = pollMs
    try {
      const result = await runGameAnalysisWorker(options)
      backoffMs = 0
      if (result.processed) {
        process.stdout.write(`Analysis ${result.jobId}: completed (${result.turns} turns)\n`)
        continue
      }
    } catch (error) {
      const message = error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 160) : 'Analysis failed.'
      if (error instanceof AnalysisJobError) {
        process.stderr.write(`Analysis ${error.jobId}: ${message}\n`)
        if (!(error.cause instanceof AnalysisNetworkError)) {
          backoffMs = 0
          continue
        }
      } else {
        process.stderr.write(`Analysis queue: ${message}\n`)
      }
      backoffMs = Math.min(MAX_NETWORK_BACKOFF_MS, Math.max(1000, backoffMs * 2))
      delayMs = backoffMs
    }
    await wait(delayMs, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error
    })
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      'target': { type: 'string' },
      'url': { type: 'string' },
      'watch': { type: 'boolean' },
      'poll-seconds': { type: 'string' },
      'report': { type: 'string' },
    },
  })
  if (values.target && values.url) throw new Error('Choose either --target or --url.')
  if (values.watch && values.report) throw new Error('--report can only be used for a single job.')
  const targetName = values.target ?? (values.url ? undefined : process.env.CIVUP_TARGET)
  const target =
    targetName &&
    resolveCloudflareTarget(targetName, {
      localTargetsFile: process.env.CIVUP_LOCAL_TARGETS_FILE,
    })
  const url = target ? target.botOrigin : values.url
  if (!url) throw new Error('Provide --url or choose a --target with botOrigin in the local targets file.')
  const secrets = targetName
    ? readTargetSecrets(targetName, undefined, process.env.CIVUP_SECRET_SOURCE || undefined)
    : process.env
  const secret = secrets.GAME_ANALYSIS_SECRET?.trim()
  if (!secret) throw new Error('Set GAME_ANALYSIS_SECRET in your target secrets file or local environment.')
  if (secret === secrets.CIVUP_SECRET?.trim())
    throw new Error('Use different values for GAME_ANALYSIS_SECRET and CIVUP_SECRET.')
  const options = { url, secret, reportPath: values.report }
  if (values.watch) {
    const pollSeconds = Number(values['poll-seconds'] ?? DEFAULT_POLL_SECONDS)
    if (!Number.isSafeInteger(pollSeconds) || pollSeconds < 1 || pollSeconds > 86_400)
      throw new Error('--poll-seconds must be a whole number between 1 and 86400.')
    const shutdown = new AbortController()
    const stop = () => shutdown.abort()
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    try {
      await watchGameAnalysisWorker(options, pollSeconds * 1000, shutdown.signal)
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  } else {
    process.stdout.write(`${JSON.stringify(await runGameAnalysisWorker(options))}\n`)
  }
}
