import type { OAuthProvider, OAuthProviderConfig } from '../index';
export type ChatGPTConfig = Omit<OAuthProviderConfig, 'clientSecret'> & {
    clientSecret?: string;
};
/** Website identity sign-in. ChatGPT plan access uses a separate client and authorization flow. */
export declare function ChatGPT(config: ChatGPTConfig): OAuthProvider<'chatgpt', ChatGPTConfig>;
//# sourceMappingURL=chatgpt.d.ts.map