import type { Snippet } from 'svelte';
import type { GauSession, ProviderIds } from '../../../core';
import type { AuthClient } from '../../vanilla';
type Props<TAuth = unknown> = {
    baseUrl?: string;
    scheme?: string;
    redirectTo?: string;
    session?: GauSession<ProviderIds<TAuth>>;
    client?: AuthClient<TAuth>;
    replaceUrl?: (url: string) => void | Promise<void>;
    children: Snippet;
};
declare const Index: import("svelte").Component<Props<unknown>, {}, "">;
type Index = ReturnType<typeof Index>;
export default Index;
//# sourceMappingURL=index.svelte.d.ts.map