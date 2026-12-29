import type { Auth } from '../createAuth';
export declare function verifyRequestOrigin(request: Request, trustHosts: 'all' | string[], development: boolean): boolean;
export declare function prepareOAuthRedirect(request: Request, auth: Auth, providerId: string, linkingToken: string | null): Promise<Response>;
//# sourceMappingURL=utils.d.ts.map