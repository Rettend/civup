import { expect, test } from 'vite-plus/test'
import { messages } from '@civup/i18n'
import { t } from '../src/client/client/i18n'
import { chooseLanguage, languages } from '../src/client/client/preferences'

type Message = (inputs: object, options: { locale: string }) => string

test('every message reads the same from a single language file as from the combined one', async () => {
  const keys = Object.keys(messages).filter(key => key !== 'm')
  const read = t as (key: string, values: object) => string
  for (const locale of languages) {
    await chooseLanguage(locale)
    const differs = keys.filter(key => {
      const expected = (messages as unknown as Record<string, Message>)[key]!({}, { locale })
      try {
        return read(key, {}) !== expected
      } catch {
        return true
      }
    })
    expect(differs, locale).toEqual([])
  }
})
