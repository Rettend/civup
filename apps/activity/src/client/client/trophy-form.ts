import type { PublicTrophy } from '../components/stats/profile-data'

/** Civ VI's release; the service refuses older events. */
export const FIRST_TROPHY_DATE = '2016-10-21'
export const TROPHY_EVENT_MAX = 80
export const TROPHY_PLACEMENT_MAX = 64
export const TROPHY_URL_MAX = 500
export const TROPHY_REASON_MAX = 1000

export interface TrophyDraft {
  event: string
  placement: string
  date: string
  url: string
}

/** Today as YYYY-MM-DD in the viewer's time zone, the value a date input uses. */
export function localDate(now = new Date()) {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** The request body for a valid draft, or null while a field is missing or out of range. */
export function trophyRequest(draft: TrophyDraft, today = localDate()) {
  const event = draft.event.trim()
  if (!event || event.length > TROPHY_EVENT_MAX) return null
  const placement = /^\d+$/.test(draft.placement.trim()) ? Number(draft.placement) : Number.NaN
  if (!Number.isInteger(placement) || placement < 1 || placement > TROPHY_PLACEMENT_MAX) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(draft.date)
  if (!match || draft.date < FIRST_TROPHY_DATE || draft.date > today) return null
  // Noon UTC shows the chosen day in every nearby time zone.
  const awardedAt = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12)
  if (new Date(awardedAt).toISOString().slice(0, 10) !== draft.date) return null
  const url = draft.url.trim()
  if (url && (url.length > TROPHY_URL_MAX || !/^https:\/\/\S+$/.test(url))) return null
  return { event, placement, awardedAt, ...(url ? { url } : {}) }
}

export function newestFirst(trophies: readonly PublicTrophy[]) {
  return [...trophies].sort((a, b) => b.awardedAt - a.awardedAt)
}
