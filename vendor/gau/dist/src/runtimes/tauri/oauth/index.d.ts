/** Account-picker data only. Credentials remain in the native store. */
export interface ChatGPTAccount {
    id: string;
    clientId: string;
    issuer: string;
    subject: string;
    email: string | null;
    emailVerified: boolean | null;
    name: string | null;
    picture: string | null;
    scopes: string[];
    status: 'ready' | 'identity-only' | 'signed-out' | 'reauth-required';
    /** Unix milliseconds. */
    createdAt: number;
    /** Unix milliseconds. */
    updatedAt: number;
}
export interface ChatGPTSignOutResult {
    account: ChatGPTAccount;
    revocation: 'revoked' | 'not-attempted' | 'failed';
}
export interface ChatGPTSignInOptions {
    accountId?: string;
    prompt?: 'consent';
    signal?: AbortSignal;
}
export interface ChatGPTClient {
    signIn: (options?: ChatGPTSignInOptions) => Promise<ChatGPTAccount>;
    listAccounts: () => Promise<ChatGPTAccount[]>;
    signOut: (accountId: string) => Promise<ChatGPTSignOutResult>;
    /** Select an account explicitly. Rust supplies its credentials for each request. */
    createFetch: (accountId: string) => typeof globalThis.fetch;
    /** Abort this client's pending operations. Saved accounts are not removed. */
    close: () => Promise<void>;
}
/** A safe error: arbitrary native/provider messages are never forwarded. */
export declare class ChatGPTError extends Error {
    readonly code?: string;
    constructor(code?: string);
}
/** Creates a lazy client for tauri-plugin-gau. Safe to construct during SSR. */
export declare function createChatGPT(): ChatGPTClient;
//# sourceMappingURL=index.d.ts.map