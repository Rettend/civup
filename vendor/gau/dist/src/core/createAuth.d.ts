import type { OAuth2Tokens } from 'arctic';
import type { SerializeOptions } from 'cookie';
import type { SignOptions, VerifyOptions } from '../jwt';
import type { AuthUser, OAuthProvider, OAuthProviderConfig, ProviderProfileOverrides } from '../oauth';
import type { Cookies } from './cookies';
import type { AuthProvider } from './providers';
import type { Adapter, GauServerSession } from './index';
import { GauError } from './index';
type ProviderId<P> = P extends {
    id: infer T extends string;
} ? T : never;
export type ProviderIds<T> = T extends {
    providerMap: Map<infer K extends string, any>;
} ? K : string;
export type ProfileName<T, P extends string> = T extends {
    profiles: infer R;
} ? P extends keyof R ? keyof R[P] : never : never;
export interface ImpersonationConfig {
    enabled: boolean;
    /** Roles that can impersonate others. Defaults to adminRoles from roles config. */
    allowedRoles?: string[];
    /** Roles that cannot be impersonated. Defaults to adminRoles from roles config. */
    cannotImpersonate?: string[];
    /** Maximum impersonation duration in seconds. Defaults to 3600 (1 hour). */
    maxTTL?: number;
    /**
     * Hook called when impersonation starts.
     * Use this to log impersonation events.
     */
    onImpersonate?: (context: {
        adminUserId: string;
        targetUserId: string;
        reason?: string;
        timestamp: number;
    }) => void | Promise<void>;
}
export interface StartImpersonationOptions {
    /** Session duration in seconds (capped by maxTTL). */
    ttl?: number;
    /** Reason for impersonation, passed to onImpersonate hook. */
    reason?: string;
}
export interface ImpersonationResult {
    /** The impersonation session JWT. */
    token: string;
    /** Set-Cookie header for the impersonation session. */
    cookie: string;
    /** Set-Cookie header for stashing the admin's original session. */
    originalCookie: string;
    /** The maxAge in seconds. */
    maxAge: number;
}
export interface EndImpersonationResult {
    /** The restored admin session token. */
    token: string;
    /** Set-Cookie header for restoring the admin session. */
    cookie: string;
    /** Array of Set-Cookie headers to clear the stash cookie. */
    clearCookies: string[];
}
export interface CreateAuthOptions<TProviders extends AuthProvider[]> {
    /** The database adapter to use for storing users and accounts. */
    adapter: Adapter;
    /** Authentication providers to support. */
    providers: TProviders;
    /** Configured providers that cannot be unlinked once linked. Does not require enrollment. */
    requiredProviders?: readonly ProviderId<NoInfer<TProviders[number]>>[];
    /** Base path for authentication routes (defaults to '/api/auth'). */
    basePath?: string;
    /** Session management options */
    session?: {
        /** Strategy to use for sessions: 'auto' (default), 'cookie', or 'token'. */
        strategy?: 'auto' | 'cookie' | 'token';
    };
    /** Configuration for JWT signing and verification. */
    jwt?: {
        /** Signing algorithm: 'ES256' (default) or 'HS256'. */
        algorithm?: 'ES256' | 'HS256';
        /** Secret for HS256 or base64url-encoded private key for ES256 (overrides AUTH_SECRET). */
        secret?: string;
        /** Issuer claim (iss) for JWTs. */
        iss?: string;
        /** Audience claim (aud) for JWTs. */
        aud?: string;
        /** Default time-to-live in seconds for JWTs (defaults to 1 day). */
        ttl?: number;
    };
    /** Custom options for session cookies. */
    cookies?: Partial<SerializeOptions>;
    /**
     * Hook that fires right after provider.validateCallback() returns tokens,
     * but before any user lookup/link/create logic. Return { handled: true, response }
     * to short-circuit the default flow and send a custom response.
     */
    onOAuthExchange?: (context: {
        request: Request;
        providerId: string;
        state: string;
        /** Empty for an OpenID 2.0 assertion; the assertion is available on request.url. */
        code: string;
        codeVerifier: string;
        callbackUri?: string | null;
        redirectTo: string;
        cookies: Cookies;
        providerUser: AuthUser;
        tokens: OAuth2Tokens;
        isLinking: boolean;
        sessionUserId?: string;
    }) => Promise<{
        handled: true;
        response: Response;
    } | {
        handled: false;
    }>;
    /** Map/override the provider's profile right after token exchange. */
    mapExternalProfile?: (context: {
        request: Request;
        providerId: string;
        providerUser: AuthUser;
        tokens: OAuth2Tokens;
        isLinking: boolean;
    }) => Promise<AuthUser | Partial<AuthUser> | null | undefined>;
    /** Gate the link action just before persisting an account. */
    onBeforeLinkAccount?: (context: {
        request: Request;
        providerId: string;
        userId: string;
        providerUser: AuthUser;
        tokens: OAuth2Tokens;
    }) => Promise<{
        allow: true;
    } | {
        allow: false;
        response?: Response;
    }>;
    /** Observe or augment after link/update tokens. */
    onAfterLinkAccount?: (context: {
        request: Request;
        providerId: string;
        userId: string;
        providerUser: AuthUser;
        tokens: OAuth2Tokens;
        action: 'link' | 'update';
    }) => Promise<void>;
    /** Trusted hosts for CSRF protection: 'all' or array of hostnames (defaults to []). */
    trustHosts?: 'all' | string[];
    /** Account linking behavior: 'verifiedEmail' (default), 'always', or false. */
    autoLink?: 'verifiedEmail' | 'always' | false;
    /** Allow linking providers whose primary emails differ from the user's current primary email. Defaults to true. */
    allowDifferentEmails?: boolean;
    /** When linking a new provider, update missing user info (name/image/emailVerified) from provider profile. Defaults to false. */
    updateUserInfoOnLink?: boolean;
    /** Optional configuration for role-based access control. */
    roles?: {
        /** Default role for newly created users. */
        defaultRole?: string;
        /** Dynamically resolve the role at the moment of user creation. Return undefined to fall back to defaultRole. */
        resolveOnCreate?: (context: {
            providerId: string;
            profile: any;
            request: Request;
        }) => string | undefined;
        /** Roles that are considered admin-like for helper predicates and `session.user.isAdmin`. */
        adminRoles?: string[];
        /** Users that are always treated as admin for helper predicates and `session.user.isAdmin`. */
        adminUserIds?: string[];
    };
    /**
     * CORS configuration. When true (default): request Origin & allow credentials
     * When false, CORS headers are not added at all.
     * Provide an object to fine-tune behaviour.
     */
    cors?: true | false | {
        /**
         * Allowed origins.
         * - 'all' (default) allows any origin (reflected when credentials enabled),
         * - 'trust' reuses the createAuth trustHosts list
         * - specify an explicit array of full origins (e.g. https://app.example.com)
         *   or hostnames (e.g. app.example.com).
         * When array contains '*', it's treated as 'all'.
         */
        allowedOrigins?: 'all' | 'trust' | string[];
        /** Whether to send Access-Control-Allow-Credentials (defaults to true). */
        allowCredentials?: boolean;
        /** Allowed headers (defaults to ['Content-Type','Authorization','Cookie']). */
        allowedHeaders?: string[];
        /** Allowed methods (defaults to ['GET','POST','OPTIONS']). */
        allowedMethods?: string[];
        /** Exposed headers (optional). */
        exposeHeaders?: string[];
        /** Preflight max age in seconds (optional). */
        maxAge?: number;
    };
    /**
     * Named, server-defined profiles that group provider specific settings.
     * Clients can reference a profile by name (e.g. signIn('github', { profile: 'myprofile' })).
     */
    profiles?: ProfilesConfig<TProviders>;
    /**
     * Custom error handler. Return a Response to override default behavior.
     * Return undefined to use default handling (errorRedirect or HTML page).
     *
     * @example
     * onError: ({ error, request }) => {
     *   console.error('Auth error:', error.code, error.message)
     *   if (error.code === 'CSRF_INVALID') {
     *     return redirect('/login?error=session_expired')
     *   }
     * }
     */
    onError?: (context: {
        error: GauError;
        request: Request;
    }) => Response | Promise<Response | undefined> | undefined;
    /**
     * URL to redirect user-facing errors to.
     * Error details passed as query params: ?code=...&message=...&status=...&redirect=...
     *
     * If not set, gau renders its built-in error page for user-facing errors,
     * or returns JSON for API errors.
     *
     * @example
     * errorRedirect: '/auth/error' // Your custom error page
     */
    errorRedirect?: string;
    /**
     * User impersonation.
     * When enabled, admins can impersonate other users for support/debugging.
     */
    impersonation?: ImpersonationConfig;
}
export interface IssueSessionOptions {
    /** Custom claims to include in the session JWT. */
    data?: Record<string, unknown>;
    /** Time-to-live in seconds (defaults to auth's configured jwt.ttl). */
    ttl?: number;
}
export interface IssueSessionResult {
    /** The raw JWT session token (for Bearer auth or storage). */
    token: string;
    /** The serialized Set-Cookie header value (for web apps). */
    cookie: string;
    /** The cookie name used by gau. */
    cookieName: string;
    /** The maxAge in seconds. */
    maxAge: number;
}
export interface RefreshSessionOptions {
    /** Override the default TTL for the new token. */
    ttl?: number;
    /**
     * Only refresh if past this fraction of TTL (0-1).
     * Example: 0.5 means only refresh if session is past 50% of its lifetime.
     */
    threshold?: number;
}
export interface RefreshSessionResult extends IssueSessionResult {
    /**
     * How the original token was provided.
     * - 'cookie': Token was extracted from the Cookie header
     * - 'bearer': Token was extracted from Authorization: Bearer header
     * - 'token': A raw token string was passed directly
     */
    source: 'cookie' | 'bearer' | 'token';
}
export type Auth<TProviders extends AuthProvider[] = AuthProvider[]> = Omit<Adapter, 'unlinkAccount'> & {
    /** Unlink with required-provider and atomic last-login protection. Optionally require an expected owner. */
    unlinkAccount: (provider: string, providerAccountId: string, options?: {
        userId: string;
    }) => Promise<void>;
    providerMap: Map<ProviderId<TProviders[number]>, TProviders[number]>;
    basePath: string;
    cookieOptions: SerializeOptions;
    jwt: {
        ttl: number;
    };
    hashVerification: (value: string) => Promise<string>;
    onOAuthExchange?: CreateAuthOptions<TProviders>['onOAuthExchange'];
    mapExternalProfile?: CreateAuthOptions<TProviders>['mapExternalProfile'];
    onBeforeLinkAccount?: CreateAuthOptions<TProviders>['onBeforeLinkAccount'];
    onAfterLinkAccount?: CreateAuthOptions<TProviders>['onAfterLinkAccount'];
    signJWT: <U extends Record<string, unknown>>(payload: U, customOptions?: Partial<SignOptions>) => Promise<string>;
    verifyJWT: <U = Record<string, unknown>>(token: string, customOptions?: Partial<VerifyOptions>) => Promise<U | null>;
    createSession: (userId: string, data?: Record<string, unknown>, ttl?: number) => Promise<string>;
    validateSession: (token: string) => Promise<GauServerSession | null>;
    /**
     * Issue a session for a user, returning both the token and a Set-Cookie header.
     * Useful for guest login, invite redemption, admin impersonation, etc.
     */
    issueSession: (userId: string, options?: IssueSessionOptions) => Promise<IssueSessionResult>;
    /**
     * Refresh an existing session, issuing a new token with extended TTL.
     * Preserves custom claims from the original token.
     *
     * @param tokenOrRequest - The existing session token, or a Request to extract the token from
     * @param options.ttl - Override the default TTL for the new token
     * @param options.threshold - Only refresh if past this fraction of TTL (0-1).
     *   When set, returns null if below threshold.
     *   Example: 0.5 means only refresh if session is past 50% of its lifetime.
     * @returns The refreshed session with source info, or null if invalid/expired/below threshold
     */
    refreshSession: (tokenOrRequest: string | Request, options?: RefreshSessionOptions) => Promise<RefreshSessionResult | null>;
    /**
     * Get a valid access token for a linked provider. If the stored token is expired and a refresh token exists,
     * this will refresh it using the provider's refreshAccessToken and persist rotated tokens.
     */
    getAccessToken: (userId: string, providerId: string) => Promise<{
        accessToken: string;
        expiresAt?: number | null;
    } | null>;
    /**
     * Start impersonating a target user.
     * Requires impersonation to be enabled and the admin user to have appropriate permissions.
     *
     * @param adminUserId - The ID of the user initiating impersonation (must have allowed role)
     * @param targetUserId - The ID of the user to impersonate
     * @param options - Optional configuration for the impersonation session
     * @returns ImpersonationResult with tokens and cookies, or null if impersonation is not allowed
     */
    startImpersonation: (adminUserId: string, targetUserId: string, options?: StartImpersonationOptions) => Promise<ImpersonationResult | null>;
    /**
     * End an active impersonation session and restore the admin's original session.
     * Extracts the stashed session from the request cookies.
     *
     * @param request - The request containing the stashed session cookie
     * @returns EndImpersonationResult with restored session, or null if no stash found
     */
    endImpersonation: (request: Request) => Promise<EndImpersonationResult | null>;
    trustHosts: 'all' | string[];
    autoLink: 'verifiedEmail' | 'always' | false;
    allowDifferentEmails: boolean;
    updateUserInfoOnLink: boolean;
    sessionStrategy: 'auto' | 'cookie' | 'token';
    development: boolean;
    roles: {
        defaultRole: string;
        resolveOnCreate?: (context: {
            providerId: string;
            profile: any;
            request: Request;
        }) => string | undefined;
        adminRoles: string[];
        adminUserIds: string[];
    };
    cors: false | {
        allowedOrigins: 'all' | 'trust' | string[];
        allowCredentials: boolean;
        allowedHeaders: string[];
        allowedMethods: string[];
        exposeHeaders?: string[];
        maxAge?: number;
    };
    profiles: ResolvedProfiles<TProviders>;
    onError?: CreateAuthOptions<TProviders>['onError'];
    errorRedirect?: string;
    impersonation: ImpersonationConfig | null;
};
export interface ProfileDefinition {
    scopes?: string[];
    redirectUri?: string;
    /** When true, this profile can only be linked to an existing session; standalone sign-in is disabled. */
    linkOnly?: boolean;
    /** Additional provider-specific authorization params. */
    params?: Record<string, string>;
}
type ProviderIdOfArray<TProviders extends AuthProvider[]> = ProviderId<TProviders[number]>;
type ProviderConfigFor<TProviders extends AuthProvider[], K extends string> = Extract<TProviders[number], OAuthProvider<K, any>> extends OAuthProvider<any, infer C> ? C : OAuthProviderConfig;
export type ProfilesConfig<TProviders extends AuthProvider[]> = Partial<{
    [K in ProviderIdOfArray<TProviders>]: Record<string, ProfileDefinition & ProviderProfileOverrides<ProviderConfigFor<TProviders, K>>>;
}>;
export type ResolvedProfiles<TProviders extends AuthProvider[]> = ProfilesConfig<TProviders>;
export declare function createAuth<const TProviders extends AuthProvider[]>({ adapter, providers, requiredProviders, basePath, jwt: jwtConfig, session: sessionConfig, cookies: cookieConfig, onOAuthExchange, mapExternalProfile, onBeforeLinkAccount, onAfterLinkAccount, trustHosts, autoLink, allowDifferentEmails, updateUserInfoOnLink, roles: rolesConfig, cors, profiles: profilesConfig, onError, errorRedirect, impersonation: impersonationConfig, }: CreateAuthOptions<TProviders>): Auth<TProviders>;
export {};
//# sourceMappingURL=createAuth.d.ts.map