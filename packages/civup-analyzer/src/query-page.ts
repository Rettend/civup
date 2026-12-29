import type { QueryAnswer, QueryError } from './query-types.ts'

export const MAX_ANSWER = 200_000
export class QueryFailure extends Error {
  constructor(
    readonly error: QueryError['error'],
    message?: string,
  ) {
    super(message)
  }
}
export function check(ok: unknown, error: QueryError['error'] = 'invalid_request', message?: string): asserts ok {
  if (!ok) throw new QueryFailure(error, message)
}
export function integer(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}
export function list<T extends string>(
  keys: readonly T[],
  allowed: readonly string[],
  error: 'unknown_metric' | 'unknown_kind',
) {
  check(Array.isArray(keys) && keys.length > 0)
  check(
    keys.every(key => allowed.includes(key)),
    error,
    `Valid names: ${allowed.join(', ')}`,
  )
  return [...new Set(keys)]
}
export function range(input: { from?: number; to?: number }, required = false) {
  const from = input.from === undefined && !required ? 0 : input.from
  const to = input.to === undefined && !required ? Number.MAX_SAFE_INTEGER : input.to
  check(integer(from) && integer(to) && from <= to, 'invalid_range', 'Use inclusive integer turns with from <= to.')
  return (turn: number) => turn >= from && turn <= to
}
export function page<T, A extends QueryAnswer>(
  items: readonly T[],
  input: { cursor?: number; limit?: number },
  build: (slice: T[], next: number | null) => A,
): A {
  const { cursor = 0, limit = 250 } = input
  check(integer(cursor) && integer(limit) && limit > 0)
  let count = Math.min(limit, 1000, Math.max(0, items.length - cursor))
  for (;;) {
    const end = cursor + count
    const result = build(items.slice(cursor, end), end < items.length ? end : null)
    if (Buffer.byteLength(JSON.stringify(result)) < MAX_ANSWER) return result
    check(count > 1, 'answer_too_large')
    count = Math.floor(count / 2)
  }
}
