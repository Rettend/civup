export declare function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean;
export declare function deriveKeysFromSecret(secret: string): Promise<{
    privateKey: CryptoKey;
    publicKey: CryptoKey;
}>;
/**
 * Convert JWS raw signature (r || s) to DER-encoded format for WebCrypto.
 */
export declare function rawToDer(raw: Uint8Array): Uint8Array;
//# sourceMappingURL=utils.d.ts.map