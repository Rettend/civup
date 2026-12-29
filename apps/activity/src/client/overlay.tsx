import { render } from '@solidjs/web'
import { loadLanguage } from './client/i18n'
import { initializeAppearance, locale } from './client/preferences'
import { AppRouteFallback } from './components/AppRouteFallback'
import '@fontsource-variable/inter/index.css'
import '@fontsource/cinzel/latin-600.css'
import 'virtual:uno.css'
import './client/client.css'

// The pace window over Civ. It is its own page so that it loads one card, not the whole client.
async function start() {
  initializeAppearance()
  // Ctrl+wheel and trackpad pinches must not zoom this window.
  document.addEventListener('wheel', event => (event.ctrlKey || event.metaKey) && event.preventDefault(), {
    passive: false,
  })
  const root = document.getElementById('root')!
  const disposeLoading = render(() => <AppRouteFallback />, root)
  // The page is imported here so that its styles load after the shared ones above.
  const [, { default: PaceOverlayPage }] = await Promise.all([
    loadLanguage(locale()),
    import('./client/pace/PaceOverlayPage'),
  ])
  disposeLoading()
  render(() => <PaceOverlayPage />, root)
}

void start().catch(error => console.error('Pace overlay failed to start', error))
