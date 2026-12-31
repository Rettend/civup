import type { BenchmarkBundle } from './query-benchmarks.ts'
import type { QueryAnswer, QueryRequest } from './query-types.ts'
import { parseLocalPostgameReport } from './postgame.ts'
import { queryBenchmarks } from './query-benchmarks.ts'
import { docs } from './query-docs.ts'
import { queryEvents } from './query-events.ts'
import { check, integer, MAX_ANSWER, QueryFailure } from './query-page.ts'
import { review, queryTurns } from './query-review.ts'
import { reviewPlayers } from './review-values.ts'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

async function answer(request: QueryRequest, data?: BenchmarkBundle): Promise<QueryAnswer> {
  check(object(request) && object(request.input))
  if (request.tool === 'docs') return docs(request.input)
  if (request.tool === 'benchmarks') return queryBenchmarks(request.input, data)
  check(['turns', 'events', 'review'].includes(request.tool), 'unknown_tool')
  check(typeof request.input.game === 'string' && request.input.game.length > 0)
  const stored = request.report
  check(object(stored), 'invalid_report')
  let report
  try {
    report = parseLocalPostgameReport('report' in stored ? stored.report : stored)
  } catch {
    throw new QueryFailure('invalid_report')
  }
  if (request.tool === 'review') return review(report, request, data)
  const all = reviewPlayers(report).map(p => p.slot)
  const selection = request.input.players
  if (selection !== undefined) {
    check(
      Array.isArray(selection) && selection.length > 0 && selection.every(n => integer(n) && all.includes(n)),
      'unknown_player',
    )
  }
  const slots = new Set(selection ?? all)
  return request.tool === 'turns' ? queryTurns(report, request.input, slots) : queryEvents(report, request.input, slots)
}

/** The only output boundary: never echo malformed input or exception text. */
export async function query(text: string, data?: BenchmarkBundle): Promise<string> {
  let request
  try {
    request = JSON.parse(text)
  } catch {
    return JSON.stringify({ error: 'invalid_json' })
  }
  try {
    const json = JSON.stringify(await answer(request, data))
    check(Buffer.byteLength(json) < MAX_ANSWER, 'answer_too_large')
    return json
  } catch (error) {
    if (error instanceof QueryFailure)
      return JSON.stringify({ error: error.error, message: error.message || undefined })
    return JSON.stringify({ error: 'query_failed' })
  }
}
