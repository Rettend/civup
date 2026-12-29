export declare const ErrorMessages: {
    readonly EMAIL_VERIFICATION_INVALID: 'The code or link is invalid or has expired. Request a new email.';
    readonly EMAIL_RATE_LIMITED: 'Too many requests. Try again later.';
    readonly EMAIL_SEND_FAILED: 'Could not send the email. Try again later.';
    readonly EMAIL_BROWSER_MISMATCH: 'Open this link in the browser where you requested it, or enter the code there.';
    readonly CSRF_INVALID: 'Invalid CSRF token';
    readonly PKCE_MISSING: 'Missing PKCE code verifier';
    readonly PKCE_CHALLENGE_MISSING: 'Missing PKCE challenge';
    readonly OAUTH_CANCELLED: 'Authentication was cancelled';
    readonly PROVIDER_NOT_FOUND: 'Provider not found';
    readonly AUTHORIZATION_URL_FAILED: 'Could not create authorization URL';
    readonly USER_NOT_FOUND: 'User not found';
    readonly USER_CREATE_FAILED: 'Failed to create user';
    readonly ACCOUNT_ALREADY_LINKED: 'Account already linked to another user';
    readonly ACCOUNT_LINK_FAILED: 'Failed to link account';
    readonly ACCOUNT_NOT_LINKED: 'Account not linked';
    readonly CANNOT_UNLINK_LAST_ACCOUNT: 'Cannot unlink the last account';
    readonly CANNOT_UNLINK_LAST_LOGIN: 'Cannot unlink the last usable sign-in account';
    readonly CANNOT_UNLINK_REQUIRED_PROVIDER: 'Cannot unlink a required provider';
    readonly EMAIL_ALREADY_EXISTS: 'An account with this email already exists';
    readonly EMAIL_MISMATCH: 'Email mismatch between existing account and provider';
    readonly LINKING_NOT_ALLOWED: 'Linking not allowed';
    readonly LINK_ONLY_PROVIDER: 'Sign-in with this provider is disabled. Please link it to an existing account.';
    readonly UNAUTHORIZED: 'Unauthorized';
    readonly FORBIDDEN: 'Forbidden';
    readonly SESSION_INVALID: 'Invalid session';
    readonly SESSION_VALIDATION_FAILED: 'Failed to validate session';
    readonly TOKEN_INVALID: 'Invalid token';
    readonly TOKEN_EXPIRED: 'Token expired';
    readonly CODE_VERIFIER_INVALID: 'Invalid code verifier';
    readonly NOT_FOUND: 'Not found';
    readonly METHOD_NOT_ALLOWED: 'Method not allowed';
    readonly INVALID_REQUEST: 'Invalid request';
    readonly INVALID_REDIRECT_URL: 'Invalid redirect URL';
    readonly UNTRUSTED_HOST: 'Untrusted redirect host';
    readonly UNKNOWN_PROFILE: 'Unknown profile';
    readonly INTERNAL_ERROR: 'An unexpected error occurred';
    readonly IMPERSONATION_DISABLED: 'Impersonation is not enabled';
    readonly IMPERSONATION_NOT_ALLOWED: 'You are not allowed to impersonate users';
    readonly IMPERSONATION_TARGET_PROTECTED: 'Cannot impersonate users with protected roles';
};
export type ErrorCode = keyof typeof ErrorMessages;
export declare const ErrorCodes: {
    [K in ErrorCode]: K;
};
/**
 * Default HTTP status codes for each error code.
 * Errors not listed here default to 400.
 */
export declare const ErrorStatuses: Partial<Record<ErrorCode, number>>;
export interface GauErrorOptions {
    /** HTTP status code (uses default for error code if not specified) */
    status?: number;
    /** URL to redirect to after showing error (for OAuth flow errors) */
    redirectUrl?: string;
    /** Original error that caused this error */
    cause?: unknown;
}
export declare class GauError extends Error {
    readonly code: ErrorCode;
    readonly status: number;
    readonly redirectUrl?: string;
    readonly cause?: unknown;
    constructor(code: ErrorCode, messageOrOptions?: string | GauErrorOptions, options?: GauErrorOptions);
    toJSON(): {
        error: string;
        code: "ACCOUNT_ALREADY_LINKED" | "ACCOUNT_LINK_FAILED" | "ACCOUNT_NOT_LINKED" | "AUTHORIZATION_URL_FAILED" | "CANNOT_UNLINK_LAST_ACCOUNT" | "CANNOT_UNLINK_LAST_LOGIN" | "CANNOT_UNLINK_REQUIRED_PROVIDER" | "CODE_VERIFIER_INVALID" | "CSRF_INVALID" | "EMAIL_ALREADY_EXISTS" | "EMAIL_BROWSER_MISMATCH" | "EMAIL_MISMATCH" | "EMAIL_RATE_LIMITED" | "EMAIL_SEND_FAILED" | "EMAIL_VERIFICATION_INVALID" | "FORBIDDEN" | "IMPERSONATION_DISABLED" | "IMPERSONATION_NOT_ALLOWED" | "IMPERSONATION_TARGET_PROTECTED" | "INTERNAL_ERROR" | "INVALID_REDIRECT_URL" | "INVALID_REQUEST" | "LINKING_NOT_ALLOWED" | "LINK_ONLY_PROVIDER" | "METHOD_NOT_ALLOWED" | "NOT_FOUND" | "OAUTH_CANCELLED" | "PKCE_CHALLENGE_MISSING" | "PKCE_MISSING" | "PROVIDER_NOT_FOUND" | "SESSION_INVALID" | "SESSION_VALIDATION_FAILED" | "TOKEN_EXPIRED" | "TOKEN_INVALID" | "UNAUTHORIZED" | "UNKNOWN_PROFILE" | "UNTRUSTED_HOST" | "USER_CREATE_FAILED" | "USER_NOT_FOUND";
        redirectUrl?: string | undefined;
    };
}
export declare function createErrorRedirectUrl(baseUrl: string, error: GauError): string;
export interface ErrorContext {
    error: GauError;
    request: Request;
}
export interface ErrorHandlerConfig {
    basePath: string;
    onError?: (context: ErrorContext) => Response | Promise<Response | undefined> | undefined;
    errorRedirect?: string;
}
export declare function isUserFacingRequest(request: Request, basePath: string): boolean;
export declare function handleError(context: ErrorContext, config: ErrorHandlerConfig): Promise<Response>;
//# sourceMappingURL=errors.d.ts.map