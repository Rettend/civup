import type { GauSession, ProfileName, ProviderIds } from '../../core';
import type { EmailOptions, EmailProviderId, EmailResult, OAuthProviderIds } from '../shared/email';
export { clearSessionToken, getSessionToken, handleRefreshedToken, REFRESHED_TOKEN_HEADER, SESSION_TOKEN_KEY, storeSessionToken, } from '../token';
export type { EmailStartOptions, EmailVerifyOptions, EmailChallengeResult, EmailAuthenticatedResult, } from '../shared/email';
export { AuthClientError } from '../shared/session';
export interface AuthClientOptions<TAuth = unknown> {
    baseUrl: string;
    scheme?: string;
    session?: GauSession<ProviderIds<TAuth>>;
    /** Omit uses bearer-only sessions and browser PKCE. Defaults to include in browsers and omit in Tauri. */
    credentials?: RequestCredentials;
}
type SessionListener<TAuth = unknown> = (session: GauSession<ProviderIds<TAuth>>) => void;
export declare function createAuthClient<const TAuth = unknown>({ baseUrl, scheme, session, credentials, }: AuthClientOptions<TAuth>): {
    /** Apply fresh server data after navigation. This does not authenticate a request. */
    setSession(session: GauSession<ProviderIds<TAuth>>): void;
    readonly session: GauSession<ProviderIds<TAuth>>;
    readonly sessionError: unknown;
    readonly sessionLoaded: boolean;
    onSessionError(listener: (error: unknown | null) => void): () => boolean;
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    fetchSession: () => Promise<GauSession<ProviderIds<TAuth>>>;
    refreshSession: () => Promise<GauSession<ProviderIds<TAuth>>>;
    applySessionToken: (token: string) => Promise<void>;
    handleRedirectCallback: (replaceUrl?: (url: string) => void) => Promise<boolean>;
    onSessionChange: (listener: SessionListener<TAuth>) => () => void;
    signIn: {
        <O extends EmailOptions>(provider: EmailProviderId<TAuth>, options: O): Promise<EmailResult<O>>;
        <P extends OAuthProviderIds<TAuth>, PR extends (ProfileName<TAuth, P> | string) | undefined = undefined>(provider: P, options?: {
            redirectTo?: string;
            profile?: PR;
        }): Promise<string>;
    };
    linkAccount: {
        <O extends EmailOptions>(provider: EmailProviderId<TAuth>, options: O): Promise<EmailResult<O>>;
        <P extends OAuthProviderIds<TAuth>, PR extends (ProfileName<TAuth, P> | string) | undefined = undefined>(provider: P, options?: {
            redirectTo?: string;
            profile?: PR;
        }): Promise<string>;
    };
    unlinkAccount: <P extends ProviderIds<TAuth>>(provider: P) => Promise<boolean>;
    signOut: () => Promise<void>;
    startTauriBridge: () => Promise<(() => void) | void>;
};
export type AuthClient<TAuth = unknown> = ReturnType<typeof createAuthClient<TAuth>>;
//# sourceMappingURL=index.d.ts.map