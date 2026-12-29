import type { ProfileName, ProviderIds } from '../../core';
export interface EmailStartOptions {
    email: string;
    redirectTo?: string;
    challengeId?: never;
    code?: never;
}
export interface EmailVerifyOptions {
    challengeId: string;
    code: string;
    email?: never;
}
export interface EmailChallengeResult {
    status: 'verification-required';
    challengeId: string;
    expiresAt: number;
    retryAfter: number;
}
export interface EmailAuthenticatedResult {
    status: 'authenticated';
}
export type EmailOptions = EmailStartOptions | EmailVerifyOptions;
export type EmailResult<O extends EmailOptions> = O extends EmailStartOptions ? EmailChallengeResult : EmailAuthenticatedResult;
export type EmailProviderId<T> = 'email' extends ProviderIds<T> ? 'email' : never;
export type OAuthProviderIds<T> = Exclude<ProviderIds<T>, 'email'>;
export interface AuthAction<T, R> {
    <O extends EmailOptions>(provider: EmailProviderId<T>, options: O): Promise<EmailResult<O>>;
    <P extends OAuthProviderIds<T>, PR extends (ProfileName<T, P> | string) | undefined = undefined>(provider: P, options?: {
        redirectTo?: string;
        profile?: PR;
    }): Promise<R>;
}
/** Proof stays in the initiating client, including across page reloads. */
export declare function createEmailFlow(baseUrl: string): {
    start(): Promise<{
        verifier: string;
        clientChallenge: string;
    }>;
    save(id: string, verifier: string): void;
    get(id: string): string;
    clear(id: string): void;
};
//# sourceMappingURL=email.d.ts.map