import type { Auth } from '../createAuth';
interface Challenge {
    email: string;
    purpose: 'signin' | 'link';
    userId?: string;
    codeHash?: string;
    linkHash?: string;
    clientChallenge: string;
    browserHash: string;
    attempts: number;
    used: boolean;
    tokenSession: boolean;
    redirectTo: string;
}
export declare function handleEmail(request: Request, auth: Auth, purpose?: Challenge['purpose'], magicLink?: boolean): Promise<Response>;
export {};
//# sourceMappingURL=email.d.ts.map