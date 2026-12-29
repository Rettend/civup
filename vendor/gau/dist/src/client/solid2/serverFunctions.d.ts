import type { PrepareRequestHook, ServerFunctionsClientConfig } from '@solidjs/web/server-functions/client';
export interface ServerFunctionsOptions {
    /** @default '/_server' */
    endpoint?: string;
    /** Runs after Gau adds its bearer token. */
    prepareRequest?: PrepareRequestHook;
    fetch?: ServerFunctionsClientConfig['fetch'];
}
/** Adds Gau bearer authentication to Solid 2 server-function requests. */
export declare function configureServerFunctions(options?: ServerFunctionsOptions): void;
//# sourceMappingURL=serverFunctions.d.ts.map