import type { Handle, RequestEvent } from '@sveltejs/kit';
import type { CreateAuthOptions, RefreshSessionOptions } from '../core';
import type { AuthInstance } from '../core/serverSession';
import type { AuthProvider } from '../core/providers';
import { REFRESHED_TOKEN_HEADER } from '../core';
export { REFRESHED_TOKEN_HEADER };
/**
 * Creates GET and POST handlers for SvelteKit.
 *
 * The returned `handle` hook attaches two methods to `event.locals`:
 * - `getSession()` - Returns client-safe session (no tokens). Safe to serialize to browser.
 * - `getServerSession()` - Returns full session with access/refresh tokens. Server-only.
 *
 * @example
 * ```ts
 * // src/routes/api/auth/[...gau]/+server.ts
 * import { SvelteKitAuth } from '@rttnd/gau/sveltekit'
 * import { auth } from '$lib/server/auth'
 *
 * export const { GET, POST, handle } = SvelteKitAuth(auth)
 * ```
 */
export declare function SvelteKitAuth<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>): {
    GET: (event: RequestEvent) => Promise<Response>;
    POST: (event: RequestEvent) => Promise<Response>;
    OPTIONS: (event: RequestEvent) => Promise<Response>;
    handle: Handle;
};
/**
 * Creates a SvelteKit handle that automatically refreshes sessions.
 * Sets the appropriate header based on how the token was provided:
 * - Cookie → Set-Cookie header
 * - Bearer token → X-Refreshed-Token header (for Tauri/mobile clients)
 *
 * @example
 * ```ts
 * // hooks.server.ts
 * import { sequence } from '@sveltejs/kit/hooks'
 * import { handle as authHandle } from './routes/api/auth/[...gau]/+server'
 * import { createRefreshHandle } from '@rttnd/gau/sveltekit'
 * import { auth } from '$lib/server/auth'
 *
 * export const handle = sequence(authHandle, createRefreshHandle(auth, { threshold: 0.5 }))
 * ```
 */
export declare function createRefreshHandle<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>, options?: RefreshSessionOptions): Handle;
//# sourceMappingURL=index.d.ts.map