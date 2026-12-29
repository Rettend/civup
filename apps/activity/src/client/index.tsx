import { render } from '@solidjs/web'
import { preloadActivityShell } from './activity/route-preloads'
import { initializeAccountForEntry, disposeAccountStartup } from './client/account-startup'
import { loadLanguage } from './client/i18n'
import { initializeAppearance, locale } from './client/preferences'
import { relayDevLog, shouldRelayDevLog } from './lib/dev-log'
import { loadChunk, restoreReferrer } from './lib/load-chunk'
import { installStartupDiagnostics } from './lib/startup-diagnostics'
import { isEmbedded } from './platform/desktop-platform'
import '@fontsource-variable/inter/index.css'
import '@fontsource/cinzel/latin-600.css'
import 'virtual:uno.css'
import './client/client.css'

declare global {
  interface Window {
    __civupDevErrorRelaySetup?: boolean
  }
}

let disposeRoot = import.meta.hot?.data.disposeRoot as ReturnType<typeof render> | undefined

function setupGlobalDevErrorRelay() {
  if (!shouldRelayDevLog() || typeof window === 'undefined') return
  if (window.__civupDevErrorRelaySetup) return
  window.__civupDevErrorRelaySetup = true

  window.addEventListener('error', event => {
    relayDevLog('error', 'Global window error', {
      message: event.message,
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
      error: event.error,
    })
  })

  window.addEventListener('unhandledrejection', event => {
    relayDevLog('error', 'Unhandled promise rejection', event.reason)
  })
}

async function bootstrap() {
  restoreReferrer()
  initializeAppearance()
  void initializeAccountForEntry(window.location.pathname, isEmbedded()).catch(error =>
    console.error('Account setup failed', error),
  )
  installStartupDiagnostics()
  setupGlobalDevErrorRelay()

  const language = loadLanguage(locale())
  const app = loadChunk(() => import('./App'))
  if (isEmbedded()) {
    // Needed right after the app, so fetched alongside it. Their real loads report failures.
    void preloadActivityShell().catch(() => {})
    void import('./discord').catch(() => {})
  }
  const [{ default: App }] = await Promise.all([app, language])

  const root = document.getElementById('root')

  if (!root) {
    throw new Error('Root element #root not found')
  }

  disposeRoot?.()
  root.textContent = ''
  disposeRoot = render(() => <App />, root)

  if (import.meta.hot) {
    import.meta.hot.data.disposeRoot = disposeRoot
  }
}

void bootstrap().catch(error => {
  relayDevLog('error', 'Activity bootstrap failed', error)
  console.error(error)
})

if (import.meta.hot) {
  import.meta.hot.accept()
  import.meta.hot.dispose(data => {
    disposeAccountStartup()
    data.disposeRoot = disposeRoot
  })
}
