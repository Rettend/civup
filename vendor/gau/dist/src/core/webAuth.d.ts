import type { CreateAuthOptions, RefreshSessionOptions } from './createAuth';
import type { AuthProvider } from './providers';
import type { AuthInstance } from './serverSession';
/** Request-scoped sessions and Fetch handlers for server-rendered applications. */
export declare function createWebAuth<const TProviders extends AuthProvider[]>(optionsOrAuth: CreateAuthOptions<TProviders> | AuthInstance<TProviders>, options?: {
    development?: boolean;
}): {
    handle: (request: Request) => Promise<Response>;
    getSession: (request: Request) => Promise<import("./index").GauSession<TProviders[number] extends infer T ? T extends TProviders[number] ? T extends {
        id: infer T_1 extends string;
    } ? T_1 : never : never : never>>;
    getServerSession: (request: Request) => Promise<import("./index").GauServerSession<TProviders[number] extends infer T ? T extends TProviders[number] ? T extends {
        id: infer T_1 extends string;
    } ? T_1 : never : never : never>>;
    refresh<TResponse extends Pick<Response, 'body' | 'headers' | 'status' | 'statusText'>>(request: Request, next: () => TResponse | Promise<TResponse>, refreshOptions?: RefreshSessionOptions): Promise<TResponse>;
};
//# sourceMappingURL=webAuth.d.ts.map