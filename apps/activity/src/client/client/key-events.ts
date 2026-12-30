import type { TimelineItem } from '../components/viz'
import type { AnalysisSubject, AnalysisView } from './analysis-view'
import { CIV_ICON_FILES } from '../components/icons/civ-icon-manifest'
import { civHash, governmentType, governorType, wonderType } from '../components/stats/game-types'
import { t } from './i18n'

const beliefs = new Map(
  Object.keys(CIV_ICON_FILES)
    .filter(icon => icon.startsWith('ICON_BELIEF_'))
    .map(icon => [civHash(icon.slice(5)), icon]),
)

function readableName(name: string) {
  return name
    .toLowerCase()
    .split('_')
    .map((word, i) => (i && ['of', 'the', 'and'].includes(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
}

export function keyEvents(view: AnalysisView, subject: AnalysisSubject | null) {
  if (!subject) return []
  const timings = view.pace?.players.find(entry => entry.slot === subject.slot)?.timings
  const eras = new Set([timings?.eraChange1, timings?.eraChange2, timings?.eraChange3, timings?.goldenAge1])
  const items: TimelineItem[] = []
  const seen = new Set<string>()
  let government: number | undefined
  for (const { type, details, turn } of view.events
    .filter(
      event =>
        event.subjectKey === subject.key ||
        (event.type === 'cityOwnerChanged' && subject.slot != null && event.details.previousOwner === subject.slot),
    )
    .sort((a, b) => a.turn - b.turn)) {
    const lost = type === 'cityOwnerChanged' && subject.slot != null && details.previousOwner === subject.slot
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
      case 'cityOwnerChanged': {
        const name = details.name
        if (typeof name !== 'string' || !name.trim()) break
        const city = name.startsWith('LOC_CITY_NAME_') ? readableName(name.slice('LOC_CITY_NAME_'.length)) : name
        if (!city || city.includes('_')) break
        items.push({
          turn,
          icon: 'ICON_STRENGTH',
          label: lost ? t('stats_lost_city', { city }) : t('stats_took_city', { city }),
        })
        break
      }
    }
  }
  return items
}
