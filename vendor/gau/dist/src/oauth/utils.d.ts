import type { OAuthProviderConfig, RefreshedTokens } from './index';
import { OAuth2Client } from 'arctic';
export declare function createOAuthUris(): {
    state: string;
    codeVerifier: string;
};
export declare function createOAuthClientResolver(config: Pick<OAuthProviderConfig, 'clientId' | 'clientSecret' | 'redirectUri'>): (redirectUri?: string) => OAuth2Client;
export declare function mergeOAuthParams(configParams?: Record<string, string>, optionParams?: Record<string, string>): {
    [x: string]: string;
};
export declare function applyOAuthParams(url: URL, params?: Record<string, string>, omitKeys?: string[]): URL;
export declare function createOAuthAuthorizationUrl(options: {
    client: OAuth2Client;
    authorizationUrl: string;
    state: string;
    codeVerifier: string;
    scopes: string[];
    configParams?: Record<string, string>;
    params?: Record<string, string>;
    extraParams?: Record<string, string>;
    omitParamKeys?: string[];
}): Promise<URL>;
export declare function normalizeRefreshedTokens(tokens: Record<string, any>, refreshToken: string): RefreshedTokens;
export declare function refreshOAuthAccessToken(options: {
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    scopes?: string[];
}): Promise<RefreshedTokens>;
//# sourceMappingURL=utils.d.ts.map