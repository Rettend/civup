import type { EmailMessage, EmailSender } from '../index';
type CloudflareConfig = {
    accountId: string;
    apiToken: string;
} | {
    binding: {
        send: (message: EmailMessage) => Promise<unknown>;
    };
};
export declare function Cloudflare(config: CloudflareConfig): EmailSender;
export {};
//# sourceMappingURL=index.d.ts.map