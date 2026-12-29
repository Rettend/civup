import type { GauSession, ProviderIds } from '../../core';
import type { ClientAuthControls } from '../shared/clientAuth';
import type { AuthClient } from '../vanilla';
interface AuthContextValue<TAuth = unknown> extends ClientAuthControls<TAuth> {
    session: GauSession<ProviderIds<TAuth>>;
    isLoading: boolean;
    sessionError: unknown | null;
}
export declare function createSvelteAuth<const TAuth = unknown>({ baseUrl, scheme, redirectTo: defaultRedirectTo, session: initialSession, client: suppliedClient, replaceUrl, }?: {
    baseUrl?: string;
    scheme?: string;
    redirectTo?: string;
    session?: GauSession<ProviderIds<TAuth>>;
    client?: AuthClient<TAuth>;
    replaceUrl?: (url: string) => void | Promise<void>;
}): {
    setSession(next: GauSession<ProviderIds<TAuth>>): void;
};
export declare function useAuth<const TAuth = unknown>(): AuthContextValue<TAuth>;
export {};
//# sourceMappingURL=index.svelte.d.ts.map