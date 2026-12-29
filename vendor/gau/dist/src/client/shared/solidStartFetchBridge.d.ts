interface ServerFunctionEndpoint {
    protocol: string;
    host: string;
    path: string;
    url: URL;
}
interface SolidStartFetchBridgeState {
    source: ServerFunctionEndpoint;
    destination: ServerFunctionEndpoint | null;
    originalFetch: typeof globalThis.fetch;
    wrappedFetch: typeof globalThis.fetch;
}
interface SolidStartFetchBridgeOptions {
    /**
     * SolidStart server-function base URL. Defaults to Vite's
     * `SERVER_BASE_URL` and is independent from Gau's auth base URL.
     */
    serverBaseUrl?: string;
    /** Overrides Vite's BASE_URL for tests and custom SolidStart runtimes. */
    applicationBaseUrl?: string;
}
declare global {
    interface Window {
        __GAU_SOLIDSTART_FETCH_BRIDGE__?: SolidStartFetchBridgeState;
    }
}
/**
 * Adds Tauri bearer authentication to Solid 1 server functions.
 */
export declare function installSolidStartFetchBridge(options?: SolidStartFetchBridgeOptions): void;
export {};
//# sourceMappingURL=solidStartFetchBridge.d.ts.map