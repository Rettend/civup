import type { EmailSender } from '../index';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
/** Node/Bun only. Install the optional nodemailer peer dependency. */
export declare function SMTP(config: SMTPTransport.Options | string): EmailSender;
//# sourceMappingURL=index.d.ts.map