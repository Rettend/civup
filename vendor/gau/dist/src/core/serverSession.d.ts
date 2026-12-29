import type { AuthProvider } from './providers';
import type { CreateAuthOptions, ProviderIds } from './createAuth';
import type { GauServerSession, GauSession } from './index';
import { createAuth } from './index';
export type AuthInstance<TProviders extends AuthProvider[]> = ReturnType<typeof createAuth<TProviders>>;
export declare function resolveAuth<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>): AuthInstance<TProviders>;
export declare function getAuthProviders<const TProviders extends AuthProvider[]>(auth: AuthInstance<TProviders>): ProviderIds<AuthInstance<TProviders>>[];
export declare function resolveServerSession<const TProviders extends AuthProvider[]>(auth: AuthInstance<TProviders>, request: Request): Promise<GauServerSession<ProviderIds<AuthInstance<TProviders>>>>;
export declare function createRequestSessionCache<const TProviders extends AuthProvider[]>(auth: AuthInstance<TProviders>, request: Request, preloadedServerSession?: GauServerSession<ProviderIds<AuthInstance<TProviders>>>): {
    getServerSession: () => Promise<GauServerSession<ProviderIds<AuthInstance<TProviders>>>>;
    getSession: () => Promise<GauSession<ProviderIds<AuthInstance<TProviders>>>>;
};
//# sourceMappingURL=serverSession.d.ts.map