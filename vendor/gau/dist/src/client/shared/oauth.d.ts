export declare function createBrowserOAuthFlow(baseUrl: string): {
    authorize(provider: string, options?: {
        redirectTo?: string;
        profile?: string;
    }): Promise<string>;
    complete(code: string): Promise<string>;
};
//# sourceMappingURL=oauth.d.ts.map