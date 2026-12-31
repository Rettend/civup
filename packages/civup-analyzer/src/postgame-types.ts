import type { CivupPaceSection } from './pace/section.ts'

export interface CivupAnalysisMetricDefinition {
  label: string
  unit: string
  domain: 'economy' | 'expansion' | 'research' | 'military'
  semantics: 'snapshot' | 'city-yield-rate' | 'running-total' | 'unavailable'
  description: string
}

export const CIVUP_ANALYSIS_METRICS = {
  science: {
    label: 'City science',
    unit: 'science/turn',
    domain: 'research',
    semantics: 'city-yield-rate',
    description: 'Sum of decoded city science; not an empire-wide total.',
  },
  culture: {
    label: 'City culture',
    unit: 'culture/turn',
    domain: 'research',
    semantics: 'city-yield-rate',
    description: 'Sum of decoded city culture; not an empire-wide total.',
  },
  production: {
    label: 'City production',
    unit: 'production/turn',
    domain: 'economy',
    semantics: 'city-yield-rate',
    description: 'Sum of decoded city production.',
  },
  food: {
    label: 'City food',
    unit: 'food/turn',
    domain: 'economy',
    semantics: 'city-yield-rate',
    description: 'Sum of decoded city food; not net growth.',
  },
  goldIncome: {
    label: 'City gold income',
    unit: 'gold/turn',
    domain: 'economy',
    semantics: 'city-yield-rate',
    description: 'Sum of decoded city gold yields, before empire expenses; excludes transfers.',
  },
  faithIncome: {
    label: 'City faith',
    unit: 'faith/turn',
    domain: 'economy',
    semantics: 'city-yield-rate',
    description: 'Sum of decoded city faith yields.',
  },
  treasury: {
    label: 'Treasury',
    unit: 'gold',
    domain: 'economy',
    semantics: 'snapshot',
    description: 'Observed gold balance, not income or team support.',
  },
  faithBalance: {
    label: 'Faith balance',
    unit: 'faith',
    domain: 'economy',
    semantics: 'snapshot',
    description: 'Observed faith stockpile.',
  },
  maintenance: {
    label: 'Maintenance',
    unit: 'gold/turn',
    domain: 'economy',
    semantics: 'snapshot',
    description: 'Decoded maintenance; not a complete empire expense ledger.',
  },
  cities: {
    label: 'Cities owned',
    unit: 'cities',
    domain: 'expansion',
    semantics: 'snapshot',
    description: 'Observed ownership count, not cities founded or conquered.',
  },
  population: {
    label: 'Population',
    unit: 'citizens',
    domain: 'expansion',
    semantics: 'snapshot',
    description: 'Sum of observed city populations.',
  },
  districts: {
    label: 'Districts owned',
    unit: 'districts',
    domain: 'expansion',
    semantics: 'snapshot',
    description: 'Observed owned districts including unfinished ones; transfers are not new placements.',
  },
  districtsBuilt: {
    label: 'Districts completed',
    unit: 'districts',
    domain: 'expansion',
    semantics: 'snapshot',
    description: 'Observed districts with the built flag.',
  },
  improvements: {
    label: 'Improvements',
    unit: 'improvements',
    domain: 'expansion',
    semantics: 'snapshot',
    description: 'Observed improvement records.',
  },
  units: {
    label: 'Units present',
    unit: 'units',
    domain: 'military',
    semantics: 'snapshot',
    description: 'All decoded units including civilian and religious units; not military strength.',
  },
  tradeRoutes: {
    label: 'Trade routes',
    unit: 'routes',
    domain: 'economy',
    semantics: 'snapshot',
    description: 'Observed routes, not gold transfers.',
  },
  technologies: {
    label: 'Technologies completed',
    unit: 'technologies',
    domain: 'research',
    semantics: 'snapshot',
    description: 'Count of completed technology flags.',
  },
  civics: {
    label: 'Civics completed',
    unit: 'civics',
    domain: 'research',
    semantics: 'snapshot',
    description: 'Count of completed civic flags.',
  },
  technologiesBoosted: {
    label: 'Technologies boosted',
    unit: 'technologies',
    domain: 'research',
    semantics: 'snapshot',
    description: 'Count of technology boost flags.',
  },
  civicsBoosted: {
    label: 'Civics boosted',
    unit: 'civics',
    domain: 'research',
    semantics: 'snapshot',
    description: 'Count of civic boost flags.',
  },
  goldNetIncome: {
    label: 'Net gold income',
    unit: 'gold/turn',
    domain: 'economy',
    semantics: 'unavailable',
    description: 'A complete income and expense ledger is not decoded.',
  },
  goldGiven: {
    label: 'Gold sent',
    unit: 'gold',
    domain: 'economy',
    semantics: 'running-total',
    description: "One-time gold sent to other players in deals, from Civ's deal log. Running total.",
  },
  goldReceived: {
    label: 'Gold received',
    unit: 'gold',
    domain: 'economy',
    semantics: 'running-total',
    description: "One-time gold received from other players in deals, from Civ's deal log. Running total.",
  },
  goldPerTurnGiven: {
    label: 'Gold per turn sent',
    unit: 'gold/turn',
    domain: 'economy',
    semantics: 'snapshot',
    description: 'Gold per turn being paid to other players in deals. Deals cancelled early are not logged.',
  },
  goldPerTurnReceived: {
    label: 'Gold per turn received',
    unit: 'gold/turn',
    domain: 'economy',
    semantics: 'snapshot',
    description: 'Gold per turn being received from other players in deals. Deals cancelled early are not logged.',
  },
  citiesFounded: {
    label: 'Cities founded',
    unit: 'cities',
    domain: 'expansion',
    semantics: 'unavailable',
    description: 'First appearance does not prove founding.',
  },
  citiesConquered: {
    label: 'Cities captured',
    unit: 'cities',
    domain: 'expansion',
    semantics: 'running-total',
    description: "Cities captured from any player, including city-states, from Civ's mayhem log. Running total.",
  },
  citiesLost: {
    label: 'Cities lost',
    unit: 'cities',
    domain: 'expansion',
    semantics: 'running-total',
    description: "Cities lost to any player, from Civ's mayhem log. Running total.",
  },
  damageDealt: {
    label: 'Damage dealt',
    unit: 'HP',
    domain: 'military',
    semantics: 'running-total',
    description:
      "Health removed from other major players' units, cities and districts, from Civ's combat log. Running total.",
  },
  damageTaken: {
    label: 'Damage taken',
    unit: 'HP',
    domain: 'military',
    semantics: 'running-total',
    description: "Health lost to other major players, from Civ's combat log. Running total.",
  },
  damageDealtUnits: {
    label: 'Damage dealt to units',
    unit: 'HP',
    domain: 'military',
    semantics: 'running-total',
    description: "Health removed from other major players' units. Excess damage on a killing blow is not counted.",
  },
  damageDealtCities: {
    label: 'Damage dealt to cities',
    unit: 'HP',
    domain: 'military',
    semantics: 'running-total',
    description: "Health removed from other major players' cities and districts, as logged.",
  },
  damageTakenUnits: {
    label: 'Damage taken by units',
    unit: 'HP',
    domain: 'military',
    semantics: 'running-total',
    description: 'Health your units lost to other major players.',
  },
  damageTakenCities: {
    label: 'Damage taken by cities',
    unit: 'HP',
    domain: 'military',
    semantics: 'running-total',
    description: 'Health your cities and districts lost to other major players.',
  },
  damageDealtOther: {
    label: 'Damage dealt to city-states and barbarians',
    unit: 'HP',
    domain: 'military',
    semantics: 'running-total',
    description: 'Health removed from city-states, free cities and barbarians. Not part of Damage dealt.',
  },
  damageTakenOther: {
    label: 'Damage taken from city-states and barbarians',
    unit: 'HP',
    domain: 'military',
    semantics: 'running-total',
    description: 'Health lost to city-states, free cities and barbarians. Not part of Damage taken.',
  },
  kills: {
    label: 'Units defeated',
    unit: 'units',
    domain: 'military',
    semantics: 'running-total',
    description: "Units of other major players destroyed, from Civ's mayhem log. Running total.",
  },
  unitsLost: {
    label: 'Units lost',
    unit: 'units',
    domain: 'military',
    semantics: 'running-total',
    description: 'Units destroyed by other major players. Running total.',
  },
  killsOther: {
    label: 'City-state and barbarian units defeated',
    unit: 'units',
    domain: 'military',
    semantics: 'running-total',
    description: 'Units of city-states, free cities and barbarians destroyed. Not part of Units defeated.',
  },
  unitsLostOther: {
    label: 'Units lost to city-states and barbarians',
    unit: 'units',
    domain: 'military',
    semantics: 'running-total',
    description: 'Units destroyed by city-states, free cities and barbarians. Not part of Units lost.',
  },
  unitsCaptured: {
    label: 'Units captured',
    unit: 'units',
    domain: 'military',
    semantics: 'running-total',
    description: 'Civilian units captured from any player. Running total.',
  },
  pillagedImprovements: {
    label: 'Improvements pillaged',
    unit: 'improvements',
    domain: 'military',
    semantics: 'running-total',
    description: "This player's improvements pillaged by others. Civ doesn't log who pillaged.",
  },
  pillagedBuildings: {
    label: 'Buildings pillaged',
    unit: 'buildings',
    domain: 'military',
    semantics: 'running-total',
    description: "This player's buildings pillaged by others. Civ doesn't log who pillaged.",
  },
  pillagedDistricts: {
    label: 'Districts pillaged',
    unit: 'districts',
    domain: 'military',
    semantics: 'running-total',
    description: "This player's districts pillaged by others. Civ doesn't log who pillaged.",
  },
  militaryStrength: {
    label: 'Military strength',
    unit: 'strength',
    domain: 'military',
    semantics: 'snapshot',
    description:
      "Each unit's combat strength scaled by its health. An estimate of the number Civ shows; corps and armies count as one unit.",
  },
  wonders: {
    label: 'Wonders completed',
    unit: 'wonders',
    domain: 'expansion',
    semantics: 'unavailable',
    description: 'Built-item hashes are not classified as wonders without a matching game database.',
  },
} as const satisfies Record<string, CivupAnalysisMetricDefinition>

export type CivupAnalysisMetric = keyof typeof CIVUP_ANALYSIS_METRICS

/** Metrics read from Civ's combat log. */
export const CIVUP_COMBAT_METRICS = [
  'damageDealt',
  'damageTaken',
  'damageDealtUnits',
  'damageDealtCities',
  'damageTakenUnits',
  'damageTakenCities',
  'damageDealtOther',
  'damageTakenOther',
] as const satisfies readonly CivupAnalysisMetric[]

/** Metrics read from Civ's mayhem log. */
export const CIVUP_MAYHEM_METRICS = [
  'kills',
  'unitsLost',
  'killsOther',
  'unitsLostOther',
  'unitsCaptured',
  'citiesConquered',
  'citiesLost',
  'pillagedImprovements',
  'pillagedBuildings',
  'pillagedDistricts',
] as const satisfies readonly CivupAnalysisMetric[]

/** Metrics read from Civ's deal log. */
export const CIVUP_DEAL_METRICS = [
  'goldGiven',
  'goldReceived',
  'goldPerTurnGiven',
  'goldPerTurnReceived',
] as const satisfies readonly CivupAnalysisMetric[]

export type CivupGameLog = 'combat' | 'mayhem' | 'deals'

/** Values from each log are null unless that log was recorded. */
export const CIVUP_LOG_METRICS: Record<CivupGameLog, readonly CivupAnalysisMetric[]> = {
  combat: CIVUP_COMBAT_METRICS,
  mayhem: CIVUP_MAYHEM_METRICS,
  deals: CIVUP_DEAL_METRICS,
}

/** Metrics added after the first reports were stored; older reports omit them. */
export const CIVUP_LATER_METRICS: readonly CivupAnalysisMetric[] = [
  ...CIVUP_COMBAT_METRICS,
  'unitsLost',
  'killsOther',
  'unitsLostOther',
  'unitsCaptured',
  'citiesLost',
  'pillagedImprovements',
  'pillagedBuildings',
  'pillagedDistricts',
  'goldPerTurnGiven',
  'goldPerTurnReceived',
]

export interface CivupLogCoverage {
  /** recorded: values come from the log. mismatched: a log was found but doesn't match these saves. */
  status: 'recorded' | 'unavailable' | 'mismatched'
  sha256: string | null
  rows: number
  skippedRows: number
  reloads: number
  supersededRows: number
  firstTurn: number | null
  lastTurn: number | null
}

export interface CivupCombatCoverage extends CivupLogCoverage {
  /** Logged damage beyond the health a unit had left. */
  excessRemoved: number
}

export interface CivupGoldTransfer {
  turn: number
  from: number
  to: number
  /** Gold for a one-time payment, or gold per turn when `duration` is above zero. */
  amount: number
  /** Turns a per-turn payment runs for; 0 for a one-time payment. */
  duration: number
}

export type CivupAnalysisValues = Record<CivupAnalysisMetric, number | null>

export interface CivupAnalysisIdentity {
  slot: number
  team: number | null
  playerName: string | null
  leader: string | null
  civilization: string | null
  isHuman: boolean | null
  alive: boolean | null
  observedSteamId: string | null
  verification: 'unverified'
}

export interface CivupAnalysisPlayerTurn {
  turn: number
  sourceIndex: number
  coverage: 'observed' | 'partial' | 'missing' | 'excluded' | 'eliminated'
  identity: number | null
  values: CivupAnalysisValues
}

export interface CivupAnalysisPlayer {
  slot: number
  classification: 'major' | 'city-state' | 'special' | 'unknown'
  identities: CivupAnalysisIdentity[]
  turns: CivupAnalysisPlayerTurn[]
}

export interface CivupAnalysisTeamTurn {
  turn: number
  slots: number[]
  observedSlots: number[]
  coverage: 'observed' | 'partial' | 'missing'
  /** Sums, only when every expected member has that metric. Never averages. */
  values: CivupAnalysisValues
}

export const EVENT_TYPES = [
  'cityProductionChanged',
  'cityBuiltItemCompleted',
  'techCompleted',
  'civicCompleted',
  'governmentChanged',
  'goodyHutCategoryCountChanged',
  'dedicationChanged',
  'ageChanged',
  'pantheonChanged',
  'cityReligionChanged',
  'districtPlaced',
  'districtBuilt',
  'governorAssigned',
  'governorPromoted',
  'tileImprovementChanged',
  'cityFirstObserved',
  'unitFirstObserved',
  'unitNoLongerObserved',
  'unitTypeChanged',
  'cityOwnerChanged',
  'districtFirstObserved',
  'districtOwnerChanged',
] as const
export type CivupAnalysisEventType = (typeof EVENT_TYPES)[number]

export interface CivupAnalysisEvent {
  id: string
  type: CivupAnalysisEventType
  turn: number
  previousTurn: number
  slot: number
  sourceIndex: number
  evidence: 'snapshot-difference'
  /** Original parser event kind; hashes and unresolved keys are retained. */
  parserType: string
  details: Record<string, string | number | boolean | null | number[] | number[][]>
}

export interface CivupAnalysisSource {
  kind: 'save' | 'autosave-zip' | 'snapshot-timeline'
  sha256: string
  byteLength: number
  parserVersion: string
  inputSchemaVersion: number | null
}

/** Major player by save slot. Use the first save (turn 1 or 2): header origin, lone settler, then only city as capital. */
export interface StartFacts {
  seat: number
  from?: 'start' | 'settler' | 'capital'
  /** River edge first, then adjacent lake (at most nine connected water tiles), oasis, or larger water body. */
  water: 'river' | 'lake' | 'oasis' | 'coast' | 'none'
  /** Whether the origin itself is on hills. */
  hills: boolean
  /** Food and production sum rings 1–3, including water but excluding mountains, ice and natural wonders. */
  food: number
  /** Both use base BBG terrain, feature and non-strategic resource yields, ignoring improvements, workers and player bonuses. */
  production: number
  /** Tiles in those rings with at least four combined food and production. */
  goodTiles: number
  /** Woods and rainforest tiles in the same rings. */
  chops: number
  /** One entry per deposit within three hexes, including the origin and unrevealed strategic resources. */
  resources: { type: string; kind: 'bonus' | 'luxury' | 'strategic'; distance: number }[]
  /** Shortest hex distances to other major origins on the same and opposing teams, with map wrap. Null if absent or teams unknown. */
  nearestAlly: number | null
  nearestEnemy: number | null
  /** Nearest wonder feature within three hexes, breaking ties by map index, or null. */
  naturalWonder: string | null
}

export interface MilitaryTotals {
  dealt: number
  taken: number
  killed: number
  lost: number
}

export interface MilitaryPlayer {
  slot: number
  healed: { turn: number; hp: number }[] | null
  units: (MilitaryTotals & { type: string; made: number; production: number })[]
  opponents: (MilitaryTotals & { slot: number })[]
  bestUnit: { type: string; dealt: number; kills: number | null } | null
  army: { production: number; made: number; killedWorth: number | null; lostWorth: number | null } | null
  pillaged: { improvements: number; buildings: number; districts: number } | null
}

export interface FrontContact {
  turn: number
  slot: number
  enemy: number
  outgoing: boolean | null
  incoming: boolean | null
  units?: number | null
}

export const RATING_PARTS = ['economy', 'timing', 'fighting', 'expansion', 'front'] as const
export interface PlayerRating {
  slot: number
  score: number | null
  parts: Record<(typeof RATING_PARTS)[number], number> | null
}

export type SpawnWater = 'fresh' | 'coast' | 'dry'
/** Local only. The first save's T1 city or lone settler includes moves already made that turn. */
export interface PlayerSpawn {
  slot: number
  score: number | null
  parts: { capital: number; cities: number } | null
  enemyTiles: number | null
  water: SpawnWater
  hills: number
  luxuries: number[]
  wonders: number[]
  spots: { plot: number; water: SpawnWater; luxuries: number[] }[]
}

export interface CivupPostgameReport {
  ratings?: PlayerRating[]
  spawns?: PlayerSpawn[]
  tool: 'civup-analyzer'
  kind: 'postgame-analysis'
  schemaVersion: 1
  analysisVersion: 1
  generatedAt: string
  /** Caller-selected local grouping, not proof of an accepted server attempt. */
  attempt: { id: string; authority: 'local-unverified' }
  source: CivupAnalysisSource
  contexts: {
    sourceIndexes: number[]
    gameRandomSeed: number | null
    mapRandomSeed: number | null
    gameMode: string | null
    gameSpeed: string | null
    mapFile: string | null
    mapSize: string | null
    mods: { id: string | null; title: string | null }[]
    bbgVersion: string | null
  }[]
  metrics: typeof CIVUP_ANALYSIS_METRICS
  coverage: {
    state: 'partial' | 'unavailable'
    wholeMatch: 'unknown'
    turns: number[]
    gaps: { fromTurn: number; toTurn: number }[]
    failed: { sourceIndex: number; turn: number | null; stage: 'save' | 'metadata' }[]
    unnumberedSourceIndexes: number[]
    duplicateSnapshots: number
    excludedSlots: number[]
  }
  /** Artifact hashes identify evidence, not verified identities or results. */
  captures: {
    sourceIndex: number
    sha256: string | null
    hashBasis: 'save-bytes' | 'snapshot-state' | null
    turn: number | null
    turnBasis: 'save-metadata' | 'filename' | 'explicit' | 'unknown'
    duplicateOf: number | null
  }[]
  players: CivupAnalysisPlayer[]
  teams: { team: number; turns: CivupAnalysisTeamTurn[] }[]
  events: CivupAnalysisEvent[]
  /** Civ's own logs behind combat, kill and gold values. Absent in reports made before logs were read. */
  logs: { combat: CivupCombatCoverage; mayhem: CivupLogCoverage; deals: CivupLogCoverage }
  /** Enacted gold deal items between players, or null without a deal log. */
  goldTransfers: CivupGoldTransfer[] | null
  military?: { players: MilitaryPlayer[] }
  frontContacts?: FrontContact[]
  /** Per-turn pace, milestones and Builder work for comparing with other games. Absent in older reports. */
  pace?: CivupPaceSection
  starts?: StartFacts[]
  performance: { status: 'unavailable'; reason: 'not-calibrated' }
}
