export interface ErrorPageOptions {
    /** Error title (default: "Authentication Error") */
    title?: string;
    /** Error message to display */
    message: string;
    /** Error code to display */
    code?: string;
    /** URL to redirect to (shown as "Go back" link, also used for auto-redirect) */
    redirectUrl?: string;
    /** Auto-redirect after showing error (default: true if redirectUrl provided) */
    autoRedirect?: boolean;
    /** Delay before auto-redirect in ms (default: 3000) */
    redirectDelay?: number;
    /** Attempt to close the window after redirect (for OAuth popups) */
    autoClose?: boolean;
}
export declare function renderErrorPage(options: ErrorPageOptions): string;
export interface SuccessPageOptions {
    /** Success title (default: "Authentication Successful") */
    title?: string;
    /** Success message to display */
    message?: string;
    /** URL to redirect to */
    redirectUrl: string;
    /** Attempt to close the window after redirect (for OAuth popups) */
    autoClose?: boolean;
}
export declare function renderSuccessPage(options: SuccessPageOptions): string;
export interface CancelledPageOptions {
    /** Title (default: "Authentication Cancelled") */
    title?: string;
    /** Message to display */
    message?: string;
    /** URL to redirect to */
    redirectUrl?: string;
    /** Attempt to close the window after redirect (for OAuth popups) */
    autoClose?: boolean;
}
export declare function renderCancelledPage(options?: CancelledPageOptions): string;
export declare function htmlResponse(html: string, status?: number): Response;
export declare function escapeHtml(str: string): string;
export declare function renderEmailConfirmation(options: {
    email: string;
    linking: boolean;
    action: string;
    challengeId: string;
    token: string;
}): string;
//# sourceMappingURL=templates.d.ts.map