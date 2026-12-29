import type { Locale } from '@civup/i18n'
import { createSignal } from 'solid-js'
import { DEFAULT_GAME_SETTINGS_PRESET_ID, getGameSettingsPreset } from '@civup/game/settings'
import { loadLanguage } from './i18n'

export const languages = ['en', 'de', 'fr', 'ja', 'ko', 'zh', 'ru'] as const
export type LanguagePreference = Locale | 'automatic'
export type MotionPreference = 'system' | 'full' | 'reduced'

export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(`civup.${key}`)
  } catch {
    return null
  }
}

export function writePreference(key: string, value: string) {
  try {
    localStorage.setItem(`civup.${key}`, value)
  } catch {
    /* Session preferences still work without storage. */
  }
}

export function matchLanguage(values: readonly string[]): Locale {
  for (const value of values) {
    const language = value.toLowerCase().split(/[-_]/)[0]
    if (languages.includes(language as Locale)) return language as Locale
  }
  return 'en'
}

function savedLanguage(): LanguagePreference {
  const value = readPreference('language')
  return languages.includes(value as Locale) ? (value as Locale) : 'automatic'
}

function savedMotion(): MotionPreference {
  const value = readPreference('motion')
  return value === 'full' || value === 'reduced' ? value : 'system'
}

function savedLobbyPreset(): string {
  const value = readPreference('lobby-preset')
  return getGameSettingsPreset(value)?.id ?? DEFAULT_GAME_SETTINGS_PRESET_ID
}

const [lobbyPreset, setLobbyPreset] = createSignal(savedLobbyPreset())
export { lobbyPreset }

/** The preset a player chose last becomes the default for lobbies they create. */
export function chooseLobbyPreset(id: string) {
  if (!getGameSettingsPreset(id)) return
  writePreference('lobby-preset', id)
  setLobbyPreset(id)
}

const [languagePreference, setLanguagePreference] = createSignal<LanguagePreference>(savedLanguage())
const [detectedLanguage, setDetectedLanguage] = createSignal<Locale>(
  matchLanguage(typeof navigator === 'undefined' ? [] : navigator.languages),
)
const [motionPreference, setMotionPreference] = createSignal<MotionPreference>(savedMotion())
export { languagePreference, motionPreference }
export const locale = (): Locale =>
  languagePreference() === 'automatic' ? detectedLanguage() : (languagePreference() as Locale)

export function chooseLanguage(value: LanguagePreference) {
  writePreference('language', value)
  setLanguagePreference(value)
  return showLanguage(value === 'automatic' ? detectedLanguage() : value)
}

export function setPlatformLanguage(value: string | null) {
  if (value) {
    const next = matchLanguage([value])
    setDetectedLanguage(next)
    if (languagePreference() === 'automatic') void showLanguage(next)
  }
}
function showLanguage(value: Locale) {
  syncNativeLanguage(value)
  return loadLanguage(value).catch(error => console.error('Language update failed', error))
}
function syncNativeLanguage(value: Locale) {
  void import('../platform/desktop-platform')
    .then(({ isDesktop, desktopPlatform }) => {
      if (isDesktop()) return desktopPlatform.setLocale(value)
    })
    .catch(error => console.error('Native language update failed', error))
}

export function chooseMotion(value: MotionPreference) {
  writePreference('motion', value)
  setMotionPreference(value)
  applyMotion(value)
}

export function effectiveMotion(value: MotionPreference, systemReduced: boolean): 'full' | 'reduced' {
  return value === 'system' ? (systemReduced ? 'reduced' : 'full') : value
}
/** Check at creation time too: finishing current animations cannot gate later ones. */
export function motionEnabled(): boolean {
  return (
    effectiveMotion(
      motionPreference(),
      typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false),
    ) === 'full'
  )
}
export function animateWithMotion(
  element: HTMLElement,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  return motionEnabled() ? element.animate(frames, options) : null
}

function applyMotion(value: MotionPreference) {
  const next = effectiveMotion(value, window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false)
  if (document.documentElement.dataset.motion !== next) {
    // CSS and imperative Web Animations share the same override. Finishing
    // reaches the intended end state instead of leaving half-entered cards.
    for (const animation of document.getAnimations?.() ?? []) {
      try {
        animation.finish()
      } catch {
        animation.cancel()
      }
    }
  }
  document.documentElement.dataset.motion = next
}

export function initializeAppearance() {
  syncNativeLanguage(locale())
  applyMotion(savedMotion())
  const media = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  const changed = () => applyMotion(motionPreference())
  media?.addEventListener('change', changed)
  return () => media?.removeEventListener('change', changed)
}
