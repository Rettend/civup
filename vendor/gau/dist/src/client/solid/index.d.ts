import type { Accessor, ParentProps, Resource } from 'solid-js';
import type { GauSession, ProviderIds } from '../../core';
import type { ClientAuthControls } from '../shared/clientAuth';
import type { AuthClient } from '../vanilla';
interface AuthContextValue<TAuth = unknown> extends ClientAuthControls<TAuth> {
    session: Accessor<GauSession<ProviderIds<TAuth>>>;
    isLoading: Accessor<boolean>;
    sessionError: Accessor<unknown | null>;
}
interface AuthProviderProps<TAuth = unknown> extends ParentProps {
    client?: AuthClient<TAuth>;
    auth?: TAuth;
    baseUrl?: string;
    scheme?: string;
    redirectTo?: string;
    /**
     * Optional session accessor from `createAsync()` for SSR support.
     * When provided, the session is fetched server-side and serialized into HTML.
     *
     * @example
     * ```tsx
     * const session = createAsync(() => getSession())
     * <AuthProvider session={session}>
     * ```
     */
    session?: Accessor<GauSession<ProviderIds<TAuth>> | undefined> | Resource<GauSession<ProviderIds<TAuth>>>;
}
export declare function AuthProvider<const TAuth = unknown>(props: AuthProviderProps<TAuth>): import("solid-js").JSX.Element;
export declare function useAuth<const TAuth = unknown>(): AuthContextValue<TAuth>;
export { Protected } from './Protected';
//# sourceMappingURL=index.d.ts.map