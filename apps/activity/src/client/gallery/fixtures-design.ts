// Synthetic numbers for the design prototypes. Shapes follow the pace, leader guide and post-game data.
import type { BandPoint, LinePoint } from '../components/viz'

function rng(seed: number) {
  let state = seed >>> 0 || 1
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** A yield that grows like a Civ empire: slow, then faster. */
export function growth(seed: number, scale: number, to = 100, from = 1, step = 1, shape = 1.7): LinePoint[] {
  const random = rng(seed)
  const points: LinePoint[] = []
  let wobble = 0
  for (let turn = from; turn <= to; turn += step) {
    wobble = wobble * 0.8 + (random() - 0.5) * 0.08
    points.push({ turn, value: Math.max(0, scale * (turn / to) ** shape * (1 + wobble)) })
  }
  return points
}

export function bandOf(seed: number, scale: number, to = 100, from = 1, step = 2, shape = 1.7): BandPoint[] {
  return growth(seed, scale, to, from, step, shape).map(point => ({
    turn: point.turn,
    p25: point.value * 0.8,
    p50: point.value,
    p75: point.value * 1.2,
  }))
}

export function scaleLine(points: LinePoint[], factor: (turn: number) => number): LinePoint[] {
  return points.map(point => ({ turn: point.turn, value: point.value * factor(point.turn) }))
}

export const PACE_ROWS = [
  { metric: 'cities', icon: 'ICON_CAPITAL', label: 'Cities', you: 6, p25: 4, p50: 5, p75: 6, max: 8 },
  { metric: 'population', icon: 'ICON_CITIZEN', label: 'Population', you: 24, p25: 19, p50: 23.5, p75: 27, max: 34 },
  { metric: 'science', icon: 'ICON_SCIENCE', label: 'Science', you: 41, p25: 36, p50: 44, p75: 51, max: 62 },
  { metric: 'culture', icon: 'ICON_CULTURE', label: 'Culture', you: 30, p25: 19, p50: 24, p75: 29, max: 38 },
  { metric: 'production', icon: 'ICON_PRODUCTION', label: 'Production', you: 52, p25: 44, p50: 51, p75: 60, max: 74 },
  { metric: 'food', icon: 'ICON_FOOD', label: 'Food', you: 58, p25: 49, p50: 55, p75: 63, max: 78 },
  { metric: 'gold', icon: 'ICON_GOLD', label: 'Gold', you: 17, p25: 16, p50: 21, p75: 27, max: 34 },
  { metric: 'faith', icon: 'ICON_FAITH', label: 'Faith', you: 6, p25: 3, p50: 6, p75: 9, max: 14 },
] as const

export const PACE_SCIENCE = {
  you: scaleLine(growth(11, 44, 45, 1, 1), turn => (turn < 30 ? 1.05 : 0.93)),
  band: bandOf(12, 44 / (45 / 60) ** 1.7, 60, 1, 2),
}

export const GUIDE = {
  leaderId: 'indonesia-gitarja',
  winRate: 56.3,
  pickRate: 30,
  games: 48,
  openers: [
    {
      label: 'District',
      choices: [
        { icon: 'ICON_DISTRICT_HARBOR', name: 'Harbor', share: 90.5, winRate: 57.9, turn: 22 },
        { icon: 'ICON_DISTRICT_HOLY_SITE', name: 'Holy Site', share: 9.5, winRate: null, turn: 18 },
      ],
    },
    {
      label: 'Pantheon',
      choices: [
        {
          icon: 'ICON_BELIEF_RELIGIOUS_SETTLEMENTS',
          name: 'Religious Settlements',
          share: 66.7,
          winRate: 57.1,
          turn: 12,
        },
        { icon: 'ICON_BELIEF_GOD_OF_THE_SEA', name: 'God of the Sea', share: 23.8, winRate: 60, turn: 13 },
      ],
    },
    {
      label: 'Government',
      choices: [
        { icon: 'ICON_GOVERNMENT_AUTOCRACY', name: 'Autocracy', share: 71.4, winRate: 60, turn: 31 },
        { icon: 'ICON_GOVERNMENT_CLASSICAL_REPUBLIC', name: 'Classical Republic', share: 19, winRate: 44, turn: 31 },
      ],
    },
    {
      label: 'Governor',
      round: true,
      choices: [
        { icon: '/assets/governors/moksha.webp', name: 'Moksha', share: 81, winRate: 58.8, turn: 23 },
        { icon: '/assets/governors/magnus.webp', name: 'Magnus', share: 11, winRate: 55.6, turn: 25 },
      ],
    },
  ],
  phases: [
    { label: 'Early', winRate: 61 },
    { label: 'Mid', winRate: 55 },
    { label: 'Late', winRate: 44 },
  ],
  builds: [
    {
      icons: ['ICON_BUILDING_MONUMENT', 'ICON_DISTRICT_HARBOR', 'ICON_DISTRICT_GOVERNMENT'],
      name: 'Monument, Harbor, Government Plaza',
      share: 29,
      winRate: 61,
    },
    {
      icons: ['ICON_DISTRICT_HOLY_SITE', 'ICON_DISTRICT_HARBOR', 'ICON_DISTRICT_CAMPUS'],
      name: 'Holy Site, Harbor, Campus',
      share: 17,
      winRate: 48,
    },
  ],
  targets: [
    { icon: 'ICON_SCIENCE', label: 'Science', scale: 142 },
    { icon: 'ICON_CULTURE', label: 'Culture', scale: 94 },
    { icon: 'ICON_PRODUCTION', label: 'Production', scale: 317 },
    { icon: 'ICON_FAITH', label: 'Faith', scale: 43 },
    { icon: 'ICON_GOLD', label: 'Gold', scale: 90 },
    { icon: 'ICON_CAPITAL', label: 'Cities', scale: 12.9, shape: 0.8 },
    { icon: 'ICON_CITIZEN', label: 'Population', scale: 82, shape: 1.3 },
    { icon: 'ICON_FOOD', label: 'Food', scale: 150, shape: 1.4 },
  ],
  timings: [
    { turn: 12, icon: 'ICON_BELIEF_RELIGIOUS_SETTLEMENTS', label: 'Pantheon', lane: 'religion' },
    { turn: 14, icon: 'ICON_UNIT_SETTLER_PORTRAIT', label: 'Second city', lane: 'expansion' },
    { turn: 22, icon: 'ICON_DISTRICT_HARBOR', label: 'First district', lane: 'districts' },
    { turn: 23, icon: 'ICON_CIVIC_EARLY_EMPIRE', label: 'Early Empire', lane: 'government' },
    { turn: 28, icon: 'ICON_DISTRICT_GOVERNMENT', label: 'Government Plaza', lane: 'districts' },
    { turn: 31, icon: 'ICON_GOVERNMENT_AUTOCRACY', label: 'First government', lane: 'government' },
    { turn: 34, icon: 'ICON_CIVIC_POLITICAL_PHILOSOPHY', label: 'Political Philosophy', lane: 'government' },
    { turn: 46, icon: 'ICON_BELIEF_STEWARDSHIP', label: 'Religion', lane: 'religion' },
  ],
}

export const LANES = {
  expansion: { id: 'expansion', icon: 'ICON_CAPITAL', label: 'Cities and units' },
  districts: { id: 'districts', icon: 'ICON_DISTRICT', label: 'Districts' },
  science: { id: 'science', icon: 'ICON_SCIENCE', label: 'Techs and buildings' },
  government: { id: 'government', icon: 'ICON_GOVERNMENT', label: 'Governments, civics and ages' },
  religion: { id: 'religion', icon: 'ICON_RELIGION', label: 'Religion' },
}

export const TIMELINE_KEY = { typical: 'Typical', early: 'Earlier', late: 'Later' }

export const TEAMS = {
  one: [
    { leaderId: 'america-abraham-lincoln', player: 'Ada' },
    { leaderId: 'aztec-montezuma', player: 'Bo' },
    { leaderId: 'china-qin-mandate-of-heaven', player: 'Cy' },
    { leaderId: 'egypt-ramses-ii', player: 'Nell' },
  ],
  two: [
    { leaderId: 'korea-seondeok', player: 'Eli' },
    { leaderId: 'macedon-alexander', player: 'Fay' },
    { leaderId: null, player: 'Gus' },
    { leaderId: null, player: 'Hal' },
  ],
  twoFull: [
    { leaderId: 'korea-seondeok', player: 'Eli' },
    { leaderId: 'macedon-alexander', player: 'Fay' },
    { leaderId: 'mali-mansa-musa', player: 'Gus' },
    { leaderId: 'japan-hojo-tokimune', player: 'Hal' },
  ],
  tagsOne: [
    { icon: 'ICON_STRENGTH', label: 'Early pressure', tone: 'good' },
    { icon: 'ICON_TOURISM', label: 'Culture victory', tone: 'good' },
    { icon: 'ICON_GOLD', label: 'Gold support', tone: 'good' },
    { icon: 'ICON_DISTRICT_ENCAMPMENT', label: 'Weak frontline', tone: 'bad' },
  ],
  tagsTwo: [
    { icon: 'ICON_SCIENCE', label: 'Science', tone: 'good' },
    { icon: 'ICON_STRENGTH', label: 'Early pressure', tone: 'good' },
    { icon: 'ICON_GOLD', label: 'Gold', tone: 'good' },
  ],
  yields: {
    50: [
      ['ICON_SCIENCE', 'Science', 118, 131],
      ['ICON_CULTURE', 'Culture', 96, 71],
      ['ICON_PRODUCTION', 'Production', 221, 204],
      ['ICON_FAITH', 'Faith', 64, 38],
      ['ICON_GOLD', 'Gold', 19, 52],
      ['ICON_STRENGTH', 'Military', 410, 455],
    ],
    80: [
      ['ICON_SCIENCE', 'Science', 203, 236],
      ['ICON_CULTURE', 'Culture', 166, 119],
      ['ICON_PRODUCTION', 'Production', 385, 352],
      ['ICON_FAITH', 'Faith', 110, 61],
      ['ICON_GOLD', 'Gold', 33, 88],
      ['ICON_STRENGTH', 'Military', 690, 741],
    ],
  } as Record<number, [string, string, number, number][]>,
}

export const POSTGAME = {
  advantage: growth(31, 1, 112, 1, 1).map((point, index) => ({
    turn: point.turn,
    value: Math.sin(index / 14) * 180 + (index > 60 ? (index - 60) * 14 : -index * 1.5) + Math.cos(index / 4) * 40,
  })),
  players: [
    {
      team: 1,
      leaderId: 'persia-cyrus',
      name: 'Ana',
      tier: 'tier3',
      you: true,
      cities: 9,
      science: 104,
      culture: 96,
      production: 171,
      rp: 18,
      build: [
        'ICON_DISTRICT_CAMPUS',
        'ICON_DISTRICT_HOLY_SITE',
        'ICON_DISTRICT_GOVERNMENT',
        'ICON_DISTRICT_CAMPUS',
        'ICON_DISTRICT_COMMERCIAL_HUB',
      ],
      keywords: [['ICON_UNIT_SETTLER_PORTRAIT', 'Fast expansion', 'good']],
    },
    {
      team: 1,
      leaderId: 'greece-pericles',
      name: 'Bo',
      tier: 'tier2',
      cities: 8,
      science: 188,
      culture: 231,
      production: 268,
      rp: 15,
      build: ['ICON_DISTRICT_ACROPOLIS', 'ICON_DISTRICT_CAMPUS', 'ICON_DISTRICT_GOVERNMENT', 'ICON_DISTRICT_THEATER'],
      keywords: [['ICON_CULTURE', 'Culture lead', 'good']],
    },
    {
      team: 1,
      leaderId: 'korea-seondeok',
      name: 'Cy',
      tier: 'tier3',
      cities: 9,
      science: 276,
      culture: 98,
      production: 301,
      rp: 16,
      build: [
        'ICON_DISTRICT_SEOWON',
        'ICON_DISTRICT_SEOWON',
        'ICON_DISTRICT_GOVERNMENT',
        'ICON_DISTRICT_INDUSTRIAL_ZONE',
      ],
      keywords: [['ICON_SCIENCE', 'Science lead', 'good']],
    },
    {
      team: 1,
      leaderId: 'mali-mansa-musa',
      name: 'Dee',
      tier: 'tier4',
      cities: 7,
      science: 141,
      culture: 102,
      production: 198,
      rp: 12,
      build: ['ICON_DISTRICT_SUGUBA', 'ICON_DISTRICT_HOLY_SITE', 'ICON_DISTRICT_CAMPUS'],
      keywords: [['ICON_GOLD', 'Gold support', 'good']],
    },
    {
      team: 2,
      leaderId: 'macedon-alexander',
      name: 'Eli',
      tier: 'tier2',
      cities: 10,
      science: 201,
      culture: 87,
      production: 362,
      rp: -17,
      build: [
        'ICON_DISTRICT_ENCAMPMENT',
        'ICON_DISTRICT_CAMPUS',
        'ICON_DISTRICT_GOVERNMENT',
        'ICON_DISTRICT_INDUSTRIAL_ZONE',
      ],
      keywords: [['ICON_STRENGTH', 'Early pressure', 'good']],
    },
    {
      team: 2,
      leaderId: 'aztec-montezuma',
      name: 'Fay',
      tier: 'tier3',
      cities: 9,
      science: 154,
      culture: 96,
      production: 287,
      rp: -15,
      build: ['ICON_DISTRICT_CAMPUS', 'ICON_DISTRICT_HOLY_SITE', 'ICON_DISTRICT_GOVERNMENT'],
      keywords: [['ICON_PRODUCTION', 'Low production', 'bad']],
    },
    {
      team: 2,
      leaderId: 'japan-hojo-tokimune',
      name: 'Gus',
      tier: 'tier4',
      cities: 6,
      science: 177,
      culture: 121,
      production: 233,
      rp: -14,
      build: ['ICON_DISTRICT_HOLY_SITE', 'ICON_DISTRICT_CAMPUS', 'ICON_DISTRICT_THEATER'],
      keywords: [],
    },
    {
      team: 2,
      leaderId: 'babylon-hammurabi',
      name: 'Hal',
      tier: 'tier3',
      cities: 8,
      science: 241,
      culture: 79,
      production: 256,
      rp: -16,
      build: [
        'ICON_DISTRICT_CAMPUS',
        'ICON_DISTRICT_INDUSTRIAL_ZONE',
        'ICON_DISTRICT_GOVERNMENT',
        'ICON_DISTRICT_COMMERCIAL_HUB',
        'ICON_DISTRICT_HARBOR',
      ],
      keywords: [['ICON_CAPITAL', 'Slow expansion', 'bad']],
    },
  ],
  timings: [
    { turn: 11, icon: 'ICON_BELIEF_RELIGIOUS_SETTLEMENTS', label: 'Pantheon', lane: 'religion', reference: 12 },
    { turn: 13, icon: 'ICON_UNIT_SETTLER_PORTRAIT', label: 'Second city', lane: 'expansion', reference: 14 },
    { turn: 20, icon: 'ICON_DISTRICT_HARBOR', label: 'First district', lane: 'districts', reference: 22 },
    { turn: 26, icon: 'ICON_CIVIC_EARLY_EMPIRE', label: 'Early Empire', lane: 'government', reference: 23 },
    { turn: 35, icon: 'ICON_DISTRICT_GOVERNMENT', label: 'Government Plaza', lane: 'districts', reference: 28 },
    { turn: 33, icon: 'ICON_GOVERNMENT_AUTOCRACY', label: 'First government', lane: 'government', reference: 31 },
    { turn: 52, icon: 'ICON_GLORY_GOLDEN_AGE', label: 'Golden age', lane: 'government' },
    { turn: 64, icon: 'ICON_GOVERNMENT_MONARCHY', label: 'Monarchy', lane: 'government' },
  ],
}

/** W5's eight pace charts for one player, values at the last turn (95) against the cohort median. */
export const REVIEW = {
  lastTurn: 95,
  charts: [
    {
      icon: 'ICON_PRODUCTION',
      label: 'Production',
      value: 171,
      delta: -37.8,
      scale: 209,
      seed: 101,
      factor: (t: number) => (t < 55 ? 1 : 0.82),
    },
    { icon: 'ICON_SCIENCE', label: 'Science', value: 104, delta: 4.2, scale: 100, seed: 103, factor: () => 1.04 },
    {
      icon: 'ICON_CULTURE',
      label: 'Culture',
      value: 96,
      delta: -13.3,
      scale: 109,
      seed: 105,
      factor: (t: number) => (t < 70 ? 1 : 0.88),
    },
    {
      icon: 'ICON_FOOD',
      label: 'Food',
      value: 166,
      delta: -18,
      scale: 184,
      seed: 107,
      factor: (t: number) => (t < 20 ? 0.6 : 0.92),
    },
    {
      icon: 'ICON_GOLD',
      label: 'Gold',
      value: 105,
      delta: 28.2,
      scale: 77,
      seed: 109,
      factor: (t: number) => (t < 50 ? 1.1 : 1.36),
    },
    { icon: 'ICON_FAITH', label: 'Faith', value: 21, delta: 0.6, scale: 20, seed: 111, factor: () => 1.02 },
    {
      icon: 'ICON_CITIZEN',
      label: 'Population',
      value: 52,
      delta: -6,
      scale: 58,
      seed: 113,
      shape: 1.3,
      factor: () => 0.9,
    },
    {
      icon: 'ICON_CAPITAL',
      label: 'Cities',
      value: 9,
      delta: 1,
      scale: 8,
      seed: 115,
      shape: 0.7,
      factor: (t: number) => (t < 30 ? 1 : 1.12),
    },
  ],
  timings: [
    { turn: 12, icon: 'ICON_UNIT_SETTLER_PORTRAIT', label: 'First Settler', lane: 'expansion', reference: 11.5 },
    { turn: 14, icon: 'ICON_UNIT_BUILDER_PORTRAIT', label: 'First Builder', lane: 'expansion', reference: 17 },
    { turn: 16, icon: 'ICON_DISTRICT_CITY_CENTER', label: 'Second city', lane: 'expansion', reference: 15 },
    { turn: 21, icon: 'ICON_DISTRICT_CITY_CENTER', label: 'Third city', lane: 'expansion', reference: 21 },
    { turn: 28, icon: 'ICON_TECH_CURRENCY', label: 'Currency', lane: 'science', reference: 34 },
    { turn: 31, icon: 'ICON_DISTRICT_CAMPUS', label: 'First district', lane: 'districts', reference: 25 },
    { turn: 32, icon: 'ICON_GLORY_GOLDEN_AGE', label: 'First golden age', lane: 'government', reference: 32 },
    { turn: 39, icon: 'ICON_DISTRICT_GOVERNMENT', label: 'Government Plaza', lane: 'districts', reference: 31 },
    { turn: 47, icon: 'ICON_BUILDING_LIBRARY', label: 'Library', lane: 'science', reference: 41 },
    { turn: 58, icon: 'ICON_GOVERNMENT_MONARCHY', label: 'Tier 2 government', lane: 'government', reference: 55 },
    { turn: 81, icon: 'ICON_BUILDING_UNIVERSITY', label: 'University', lane: 'science', reference: 72 },
  ],
  findings: [
    {
      icon: 'ICON_IMPROVEMENT_MINE',
      label: 'Few mines',
      turn: 'T40',
      you: 0,
      typical: 1,
      max: 3,
      seed: 121,
      scale: 3,
      shape: 1.2,
      factor: () => 0,
      highlight: [36, 44],
    },
    {
      icon: 'ICON_FOOD',
      label: 'Low food',
      turn: 'T14',
      you: 6,
      typical: 11,
      max: 16,
      seed: 123,
      scale: 30,
      factor: (t: number) => (t < 22 ? 0.55 : 0.95),
      highlight: [8, 20],
    },
    {
      icon: 'ICON_UNIT_BUILDER_PORTRAIT',
      label: 'Few builder charges',
      turn: 'T41–50',
      you: 15,
      typical: 27,
      max: 36,
      seed: 125,
      scale: 60,
      shape: 1.1,
      factor: (t: number) => (t < 40 ? 1 : 0.6),
      highlight: [41, 50],
    },
    {
      icon: 'ICON_PRODUCTION',
      label: 'Low production',
      turn: 'T19',
      you: 12,
      typical: 16.5,
      max: 24,
      seed: 127,
      scale: 70,
      factor: (t: number) => (t < 26 ? 0.72 : 0.95),
      highlight: [14, 24],
    },
  ],
}

export const LOBBY = {
  seats: [
    { slot: 1, team: 0, player: 'Ana', leaderId: 'indonesia-gitarja', status: 'matched' },
    { slot: 2, team: 0, player: 'Bo', leaderId: 'greece-pericles', status: 'matched' },
    { slot: 3, team: 0, player: 'Cy', leaderId: 'korea-seondeok', status: 'leader', actual: 'macedon-alexander' },
    { slot: 4, team: 0, player: 'Dee', leaderId: 'mali-mansa-musa', status: 'missing' },
    { slot: 5, team: 1, player: 'Eli', leaderId: 'macedon-alexander', status: 'team' },
    { slot: 6, team: 1, player: 'Fay', leaderId: 'aztec-montezuma', status: 'matched' },
    { slot: 7, team: 1, player: 'Gus', leaderId: 'japan-hojo-tokimune', status: 'matched' },
    { slot: 8, team: 1, player: 'Hal', leaderId: 'babylon-hammurabi', status: 'position' },
  ],
  differences: [
    { icon: '/assets/maps/Map_Pangaea.webp', label: 'Map', value: 'Pangaea', manual: true, wide: true },
    { icon: 'ICON_TURN', label: 'Speed', value: 'Online', manual: false },
    { icon: 'i-ph:gift-duotone', label: 'Huts', value: 'Gold, Faith', manual: true },
    { icon: 'ICON_ENVOY', label: 'City-states', value: '12', manual: false },
  ],
}
