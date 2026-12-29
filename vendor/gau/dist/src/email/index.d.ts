export interface EmailMessage {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
}
/** Resolve when the service accepts the message; reject on failure. */
export type EmailSender = (message: EmailMessage) => Promise<void>;
export interface EmailTemplateContext {
    email: string;
    code?: string;
    url?: string;
    expiresAt: Date;
    purpose: 'signin' | 'link';
}
export interface EmailConfig {
    from: string;
    send: EmailSender;
    mode?: 'code' | 'link' | 'both';
    /** Seconds. Defaults to 600. */
    expiresIn?: number;
    /** Defaults to 5. */
    maxAttempts?: number;
    linkOnly?: boolean;
    render?: (context: EmailTemplateContext) => Pick<EmailMessage, 'subject' | 'text' | 'html'> | Promise<Pick<EmailMessage, 'subject' | 'text' | 'html'>>;
    rateLimit?: {
        /** Seconds between sends to one address. Defaults to 60. */
        resendAfter?: number;
        /** Sends per address per hour. Defaults to 5. */
        perAddress?: number;
        /** Sends per IP per hour. Defaults to 20. */
        perIp?: number;
        /** Total sends per hour. Defaults to 100. */
        total?: number;
        /** Read the client address from your trusted runtime, not arbitrary forwarded headers. */
        getClientAddress?: (request: Request) => string | null | Promise<string | null>;
    };
}
export interface EmailProvider {
    id: 'email';
    type: 'email';
    linkOnly?: boolean;
    config: EmailConfig & {
        mode: 'code' | 'link' | 'both';
        expiresIn: number;
        maxAttempts: number;
    };
}
export declare function Email(config: EmailConfig): EmailProvider;
export declare function renderEmail({ code, url, expiresAt, purpose, }: EmailTemplateContext): Pick<EmailMessage, 'subject' | 'text' | 'html'>;
//# sourceMappingURL=index.d.ts.map