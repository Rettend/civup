import type { TimelineItem } from '../components/viz'
import type { AnalysisSubject, AnalysisView } from './analysis-view'
import { CIV_ICON_FILES } from '../components/icons/civ-icon-manifest'
import { civHash, governmentType, governorType, wonderType } from '../components/stats/game-types'
import { t } from './i18n'

/** The game's own slot for cities that belong to nobody. */
const FREE_CITIES = 62

const beliefs = new Map(
  Object.keys(CIV_ICON_FILES)
    .filter(icon => icon.startsWith('ICON_BELIEF_'))
    .map(icon => [civHash(icon.slice(5)), icon]),
)

export function readableName(name: string) {
  return name
    .toLowerCase()
    .split('_')
    .map((word, i) =>
      i && ['of', 'the', 'and', 'at'].includes(word) ? word : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ')
}

interface CityChange {
  turn: number
  name: string | null
  lost: boolean
  /** Taken from a city-state. */
  minor: boolean
}

function cityName(name: unknown) {
  if (typeof name !== 'string') return null
  const city = name.startsWith('LOC_CITY_NAME_') ? readableName(name.slice('LOC_CITY_NAME_'.length)) : name.trim()
  return !city || city.includes('_') ? null : city
}

/** Cities taken and lost. The game's log adds the ones no later save shows, such as those from the last turn. */
export function cityChanges(view: AnalysisView, subject: AnalysisSubject): CityChange[] {
  return (['citiesConquered', 'citiesLost'] as const)
    .flatMap(metric => {
      const lost = metric === 'citiesLost'
      const seen = view.events.filter(
        event =>
          event.type === 'cityOwnerChanged' &&
          typeof event.details.previousOwner === 'number' &&
          (lost
            ? subject.slot != null && event.details.previousOwner === subject.slot
            : event.subjectKey === subject.key),
      )
      const turns = seen.map(event => event.turn)
      let before = 0
      const logged = subject.turns.flatMap(point => {
        const value = point.values[metric]
        if (value == null) return []
        const added = Math.max(0, value - before)
        before = value
        return Array.from({ length: added }, () => point.turn)
      })
      const unseen = logged.filter(turn => {
        const next = view.coverage.turns.find(value => value > turn)
        const index = turns.findIndex(value => value === turn || value === next)
        if (index >= 0) turns.splice(index, 1)
        return index < 0
      })
      return [
        ...seen.map(({ turn, details }) => ({
          turn,
          name: cityName(details.name),
          lost,
          minor:
            !lost &&
            typeof details.previousOwner === 'number' &&
            details.previousOwner < FREE_CITIES &&
            view.subjects.every(other => other.slot !== details.previousOwner),
        })),
        ...unseen.map(turn => ({ turn, name: null, lost, minor: false })),
      ]
    })
    .sort((a, b) => a.turn - b.turn)
}

export function keyEvents(view: AnalysisView, subject: AnalysisSubject | null) {
  if (!subject) return []
  const timings = view.pace?.players.find(entry => entry.slot === subject.slot)?.timings
  const eras = new Set([timings?.eraChange1, timings?.eraChange2, timings?.eraChange3, timings?.goldenAge1])
  const items: TimelineItem[] = []
  const seen = new Set<string>()
  let government: number | undefined
  for (const { type, details, turn } of view.events
    .filter(event => event.subjectKey === subject.key)
    .sort((a, b) => a.turn - b.turn)) {
    const hash = (key: string) => (typeof details[key] === 'number' ? details[key] : undefined)
    switch (type) {
      case 'governmentChanged': {
        const current = hash('currentGovernment')
        if (current === government || current === details.previousGovernment) break
        government = current
        const item = governmentType(current)
        if (item && turn !== timings?.tier2Government) items.push({ turn, label: item.name, icon: `ICON_${item.type}` })
        break
      }
      case 'cityBuiltItemCompleted':
      case 'governorAssigned': {
        const item = type === 'governorAssigned' ? governorType(hash('governorType')) : wonderType(hash('itemHash'))
        if (!item || seen.has(item.type)) break
        seen.add(item.type)
        items.push({ turn, label: item.name, icon: item.icon, round: true })
        break
      }
      case 'ageChanged':
        if (eras.has(turn)) break
        if (details.currentHasGoldenAge === true && !details.previousHasGoldenAge)
          items.push({ turn, label: t('overview_golden_age'), icon: 'ICON_GLORY_GOLDEN_AGE' })
        if (details.currentHasDarkAge === true && !details.previousHasDarkAge)
          items.push({ turn, label: t('overview_dark_age'), icon: 'ICON_GLORY_NORMAL_AGE' })
        break
      case 'pantheonChanged': {
        const hashValue = hash('currentPantheon')
        const icon = hashValue == null ? null : beliefs.get(hashValue)
        if (icon) items.push({ turn, icon, label: readableName(icon.slice('ICON_BELIEF_'.length)) })
        break
      }
    }
  }
  for (const { turn, name: city, lost } of cityChanges(view, subject))
    items.push({
      turn,
      icon: 'ICON_STRENGTH',
      label: city
        ? lost
          ? t('stats_lost_city', { city })
          : t('stats_took_city', { city })
        : lost
          ? t('stats_lost_a_city')
          : t('stats_took_a_city'),
    })
  return items.sort((a, b) => a.turn - b.turn)
}
