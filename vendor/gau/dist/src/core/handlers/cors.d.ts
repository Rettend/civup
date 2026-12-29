import type { Auth } from '../createAuth';
export declare function isOriginAllowed(origin: string, auth: Auth): boolean;
export declare function applyCors(request: Request, response: Response, auth: Auth): Response;
export declare function handlePreflight(request: Request, auth: Auth): Response;
//# sourceMappingURL=cors.d.ts.map