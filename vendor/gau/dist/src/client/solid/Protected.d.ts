import type { Accessor, JSXElement, VoidComponent } from 'solid-js';
import type { GauSession, ProviderIds } from '../../core';
export declare function Protected<const TAuth = unknown>(page: (session: Accessor<GauSession<ProviderIds<TAuth>>>) => JSXElement, fallbackOrRedirect?: (() => JSXElement) | string): VoidComponent;
//# sourceMappingURL=Protected.d.ts.map