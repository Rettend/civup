import type { OAuthProvider, OAuthProviderConfig } from '../index';
interface MicrosoftConfig extends OAuthProviderConfig {
    tenant?: 'common' | 'organizations' | 'consumers' | (string & {});
    prompt?: 'login' | 'none' | 'consent' | 'select_account' | (string & {});
}
export declare function Microsoft(config: MicrosoftConfig): OAuthProvider<'microsoft', MicrosoftConfig>;
export {};
//# sourceMappingURL=microsoft.d.ts.map