import { screen } from '@solidjs/testing-library'
import { expect, test, vi } from 'vite-plus/test'
import { loading } from '@civup/i18n/messages/de'
import { t } from '../src/client/client/i18n'

const drawn = vi.hoisted(() => [] as string[])
vi.mock('../src/client/App', () => ({
  default: () => {
    drawn.push(t('loading'))
    return <h1>{t('loading')}</h1>
  },
}))
vi.mock('../src/client/client/account-startup', () => ({
  initializeAccountForEntry: async () => {},
  disposeAccountStartup: () => {},
}))
vi.mock('../src/client/lib/startup-diagnostics', () => ({ installStartupDiagnostics: () => {} }))

test('the first screen is already in the saved language', async () => {
  localStorage.setItem('civup.language', 'de')
  document.body.innerHTML = '<div id="root"></div>'
  await import('../src/client/index')
  await screen.findByRole('heading', {}, { timeout: 10_000 })
  expect(drawn).toEqual([loading({})])
})
