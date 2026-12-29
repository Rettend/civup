import type { EmailProvider } from '../email';
import type { OAuthProvider } from '../oauth';
export type AuthProvider = OAuthProvider | EmailProvider;
export declare function isEmailProvider(provider: AuthProvider): provider is EmailProvider;
//# sourceMappingURL=providers.d.ts.map