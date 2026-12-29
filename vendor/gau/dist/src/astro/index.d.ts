import type { APIRoute, MiddlewareHandler } from 'astro';
import type { CreateAuthOptions, GauSession, GauServerSession, ProviderIds, RefreshSessionOptions } from '../core';
import type { AuthInstance } from '../core/serverSession';
import type { AuthProvider } from '../core/providers';
export interface GauAstroLocals<TAuth = unknown> {
    getSession: () => Promise<GauSession<ProviderIds<TAuth>>>;
    getServerSession: () => Promise<GauServerSession<ProviderIds<TAuth>>>;
}
export declare function AstroAuth<const TProviders extends AuthProvider[]>(auth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>, options?: {
    refresh?: false | RefreshSessionOptions;
}): {
    handle: (request: Request) => Promise<Response>;
    getSession: (request: Request) => Promise<GauSession<TProviders[number] extends infer T ? T extends TProviders[number] ? T extends {
        id: infer T_1 extends string;
    } ? T_1 : never : never : never>>;
    getServerSession: (request: Request) => Promise<GauServerSession<TProviders[number] extends infer T ? T extends TProviders[number] ? T extends {
        id: infer T_1 extends string;
    } ? T_1 : never : never : never>>;
    refresh<TResponse extends Pick<Response, 'body' | 'headers' | 'status' | 'statusText'>>(request: Request, next: () => TResponse | Promise<TResponse>, refreshOptions?: RefreshSessionOptions): Promise<TResponse>;
    GET: APIRoute;
    POST: APIRoute;
    OPTIONS: APIRoute;
    onRequest: MiddlewareHandler;
};
//# sourceMappingURL=index.d.ts.map