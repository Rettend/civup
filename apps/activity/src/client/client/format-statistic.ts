import { locale } from './preferences'

const numberFormatters = new Map<string, Intl.NumberFormat>()
const percentFormatters = new Map<string, Intl.NumberFormat>()
function formatter(percent = false) {
  const language = locale()
  const cache = percent ? percentFormatters : numberFormatters
  let value = cache.get(language)
  if (!value) {
    value = new Intl.NumberFormat(language, {
      maximumFractionDigits: 1,
      signDisplay: 'negative',
      style: percent ? 'percent' : 'decimal',
    })
    cache.set(language, value)
  }
  return value
}
export function formatStatistic(value: number | null | undefined) {
  return value == null || !Number.isFinite(value) ? '—' : formatter().format(value)
}
export function formatPercent(value: number | null) {
  return value == null || !Number.isFinite(value) ? '—' : formatter(true).format(value / 100)
}
