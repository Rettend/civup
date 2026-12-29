// @unocss-include: the icon classes below are only referenced here.
// Labels and tooltips for game keywords and player tags. The reads send ids and values; the client writes the
// words so they can be translated.
import type { MessageKey } from '../../client/i18n'
import type { GameKeywordId, PlayerTagId, PublicGameKeyword, PublicPlayerTag } from './profile-data'
import { t } from '../../client/i18n'
import { formatPercent, formatStatistic } from '../../client/StatisticsChart'
import { leaderInfo } from './format'
import { gameIcon } from './game-types'

export interface BadgeContent {
  /** A Phosphor icon class or an image URL. */
  icon: string
  label: string
  /** Tooltip lines: the fact first, then its context. */
  fact: string[]
}

const KEYWORDS: Record<GameKeywordId, { icon: string; label: MessageKey; fact: MessageKey }> = {
  'unstoppable': { icon: 'i-ph:lightning-duotone', label: 'keyword_unstoppable', fact: 'keyword_unstoppable_fact' },
  'leader': { icon: 'i-ph:flag-duotone', label: 'keyword_leader', fact: 'keyword_leader_fact' },
  'victorious': { icon: 'i-ph:medal-military-duotone', label: 'keyword_victorious', fact: 'keyword_victorious_fact' },
  'late-bloomer': {
    icon: 'i-ph:flower-tulip-duotone',
    label: 'keyword_late_bloomer',
    fact: 'keyword_late_bloomer_fact',
  },
  'comeback': { icon: 'i-ph:arrow-bend-right-up-duotone', label: 'keyword_comeback', fact: 'keyword_comeback_fact' },
  'steady': { icon: 'i-ph:anchor-duotone', label: 'keyword_steady', fact: 'keyword_steady_fact' },
  'rollercoaster': {
    icon: 'i-ph:wave-sine-duotone',
    label: 'keyword_rollercoaster',
    fact: 'keyword_rollercoaster_fact',
  },
  'faded-late': { icon: 'i-ph:trend-down-duotone', label: 'keyword_faded_late', fact: 'keyword_faded_late_fact' },
  'struggling': { icon: 'i-ph:mountains-duotone', label: 'keyword_struggling', fact: 'keyword_struggling_fact' },
  'best-in-defeat': {
    icon: 'i-ph:shield-star-duotone',
    label: 'keyword_best_in_defeat',
    fact: 'keyword_best_in_defeat_fact',
  },
  'unlucky': { icon: 'i-ph:cloud-rain-duotone', label: 'keyword_unlucky', fact: 'keyword_unlucky_fact' },
  'slow-starter': { icon: 'i-ph:trend-up-duotone', label: 'keyword_slow_starter', fact: 'keyword_slow_starter_fact' },
}

export function keywordBadge(keyword: PublicGameKeyword): BadgeContent | null {
  const entry = KEYWORDS[keyword.id]
  if (!entry) return null
  return {
    icon: entry.icon,
    label: t(entry.label),
    fact: [t(entry.fact), `${t('stats_turns')} ${keyword.fromTurn}–${keyword.toTurn}`],
  }
}

const TAG_ICONS: Record<PlayerTagId, string> = {
  'main': 'i-ph:star-duotone',
  'first-game-on-leader': 'i-ph:sparkle-duotone',
  'experienced': 'i-ph:medal-duotone',
  'specialist': 'i-ph:target-duotone',
  'flexible': 'i-ph:shuffle-duotone',
  'wide': 'i-ph:arrows-out-duotone',
  'tall': 'i-ph:buildings-duotone',
  'fast-settler': 'i-ph:flag-pennant-duotone',
  'science-heavy': 'ICON_SCIENCE',
  'culture-heavy': 'ICON_CULTURE',
  'faith-heavy': 'ICON_FAITH',
  'hut-hunter': 'i-ph:gift-duotone',
  'hot-streak': 'i-ph:fire-duotone',
  'cold-streak': 'i-ph:snowflake-duotone',
  'good-mood': 'i-ph:smiley-duotone',
  'bad-mood': 'i-ph:smiley-sad-duotone',
  'back-after-break': 'i-ph:clock-counter-clockwise-duotone',
  'first-game-today': 'i-ph:sun-horizon-duotone',
  'new-to-ranked': 'i-ph:plant-duotone',
  'top-10': 'i-ph:trophy-duotone',
}

const TAG_LABELS: Record<PlayerTagId, MessageKey> = {
  'main': 'tag_main',
  'first-game-on-leader': 'tag_first_game_on_leader',
  'experienced': 'tag_experienced',
  'specialist': 'tag_specialist',
  'flexible': 'tag_flexible',
  'wide': 'tag_wide',
  'tall': 'tag_tall',
  'fast-settler': 'tag_fast_settler',
  'science-heavy': 'tag_science_heavy',
  'culture-heavy': 'tag_culture_heavy',
  'faith-heavy': 'tag_faith_heavy',
  'hut-hunter': 'tag_hut_hunter',
  'hot-streak': 'tag_hot_streak',
  'cold-streak': 'tag_cold_streak',
  'good-mood': 'tag_good_mood',
  'bad-mood': 'tag_bad_mood',
  'back-after-break': 'tag_back_after_break',
  'first-game-today': 'tag_first_game_today',
  'new-to-ranked': 'tag_new_to_ranked',
  'top-10': 'tag_top_10',
}

function tagFact(tag: PublicPlayerTag): string {
  const value = (key: string) => tag.values[key]
  const count = (key: string) => formatStatistic(Number(value(key)))
  const leader = () => {
    const id = value('leaderId')
    return typeof id === 'string' ? (leaderInfo(id)?.name ?? id) : ''
  }
  switch (tag.id) {
    case 'main':
      return `${t('tag_main_fact')} ${leader()}, ${count('games')} ${t('stats_games_short')}`
    case 'first-game-on-leader':
      return `${t('tag_first_game_on_leader_fact')} ${leader()}`
    case 'experienced':
      return `${t('tag_experienced_fact')} ${leader()}: ${count('games')}`
    case 'specialist':
      return `${formatPercent(Number(value('share')))} ${t('tag_specialist_fact')}`
    case 'flexible':
      return `${count('leaders')} ${t('tag_flexible_fact')}`
    case 'wide':
      return `${t('tag_wide_fact')} ${count('cities')}`
    case 'tall':
      return `${t('tag_tall_fact')} ${count('population')}`
    case 'fast-settler':
      return `${t('tag_fast_settler_fact')} ${count('cities')}`
    case 'science-heavy':
    case 'culture-heavy':
    case 'faith-heavy':
      return `${t(`${TAG_LABELS[tag.id]}_fact` as MessageKey)} ${formatPercent(Number(value('percentile')))} ${t('tag_of_players')}`
    case 'hut-hunter':
      return `${t('tag_hut_hunter_fact')} ${count('huts')}`
    case 'hot-streak':
      return `${count('games')} ${t('profile_wins_in_a_row')}`
    case 'cold-streak':
      return `${count('games')} ${t('profile_losses_in_a_row')}`
    case 'good-mood':
      return t('tag_good_mood_fact')
    case 'bad-mood':
      return t('tag_bad_mood_fact')
    case 'back-after-break':
      return `${t('tag_back_after_break_fact')} ${count('days')} ${t('tag_days')}`
    case 'first-game-today':
      return t('tag_first_game_today_fact')
    case 'new-to-ranked':
      return `${t('tag_new_to_ranked_fact')} ${count('games')}`
    case 'top-10':
      return `#${count('position')} ${t('tag_top_10_fact')}`
  }
}

export function tagBadge(tag: PublicPlayerTag): BadgeContent | null {
  const icon = TAG_ICONS[tag.id]
  if (!icon) return null
  return {
    icon: icon.startsWith('ICON_') ? gameIcon(icon) : icon,
    label: t(TAG_LABELS[tag.id]),
    fact: [tagFact(tag), ...(tag.sample != null ? [`${t('tag_recorded_games')} ${formatStatistic(tag.sample)}`] : [])],
  }
}
