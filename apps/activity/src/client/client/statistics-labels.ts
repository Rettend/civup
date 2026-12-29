import type { MessageKey } from './i18n'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import { CIVUP_ANALYSIS_METRICS } from '@civup/analyzer/postgame'
import { t } from './i18n'

const metricKeys = {
  science: 'stats_metric_science',
  culture: 'stats_metric_culture',
  production: 'stats_metric_production',
  food: 'stats_metric_food',
  goldIncome: 'stats_metric_goldNetIncome',
  faithIncome: 'stats_metric_faithIncome',
  treasury: 'stats_metric_treasury',
  faithBalance: 'stats_metric_faithBalance',
  maintenance: 'stats_metric_maintenance',
  cities: 'stats_metric_cities',
  population: 'stats_metric_population',
  districts: 'stats_metric_districts',
  districtsBuilt: 'stats_metric_districtsBuilt',
  improvements: 'stats_metric_improvements',
  units: 'stats_metric_units',
  tradeRoutes: 'stats_metric_tradeRoutes',
  technologies: 'stats_metric_technologies',
  civics: 'stats_metric_civics',
  technologiesBoosted: 'stats_metric_technologiesBoosted',
  civicsBoosted: 'stats_metric_civicsBoosted',
  goldNetIncome: 'stats_metric_goldNetIncome',
  goldGiven: 'stats_metric_goldGiven',
  goldReceived: 'stats_metric_goldReceived',
  goldPerTurnGiven: 'stats_metric_goldPerTurnGiven',
  goldPerTurnReceived: 'stats_metric_goldPerTurnReceived',
  citiesFounded: 'stats_metric_citiesFounded',
  citiesConquered: 'stats_metric_citiesConquered',
  citiesLost: 'stats_metric_citiesLost',
  damageDealt: 'stats_metric_damageDealt',
  damageTaken: 'stats_metric_damageTaken',
  damageDealtUnits: 'stats_metric_damageDealtUnits',
  damageDealtCities: 'stats_metric_damageDealtCities',
  damageTakenUnits: 'stats_metric_damageTakenUnits',
  damageTakenCities: 'stats_metric_damageTakenCities',
  damageDealtOther: 'stats_metric_damageDealtOther',
  damageTakenOther: 'stats_metric_damageTakenOther',
  kills: 'stats_metric_kills',
  unitsLost: 'stats_metric_unitsLost',
  killsOther: 'stats_metric_killsOther',
  unitsLostOther: 'stats_metric_unitsLostOther',
  unitsCaptured: 'stats_metric_unitsCaptured',
  pillagedImprovements: 'stats_metric_pillagedImprovements',
  pillagedBuildings: 'stats_metric_pillagedBuildings',
  pillagedDistricts: 'stats_metric_pillagedDistricts',
  militaryStrength: 'stats_metric_militaryStrength',
  wonders: 'stats_metric_wonders',
} as const satisfies Record<CivupAnalysisMetric, MessageKey>

type MetricUnit = (typeof CIVUP_ANALYSIS_METRICS)[CivupAnalysisMetric]['unit']
const unitKeys = {
  'science/turn': 'stats_unit_science_turn',
  'culture/turn': 'stats_unit_culture_turn',
  'production/turn': 'stats_unit_production_turn',
  'food/turn': 'stats_unit_food_turn',
  'gold/turn': 'stats_unit_gold_turn',
  'faith/turn': 'stats_unit_faith_turn',
  'gold': 'stats_unit_gold',
  'faith': 'stats_unit_faith',
  'cities': 'stats_unit_cities',
  'citizens': 'stats_unit_citizens',
  'districts': 'stats_unit_districts',
  'improvements': 'stats_unit_improvements',
  'buildings': 'stats_unit_buildings',
  'units': 'stats_unit_units',
  'routes': 'stats_unit_routes',
  'technologies': 'stats_unit_technologies',
  'civics': 'stats_unit_civics',
  'HP': 'stats_unit_hp',
  'strength': 'stats_unit_strength',
  'wonders': 'stats_unit_wonders',
} as const satisfies Record<MetricUnit, MessageKey>

export function metricLabel(metric: CivupAnalysisMetric) {
  return t(metricKeys[metric])
}
export function metricUnit(metric: CivupAnalysisMetric) {
  return t(unitKeys[CIVUP_ANALYSIS_METRICS[metric].unit])
}
export function supportedMetrics(domain?: string) {
  return (Object.keys(CIVUP_ANALYSIS_METRICS) as CivupAnalysisMetric[]).filter(
    metric =>
      CIVUP_ANALYSIS_METRICS[metric].semantics !== 'unavailable' &&
      (!domain || CIVUP_ANALYSIS_METRICS[metric].domain === domain),
  )
}
