import type { SerializeOptions } from 'cookie';
export declare const DEFAULT_COOKIE_SERIALIZE_OPTIONS: SerializeOptions;
export type Cookie = [string, string, SerializeOptions];
export declare function parseCookies(cookieHeader: string | null | undefined): Map<string, string>;
export declare class Cookies {
    #private;
    private readonly requestCookies;
    private readonly defaultOptions;
    constructor(requestCookies: Map<string, string>, defaultOptions: SerializeOptions);
    get(name: string): string | undefined;
    set(name: string, value: string, options?: SerializeOptions): void;
    delete(name: string, options?: Omit<SerializeOptions, 'expires' | 'maxAge'>): void;
    toHeaders(): Headers;
}
export declare const CSRF_COOKIE_NAME = "__gau-csrf-token";
export declare const SESSION_COOKIE_NAME = "__gau-session-token";
export declare const SESSION_STASH_COOKIE_NAME = "__gau-session-stash";
export declare const SESSION_STRATEGY_COOKIE_NAME = "__gau-session-strategy";
export declare const LINKING_TOKEN_COOKIE_NAME = "__gau-linking-token";
export declare const PKCE_COOKIE_NAME = "__gau-pkce-code-verifier";
export declare const CALLBACK_URI_COOKIE_NAME = "__gau-callback-uri";
export declare const PROVIDER_OPTIONS_COOKIE_NAME = "__gau-provider-options";
export declare const CLIENT_CHALLENGE_COOKIE_NAME = "__gau-client-challenge";
export declare const OAUTH_TRANSACTION_COOKIE_NAME = "__gau-oauth-transaction";
export declare const CSRF_MAX_AGE: number;
//# sourceMappingURL=cookies.d.ts.map