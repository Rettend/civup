import type { AnyRelations } from 'drizzle-orm';
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core';
import type { Adapter } from '../../core';
import type { SQLiteAccountsTable, SQLiteUsersTable, SQLiteVerificationTable } from './schema';
export type SQLiteDatabase = SQLiteAsyncDatabase<'sync' | 'async', unknown, AnyRelations>;
export declare function SQLiteDrizzleAdapter(db: SQLiteDatabase, users: SQLiteUsersTable, accounts: SQLiteAccountsTable, verification?: SQLiteVerificationTable): Adapter;
//# sourceMappingURL=sqlite.d.ts.map