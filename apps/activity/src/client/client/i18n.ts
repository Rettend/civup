import type { Locale, messages as Messages } from '@civup/i18n'
import { createSignal } from 'solid-js'
import { loadChunk } from '../lib/load-chunk'

type Catalog = typeof Messages
const files: Record<Locale, () => Promise<unknown>> = {
  en: () => import('@civup/i18n/messages/en'),
  de: () => import('@civup/i18n/messages/de'),
  fr: () => import('@civup/i18n/messages/fr'),
  ja: () => import('@civup/i18n/messages/ja'),
  ko: () => import('@civup/i18n/messages/ko'),
  zh: () => import('@civup/i18n/messages/zh'),
  ru: () => import('@civup/i18n/messages/ru'),
}

let catalog: Catalog
let requested = 0
let shown = 0
// Text redraws when this changes, so choosing the language already on screen redraws nothing.
const [onScreen, setOnScreen] = createSignal<unknown>()

/** Shows a language once its file is in, or English when it can't be loaded. Call it before drawing text. */
export async function loadLanguage(language: Locale): Promise<void> {
  const request = ++requested
  const load = files[language]
  // Only a website tab left open across an update can get newer files by reloading.
  const attempt = import.meta.env.VITE_CLIENT_SURFACE === 'desktop' ? load() : loadChunk(load)
  const file = await attempt.catch((error: unknown) => {
    console.error('Language failed to load', error)
    return loadChunk(files.en)
  })
  if (request < shown) return
  shown = request
  catalog = file as Catalog
  setOnScreen(file)
}

export type MessageKey = Exclude<keyof Catalog, 'm'>
type MessageInputs<K extends MessageKey> = Parameters<Catalog[K]>[0]
type MessageRenderer<K extends MessageKey> = (inputs: MessageInputs<K>) => string
/** Messages without placeholders take no values; messages with placeholders require them. */
type MessageValues<K extends MessageKey> =
  Record<string, never> extends MessageInputs<K> ? [] : [values: MessageInputs<K>]

// A one-language file exports a name with capitals in lower case, followed by how many it had.
function exportName(key: string) {
  const capitals = key.match(/[A-Z]/g)
  return capitals ? `${key.toLowerCase()}${capitals.length}` : key
}

export function t<K extends MessageKey>(key: K, ...values: MessageValues<K>): string {
  onScreen()
  return (catalog[exportName(key) as K] as MessageRenderer<K>)((values[0] ?? {}) as MessageInputs<K>)
}
