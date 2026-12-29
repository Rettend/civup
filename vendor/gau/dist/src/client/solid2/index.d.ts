import type { JSX } from '@solidjs/web';
import type { Accessor } from 'solid-js';
import type { GauSession, ProviderIds } from '../../core';
import type { ClientAuthControls } from '../shared/clientAuth';
import type { AuthClient } from '../vanilla';
interface AuthContextValue<TAuth = unknown> extends ClientAuthControls<TAuth> {
    session: Accessor<GauSession<ProviderIds<TAuth>>>;
    isLoading: Accessor<boolean>;
    sessionError: Accessor<unknown | null>;
}
type SessionValue<TAuth = unknown> = GauSession<ProviderIds<TAuth>>;
type SessionInput<TAuth = unknown> = SessionValue<TAuth> | Accessor<SessionValue<TAuth>>;
interface AuthProviderProps<TAuth = unknown> {
    client?: AuthClient<TAuth>;
    auth?: TAuth;
    baseUrl?: string;
    scheme?: string;
    redirectTo?: string;
    children?: JSX.Element;
    /**
     * Optional session value or server-function-backed accessor for SSR hydration.
     * It remains the initial source until an explicit client refresh or mutation
     * supplies a client-owned session. No redundant `/session` request is made
     * when this property is present.
     *
     * @example
     * ```tsx
     * const [session] = createSignal(() => getSession(), { deferStream: true })
     * <Loading>
     *   <AuthProvider session={session}>
     *     {props.children}
     *   </AuthProvider>
     * </Loading>
     * ```
     */
    session?: SessionInput<TAuth>;
}
export declare function AuthProvider<const TAuth = unknown>(props: AuthProviderProps<TAuth>): JSX.Element;
export declare function useAuth<const TAuth = unknown>(): AuthContextValue<TAuth>;
export { Protected } from './Protected';
export { configureServerFunctions } from './serverFunctions';
export type { ServerFunctionsOptions } from './serverFunctions';
//# sourceMappingURL=index.d.ts.map