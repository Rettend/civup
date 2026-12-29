import type { CreateAuthOptions } from '../core';
import type { AuthInstance } from '../core/serverSession';
import type { AuthProvider } from '../core/providers';
/** Use handle in Run.GET/POST/OPTIONS and pass session promises through next(data). */
export declare function MarkoRunAuth<const TProviders extends AuthProvider[]>(auth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>): {
    handle: (request: Request) => Promise<Response>;
    getSession: (request: Request) => Promise<import("..").GauSession<TProviders[number] extends infer T ? T extends TProviders[number] ? T extends {
        id: infer T_1 extends string;
    } ? T_1 : never : never : never>>;
    getServerSession: (request: Request) => Promise<import("..").GauServerSession<TProviders[number] extends infer T ? T extends TProviders[number] ? T extends {
        id: infer T_1 extends string;
    } ? T_1 : never : never : never>>;
    refresh<TResponse extends Pick<Response, 'body' | 'headers' | 'status' | 'statusText'>>(request: Request, next: () => TResponse | Promise<TResponse>, refreshOptions?: import("..").RefreshSessionOptions): Promise<TResponse>;
};
//# sourceMappingURL=index.d.ts.map