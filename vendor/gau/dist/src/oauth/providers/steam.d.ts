import type { OAuthProvider } from '../index';
export interface SteamConfig {
    /** Optional server-only Steam Web API key for display names and avatars. */
    apiKey?: string;
    redirectUri?: string;
    /** Defaults to the callback origin. Must contain the callback URL. */
    realm?: string;
    linkOnly?: boolean;
}
/** Steam identity sign-in through OpenID 2.0. Steam does not issue OAuth tokens or email addresses. */
export declare function Steam(config?: SteamConfig): OAuthProvider<'steam', SteamConfig> & Required<Pick<OAuthProvider, 'validateOpenIDCallback'>>;
//# sourceMappingURL=steam.d.ts.map