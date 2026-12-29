import type { CreateAuthOptions, GauServerSession, GauSession, ProviderIds, RefreshSessionOptions } from '../core';
import type { AuthInstance } from '../core/serverSession';
import type { AuthProvider } from '../core/providers';
import type { RequestEvent } from '@solidjs/web';
import { REFRESHED_TOKEN_HEADER } from '../core';
export { REFRESHED_TOKEN_HEADER };
export interface Solid2APIEvent {
    request: Request;
    params?: Record<string, string>;
    [key: string]: unknown;
}
export type Solid2MiddlewareNext = (request?: Request) => Response | Promise<Response>;
export type Solid2Middleware = (event: Request | RequestEvent, next: Solid2MiddlewareNext) => Response | Promise<Response>;
export interface ServerFunctionsMiddlewareOptions {
    /** @default '/_server' */
    endpoint?: string;
}
/** Request-local Gau session helpers suitable for `@solidjs/web` augmentation. */
export interface GauSolid2Locals<TAuth = unknown> {
    /** Client-safe session. This value may be serialized. */
    getSession: () => Promise<GauSession<ProviderIds<TAuth>>>;
    /** Sensitive server session, including linked-account tokens. Never serialize it. */
    getServerSession: () => Promise<GauServerSession<ProviderIds<TAuth>>>;
}
/**
 * Creates filesystem-routing-compatible handlers for Gau's Fetch API.
 * The supplied auth instance is never mutated.
 */
export declare function SolidAuth<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>): {
    GET: (event: Solid2APIEvent) => Promise<Response>;
    POST: (event: Solid2APIEvent) => Promise<Response>;
    OPTIONS: (event: Solid2APIEvent) => Promise<Response>;
};
/** Attaches memoized, request-local safe and sensitive session resolvers. */
export declare function authMiddleware<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>): Solid2Middleware;
/** Adds Gau's CORS policy to a Solid 2 server-function endpoint. */
export declare function serverFunctionsMiddleware<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>, options?: ServerFunctionsMiddlewareOptions): Solid2Middleware;
/**
 * Refreshes Gau sessions around the downstream Fetch handler.
 * Auth API requests are skipped so refresh cannot overwrite callback or
 * signout cookies produced by Gau's handler.
 */
export declare function refreshMiddleware<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>, options?: RefreshSessionOptions): Solid2Middleware;
//# sourceMappingURL=index.d.ts.map