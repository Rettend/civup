import type { VerificationStore } from './verification';
export interface User {
    id: string;
    name?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    image?: string | null;
    role?: string | null;
    isAdmin?: boolean;
}
export interface Session {
    id: string;
    sub: string;
    [key: string]: unknown;
}
export interface ClientAccount<TProviders extends string = string> {
    provider: TProviders;
    providerAccountId: string;
}
/**
 * Client-safe session data.
 */
export interface GauSession<TProviders extends string = string> {
    user: User | null;
    session: Omit<Session, 'id'> | null;
    accounts?: ClientAccount<TProviders>[] | null;
    providers?: TProviders[];
}
/**
 * Full server-side session with complete account data including tokens.
 *
 * Never serialize this to the client - contains sensitive access/refresh tokens.
 */
export interface GauServerSession<TProviders extends string = string> {
    user: User | null;
    session: Session | null;
    accounts?: Account[] | null;
    providers?: TProviders[];
}
export declare const NULL_SESSION: {
    readonly user: null;
    readonly session: null;
    readonly accounts: null;
};
export declare function toClientSession<TProviders extends string = string>(serverSession: GauServerSession<TProviders>): GauSession<TProviders>;
export interface NewUser extends Omit<User, 'id' | 'accounts' | 'isAdmin'> {
    id?: string;
}
export interface Account {
    userId: string;
    provider: string;
    providerAccountId: string;
    type?: string;
    accessToken?: string | null;
    refreshToken?: string | null;
    expiresAt?: number | null;
    idToken?: string | null;
    scope?: string | null;
    tokenType?: string | null;
    sessionState?: string | null;
}
export interface NewAccount extends Account {
}
export interface UnlinkAccountOptions {
    userId: string;
    provider: string;
    providerAccountId: string;
    /** Configured providers that permit sign-in (not link-only). */
    loginProviders: readonly string[];
}
export type UnlinkAccountResult = 'unlinked' | 'not_found' | 'last_account' | 'last_login';
export interface Adapter {
    verification?: VerificationStore;
    getUser: (id: string) => Promise<User | null>;
    getUserByEmail: (email: string) => Promise<User | null>;
    getUserByAccount: (provider: string, providerAccountId: string) => Promise<User | null>;
    getAccounts: (userId: string) => Promise<Account[]>;
    getUserAndAccounts: (userId: string) => Promise<{
        user: User;
        accounts: Account[];
    } | null>;
    createUser: (data: NewUser) => Promise<User>;
    linkAccount: (data: NewAccount) => Promise<void>;
    /**
     * Atomically check ownership, preserve the last account and last usable login, and delete.
     * Return last_account if nothing would remain; last_login if removing a login
     * provider would leave only providers outside loginProviders; not_found on owner mismatch.
     * Concurrent calls for the same user must serialize across database connections/processes.
     */
    unlinkAccount: (options: UnlinkAccountOptions) => Promise<UnlinkAccountResult>;
    updateAccount?: (data: Partial<Account> & {
        userId: string;
        provider: string;
        providerAccountId: string;
    }) => Promise<void>;
    updateUser: (data: Partial<User> & {
        id: string;
    }) => Promise<User>;
    deleteUser: (id: string) => Promise<void>;
}
export declare class AuthError extends Error {
    readonly cause?: unknown;
    constructor(message: string, cause?: unknown);
}
export declare function json<T>(data: T, init?: ResponseInit): Response;
export declare function redirect(url: string, status?: 302 | 303): Response;
export * from './cookies';
export * from './createAuth';
export * from './errors';
export * from './handler';
export * from './templates';
export * from './utils';
export * from './providers';
export * from './verification';
export declare const REFRESHED_TOKEN_HEADER = "X-Refreshed-Token";
/**
 * Helper to check if a session is an impersonation session.
 */
export declare function isImpersonating(session: Session | null): boolean;
//# sourceMappingURL=index.d.ts.map