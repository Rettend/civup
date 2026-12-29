import type { JWTPayload } from 'jose';
export type OIDCClientAuthentication = {
    tokenEndpointAuthMethod?: 'none';
    clientSecret?: never;
} | {
    tokenEndpointAuthMethod: 'client_secret_basic';
    clientSecret: string;
};
export type OIDCClientConfig = OIDCClientAuthentication & {
    issuer: string;
    clientId: string;
    /** Defaults to RS256. Discovery cannot widen this allowlist. */
    signingAlgorithms?: string[];
    fetch?: typeof fetch;
};
export interface OIDCDiscovery {
    issuer: string;
    authorization_endpoint: string;
    token_endpoint: string;
    jwks_uri: string;
    id_token_signing_alg_values_supported: string[];
    token_endpoint_auth_methods_supported?: string[];
}
export interface OIDCTokenResponse {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    token_type?: string;
    scope?: string;
    expires_in?: number;
    [key: string]: unknown;
}
/** Shared discovery, token exchange, and signature verification for web and local OIDC clients. */
export declare function createOIDCClient(config: OIDCClientConfig): {
    getDiscovery: () => Promise<OIDCDiscovery>;
    exchangeAuthorizationCode: (options: {
        code: string;
        codeVerifier: string;
        redirectUri: string;
    }) => Promise<OIDCTokenResponse>;
    verifyIdToken: (idToken: string, expectedNonce: string) => Promise<JWTPayload>;
};
//# sourceMappingURL=oidc.d.ts.map