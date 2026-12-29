import type { GauSession } from '../../core';
export declare class AuthClientError extends Error {
    readonly code: 'NETWORK_ERROR' | 'HTTP_ERROR' | 'INVALID_RESPONSE' | 'INVALID_SESSION' | 'INVALID_PROOF';
    readonly status?: number | undefined;
    readonly endpoint: string;
    constructor(code: 'NETWORK_ERROR' | 'HTTP_ERROR' | 'INVALID_RESPONSE' | 'INVALID_SESSION' | 'INVALID_PROOF', url: string, status?: number | undefined);
}
export declare function requestAuthJson(url: string, init: RequestInit): Promise<unknown>;
export declare function requestSession<TProviders extends string>(url: string, init: RequestInit): Promise<{
    session: GauSession<TProviders>;
    rejected: boolean;
}>;
//# sourceMappingURL=session.d.ts.map