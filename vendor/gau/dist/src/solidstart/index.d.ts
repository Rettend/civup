import type { CreateAuthOptions, RefreshSessionOptions } from '../core';
import type { AuthInstance } from '../core/serverSession';
import type { AuthProvider } from '../core/providers';
import { REFRESHED_TOKEN_HEADER } from '../core';
export { REFRESHED_TOKEN_HEADER };
/**
 * Creates GET and POST handlers for SolidStart.
 *
 * @example
 * ```ts
 * // src/routes/api/auth/[...auth].ts
 * import { SolidAuth } from '@rttnd/gau/solid-start'
 * import { authOptions } from '~/server/auth'
 *
 * export const { GET, POST } = SolidAuth(authOptions)
 * ```
 */
export declare function SolidAuth<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>): {
    GET: (event: any) => Promise<Response>;
    POST: (event: any) => Promise<Response>;
    OPTIONS: (event: any) => Promise<Response>;
};
/**
 * Creates a SolidStart-compatible getServerSession resolver to validate a session from a Request.
 * Returns full session data including access tokens - for server-side use only.
 * @internal
 */
export declare function createSolidStartGetServerSession<const TProviders extends AuthProvider[]>(auth: AuthInstance<TProviders>): (request: Request) => Promise<import("..").GauServerSession<TProviders[number] extends infer T ? T extends TProviders[number] ? T extends {
    id: infer T_1 extends string;
} ? T_1 : never : never : never>>;
/**
 * SolidStart middleware factory to attach `locals.getSession` and `locals.getServerSession`.
 *
 * - `getSession()` - Returns client-safe session (no tokens). Safe to serialize to browser.
 * - `getServerSession()` - Returns full session with access/refresh tokens. Server-only.
 *
 * @param pathsToPreLoad - Control eager vs lazy session loading:
 *   - `true` - Preload session on all routes
 *   - `false` - Lazy load (resolve on first `getSession()` call)
 *   - `string[]` - Preload only on specific paths
 *
 * @example
 * ```ts
 * // middleware.ts
 * export default createMiddleware({
 *   onRequest: [authMiddleware(true, auth)],
 * })
 */
export declare function authMiddleware<const TProviders extends AuthProvider[]>(pathsToPreLoad: string[] | boolean, optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>): (event: any) => Promise<void>;
/**
 * SolidStart middleware to automatically refresh sessions.
 * Sets the appropriate header based on how the token was provided:
 * - Cookie → Set-Cookie header
 * - Bearer token → X-Refreshed-Token header (for Tauri/mobile clients)
 *
 * @example
 * ```ts
 * // middleware.ts
 * import { authMiddleware, refreshMiddleware } from '@rttnd/gau/solidstart'
 *
 * export default createMiddleware({
 *   onRequest: [
 *     authMiddleware(true, auth),
 *     refreshMiddleware(auth, { threshold: 0.5 }),
 *   ],
 * })
 * ```
 */
export declare function refreshMiddleware<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>, options?: RefreshSessionOptions): (event: any) => Promise<void>;
//# sourceMappingURL=index.d.ts.map