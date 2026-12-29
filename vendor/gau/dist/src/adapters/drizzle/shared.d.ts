import type { Account, NewUser, User } from '../../core';
export interface UserRow {
    id: string;
    name: string | null;
    email: string | null;
    image: string | null;
    emailVerified: boolean | null;
    createdAt: Date | null;
    updatedAt: Date | null;
}
export interface AccountRow {
    userId: string;
    provider: string;
    providerAccountId: string;
    type: string | null;
    refreshToken: string | null;
    accessToken: string | null;
    expiresAt: number | null;
    tokenType: string | null;
    scope: string | null;
    idToken: string | null;
}
export declare function accountFromRow(row: AccountRow): Account;
export declare function userInsert(data: NewUser, hasRole: boolean): {
    id: string;
    name: string | null;
    email: string | null;
    image: string | null;
    emailVerified: boolean | null;
    role?: string | null | undefined;
    createdAt: Date;
    updatedAt: Date;
};
export declare function userUpdate(data: Partial<User> & {
    id: string;
}, hasRole: boolean): {
    name?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    image?: string | null;
    isAdmin?: boolean;
    role?: string | null | undefined;
    updatedAt: Date;
};
//# sourceMappingURL=shared.d.ts.map