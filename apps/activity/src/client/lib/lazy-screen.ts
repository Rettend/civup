import type { Component } from 'solid-js'
import { lazy } from 'solid-js'
import { loadChunk } from './load-chunk'

/** A screen that can't load reloads the page. The router's early preload of a link doesn't. */
export function lazyScreen<T extends Component<any>>(load: () => Promise<{ default: T }>) {
  return Object.assign(
    lazy(() => loadChunk(load)),
    { preload: load },
  )
}
