import type { Auth } from '../createAuth';
import type { Cookies } from '../cookies';
export interface OAuthTransaction {
    providerId: string;
    state: string;
    codeVerifier?: string;
    nonce?: string;
    redirectTo: string;
    callbackUri?: string;
    returnTo?: string;
    overrides?: Record<string, unknown>;
    linkingToken?: string;
    clientChallenge?: string;
}
export declare function clearOAuthTransactionCookie(cookies: Cookies, auth: Auth): void;
export declare function storeOAuthTransaction(auth: Auth, cookies: Cookies, transaction: OAuthTransaction): Promise<void>;
/** Consume before checking callback fields, including errors. CAS rejects concurrent redemptions. */
export declare function consumeOAuthTransaction(auth: Auth, cookies: Cookies, providerId: string, state: string | null): Promise<OAuthTransaction>;
//# sourceMappingURL=oauthTransaction.d.ts.map