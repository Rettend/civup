export declare const SESSION_TOKEN_KEY = "__gau-session-token";
export declare const REFRESHED_TOKEN_HEADER = "X-Refreshed-Token";
export declare function storeSessionToken(token: string): void;
export declare function getSessionToken(): string | null;
export declare function clearSessionToken(): void;
export declare function handleRefreshedToken(response: Response): void;
export declare function generatePKCE(): Promise<{
    codeVerifier: string;
    codeChallenge: string;
}>;
//# sourceMappingURL=token.d.ts.map