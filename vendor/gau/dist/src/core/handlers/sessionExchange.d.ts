import type { Auth } from '../createAuth';
import type { VerificationStore } from '../verification';
export declare function requireSessionExchangeStore(auth: Auth): VerificationStore;
export declare function validateClientChallenge(challenge: string): void;
export declare function usesSessionExchange(auth: Auth, requestUrl: URL, redirectUrl: URL, challenge?: string | null): boolean;
/** Only the random code leaves the server; storage contains its hash, user, and S256 challenge. */
export declare function issueSessionExchange(auth: Auth, userId: string, challenge: string): Promise<string>;
/** Consume only after PKCE succeeds. Never restore a code if session creation fails. */
export declare function consumeSessionExchange(auth: Auth, code: string, codeVerifier: string): Promise<string>;
//# sourceMappingURL=sessionExchange.d.ts.map