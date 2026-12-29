import type { JSX } from '@solidjs/web';
import type { Accessor } from 'solid-js';
import type { GauSession, ProviderIds } from '../../core';
export declare function Protected<const TAuth = unknown>(page: (session: Accessor<GauSession<ProviderIds<TAuth>>>) => JSX.Element, fallbackOrRedirect?: (() => JSX.Element) | string): () => JSX.Element;
//# sourceMappingURL=Protected.d.ts.map