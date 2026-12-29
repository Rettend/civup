import type { AnyRelations } from 'drizzle-orm';
import type { PgAsyncDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type { Adapter } from '../../core';
import type { PostgresAccountsTable, PostgresUsersTable, PostgresVerificationTable } from './schema';
export type PostgresDatabase = PgAsyncDatabase<PgQueryResultHKT, AnyRelations>;
export declare function PostgresDrizzleAdapter(db: PostgresDatabase, users: PostgresUsersTable, accounts: PostgresAccountsTable, verification?: PostgresVerificationTable): Adapter;
//# sourceMappingURL=pg.d.ts.map