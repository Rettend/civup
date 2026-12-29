import type { GauSession, ProviderIds } from '../../core';
import type { AuthClient } from '../vanilla';
import type { ClientAuthControls } from '../shared/clientAuth';
export interface MarkoAuthValue<TAuth = unknown> extends ClientAuthControls<TAuth> {
    session: GauSession<ProviderIds<TAuth>>;
    isLoading: boolean;
}
/** Create inside a browser lifecycle. Pass the result explicitly to child tags. */
export declare function createMarkoAuth<TAuth = unknown>(options: {
    session?: GauSession<ProviderIds<TAuth>>;
    client?: AuthClient<TAuth>;
    baseUrl?: string;
    onSession: (session: GauSession<ProviderIds<TAuth>>) => void;
    onLoading?: (loading: boolean) => void;
    onSessionError?: (error: unknown | null) => void;
}): {
    signIn: import("../shared/email").AuthAction<TAuth, void>;
    linkAccount: import("../shared/email").AuthAction<TAuth, void>;
    unlinkAccount: (provider: ProviderIds<TAuth>) => Promise<void>;
    signOut: () => Promise<void>;
    refresh: () => Promise<void>;
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    setSession: (session: GauSession<ProviderIds<TAuth>>) => void;
    dispose: () => void;
};
//# sourceMappingURL=index.d.ts.map