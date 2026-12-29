import { render } from '@solidjs/web'
import { loadLanguage } from '../client/i18n'
import { initializeAppearance, locale } from '../client/preferences'
import { UiScaleController } from '../components/ui/UiScaleController'
import { setUiScale } from '../stores/ui-store'
import { GalleryRouter } from './Gallery'
import '@fontsource-variable/inter/index.css'
import '@fontsource/cinzel/latin-600.css'
import 'virtual:uno.css'
import '../client/client.css'

initializeAppearance()
await loadLanguage(locale())
const scale = Number(new URLSearchParams(window.location.search).get('scale'))
if (scale >= 50 && scale <= 200) setUiScale(scale)

render(
  () => (
    <>
      <UiScaleController />
      <GalleryRouter />
    </>
  ),
  document.getElementById('root')!,
)
