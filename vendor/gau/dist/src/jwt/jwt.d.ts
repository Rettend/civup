export type SupportedAlgorithm = 'ES256' | 'HS256';
interface CommonSignOptions {
    /** Time-to-live in seconds (exp claim). If omitted the token will not expire. */
    ttl?: number;
}
export type SignOptions = ({
    algorithm?: 'ES256';
    privateKey?: CryptoKey;
    secret?: string;
} & CommonSignOptions & {
    iss?: string;
    aud?: string | string[];
    sub?: string;
}) | ({
    algorithm: 'HS256';
    secret?: string | Uint8Array;
    privateKey?: never;
} & CommonSignOptions & {
    iss?: string;
    aud?: string | string[];
    sub?: string;
});
/**
 * Create a signed JWT.
 * Defaults to ES256 when a privateKey is supplied. Falls back to HS256 when a secret is supplied.
 */
export declare function sign<T extends Record<string, unknown>>(payload: T, options?: SignOptions): Promise<string>;
export type VerifyOptions = {
    algorithm?: 'ES256';
    publicKey?: CryptoKey;
    secret?: string;
    iss?: string;
    aud?: string | string[];
} | {
    algorithm: 'HS256';
    secret?: string | Uint8Array;
    publicKey?: never;
    iss?: string;
    aud?: string | string[];
};
/**
 * Verify a JWT and return its payload when the signature is valid.
 * The algorithm is inferred from options – ES256 by default.
 * Throws when verification fails or the token is expired.
 */
export declare function verify<T = Record<string, unknown>>(token: string, options: VerifyOptions): Promise<T>;
export {};
//# sourceMappingURL=jwt.d.ts.map