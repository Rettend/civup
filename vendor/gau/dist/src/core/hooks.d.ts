import type { OAuth2Tokens } from 'arctic';
import type { Cookies } from './cookies';
import type { Auth } from './createAuth';
export interface OAuthExchangeContext {
    request: Request;
    providerId: string;
    state: string;
    /** Empty for OpenID 2.0; use request.url to inspect the assertion. */
    code: string;
    codeVerifier: string;
    callbackUri?: string | null;
    redirectTo: string;
    cookies: Cookies;
    providerUser: any;
    tokens: OAuth2Tokens;
    isLinking: boolean;
    sessionUserId?: string;
}
export type OAuthExchangeResult = {
    handled: true;
    response: Response;
} | {
    handled: false;
};
export declare function runOnOAuthExchange(auth: Auth | undefined, ctx: OAuthExchangeContext): Promise<OAuthExchangeResult>;
export interface MapExternalProfileContext {
    request: Request;
    providerId: string;
    providerUser: any;
    tokens: OAuth2Tokens;
    isLinking: boolean;
}
export declare function maybeMapExternalProfile(auth: Auth | undefined, ctx: MapExternalProfileContext): Promise<any>;
export interface BeforeLinkAccountContext {
    request: Request;
    providerId: string;
    userId: string;
    providerUser: any;
    tokens: OAuth2Tokens;
}
export declare function runOnBeforeLinkAccount(auth: Auth | undefined, ctx: BeforeLinkAccountContext): Promise<{
    allow: true;
} | {
    allow: false;
    response?: Response;
}>;
export interface AfterLinkAccountContext extends BeforeLinkAccountContext {
    action: 'link' | 'update';
}
export declare function runOnAfterLinkAccount(auth: Auth | undefined, ctx: AfterLinkAccountContext): Promise<void>;
//# sourceMappingURL=hooks.d.ts.map