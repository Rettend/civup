// The analyzer's optional Civ database reads; the browser build swaps in shims/sqlite.ts.
declare module 'bun:sqlite' {
  interface Statement<Row, Params extends unknown[]> {
    all(...params: Params): Row[]
    get(...params: Params): Row | null
  }

  export class Database {
    constructor(path: string, options?: { readonly?: boolean })
    query<Row = unknown, Params extends unknown[] = []>(sql: string): Statement<Row, Params>
    close(): void
  }
}
