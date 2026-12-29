import type { GauSession, ProviderIds } from '../../core';
import type { AuthAction } from './email';
type Session<TAuth = unknown> = GauSession<ProviderIds<TAuth>>;
export interface ClientAuthControls<TAuth = unknown> {
    signIn: AuthAction<TAuth, void>;
    linkAccount: AuthAction<TAuth, void>;
    unlinkAccount: (provider: ProviderIds<TAuth>) => Promise<void>;
    signOut: () => Promise<void>;
    refresh: () => Promise<void>;
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}
interface ClientAuthClient<TAuth = unknown> {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    refreshSession: () => Promise<Session<TAuth>>;
    handleRedirectCallback: (replaceUrl?: (url: string) => void | Promise<void>) => Promise<boolean>;
    onSessionChange: (listener: (session: Session<TAuth>) => void) => () => void;
    sessionError?: unknown | null;
    onSessionError?: (listener: (error: unknown | null) => void) => () => void;
    startTauriBridge: () => Promise<(() => void) | void>;
    signIn: AuthAction<TAuth, string>;
    linkAccount: AuthAction<TAuth, string>;
    unlinkAccount: (provider: ProviderIds<TAuth>) => Promise<boolean>;
    signOut: () => Promise<void>;
}
interface BrowserAuthEnvironment {
    isBrowser: () => boolean;
    isTauri: () => boolean;
    origin: () => string;
    href: () => string;
    navigate: (url: string) => void;
}
interface ClientAuthOptions<TAuth = unknown> {
    client: ClientAuthClient<TAuth>;
    redirectTo?: string;
    /** Skip the fallback session request during mount when hydration supplied the initial session. */
    refreshOnMount?: boolean;
    setSession: (session: Session<TAuth>) => void;
    onReady?: () => void;
    onRefreshing?: (refreshing: boolean) => void;
    onSessionError?: (error: unknown | null) => void;
    replaceUrl?: (url: string) => void | Promise<void>;
    logger?: Pick<Console, 'error'>;
    env?: Partial<BrowserAuthEnvironment>;
}
export declare function createEmptyClientSession<TProviders extends string = string>(): GauSession<TProviders>;
export declare function createClientAuth<const TAuth = unknown>({ client, redirectTo: defaultRedirectTo, refreshOnMount, setSession, onReady, onRefreshing, onSessionError, replaceUrl, logger, env, }: ClientAuthOptions<TAuth>): {
    mount: () => () => void;
    controls: ClientAuthControls<TAuth>;
};
export {};
//# sourceMappingURL=clientAuth.d.ts.map