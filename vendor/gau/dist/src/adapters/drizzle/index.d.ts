import type { Adapter } from '../../core';
import type { PostgresDatabase } from './pg';
import type { PostgresAccountsTable, PostgresUsersTable, PostgresVerificationTable, SQLiteAccountsTable, SQLiteUsersTable, SQLiteVerificationTable } from './schema';
import type { SQLiteDatabase } from './sqlite';
type SQLiteConfig = [db: SQLiteDatabase, users: SQLiteUsersTable, accounts: SQLiteAccountsTable, verification?: SQLiteVerificationTable];
type PostgresConfig = [db: PostgresDatabase, users: PostgresUsersTable, accounts: PostgresAccountsTable, verification?: PostgresVerificationTable];
type DrizzleConfig = SQLiteConfig | PostgresConfig;
export declare function DrizzleAdapter(...config: DrizzleConfig): Adapter;
export {};
//# sourceMappingURL=index.d.ts.map