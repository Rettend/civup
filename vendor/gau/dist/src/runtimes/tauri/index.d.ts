import type { ProfileName, ProviderIds } from '../../core';
export * from './oauth';
export declare function isTauri(): boolean;
export declare function signInWithTauri<const TAuth = unknown, P extends ProviderIds<TAuth> = ProviderIds<TAuth>, PR extends (ProfileName<TAuth, P> | string) | undefined = undefined>(provider: P, baseUrl: string, scheme?: string, redirectOverride?: string, profile?: PR): Promise<void>;
export declare function setupTauriListener(handler: (url: string) => Promise<void>): Promise<(() => void) | void>;
export declare function handleTauriDeepLink(url: string, baseUrl: string, scheme: string, onToken: (token: string) => Promise<void> | void): Promise<void>;
export declare function linkAccountWithTauri<const TAuth = unknown, P extends ProviderIds<TAuth> = ProviderIds<TAuth>, PR extends (ProfileName<TAuth, P> | string) | undefined = undefined>(provider: P, baseUrl: string, scheme?: string, redirectOverride?: string, profile?: PR): Promise<void>;
export declare function startAuthBridge(baseUrl: string, scheme: string, onToken: (token: string) => Promise<void> | void): Promise<(() => void) | void>;
//# sourceMappingURL=index.d.ts.map