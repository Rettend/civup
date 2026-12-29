export class Database {
  constructor(_path: string, _options?: unknown) {
    throw new Error('SQLite is not available in the browser')
  }

  query(_sql: string): never {
    throw new Error('SQLite is not available in the browser')
  }

  close(): void {}
}
