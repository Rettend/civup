import { render, screen, waitFor } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { t } from '../src/client/client/i18n'
import { chooseLanguage, setPlatformLanguage } from '../src/client/client/preferences'
import { keepCurrentPage } from '../src/client/lib/load-chunk'

vi.mock('@civup/i18n/messages/ja', () => {
  throw new Error('This language file is missing')
})
vi.mock('@civup/i18n/messages/ru', () => {
  throw new Error('This language file is missing')
})

// Only single languages are imported here: the combined file would import the ones that are missing.
const english = (await import('@civup/i18n/messages/en')).loading({})
const german = (await import('@civup/i18n/messages/de')).loading({})
const french = (await import('@civup/i18n/messages/fr')).loading({})
const korean = (await import('@civup/i18n/messages/ko')).loading({})
const shows = (text: string) => {
  flush()
  expect(screen.getByRole('status').textContent).toBe(text)
}
const draw = () => render(() => <p role="status">{t('loading')}</p>)

test('text on screen follows a language change, and the last choice wins', async () => {
  draw()
  shows(english)
  await chooseLanguage('de')
  shows(german)
  await Promise.all([chooseLanguage('fr'), chooseLanguage('ko')])
  shows(korean)
  await chooseLanguage('automatic')
  shows(english)
  setPlatformLanguage('fr-FR')
  await waitFor(() => shows(french))
})

test('the installed app shows English when a language file cannot be loaded', async () => {
  vi.stubEnv('VITE_CLIENT_SURFACE', 'desktop')
  draw()
  await chooseLanguage('de')
  await chooseLanguage('ru')
  shows(english)
  expect(sessionStorage.length).toBe(0)
  vi.unstubAllEnvs()
})

test('a website tab reloads for a missing language file, and Discord, which cannot reload, shows English', async () => {
  draw()
  await chooseLanguage('de')
  vi.useFakeTimers()
  void chooseLanguage('ja')
  await vi.waitFor(() => expect(sessionStorage.getItem('civup.chunk-reloads')).toBeTruthy())
  vi.useRealTimers()
  shows(german)
  keepCurrentPage()
  await chooseLanguage('ru')
  shows(english)
})
