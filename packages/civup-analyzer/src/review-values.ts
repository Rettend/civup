import type {
  CivupAnalysisMetric,
  CivupAnalysisPlayer,
  CivupAnalysisPlayerTurn,
  CivupPostgameReport,
} from './postgame-types.ts'
export const OVERVIEW_METRICS = [
  { metric: 'science', icon: 'ICON_SCIENCE' },
  { metric: 'culture', icon: 'ICON_CULTURE' },
  { metric: 'production', icon: 'ICON_PRODUCTION' },
  { metric: 'goldIncome', icon: 'ICON_GOLD' },
  { metric: 'faithIncome', icon: 'ICON_FAITH' },
  { metric: 'food', icon: 'ICON_FOOD' },
  { metric: 'cities', icon: 'ICON_CAPITAL' },
  { metric: 'population', icon: 'ICON_CITIZEN' },
] as const satisfies readonly { metric: CivupAnalysisMetric; icon: string }[]

export type ReviewTurn = Pick<CivupAnalysisPlayerTurn, 'turn' | 'values' | 'coverage'>

export function reviewPlayers(report: CivupPostgameReport) {
  return report.players.filter(
    player => player.slot <= 61 && (player.classification === 'major' || player.classification === 'unknown'),
  )
}

export function reviewTeam(player: CivupAnalysisPlayer) {
  const teams = player.identities.map(identity => identity.team)
  return teams.length && teams.every(team => team !== null && team === teams[0]) ? teams[0]! : null
}

/** Gold per turn after upkeep, as Civ's top bar shows it. Empty when either number wasn't recorded. */
export function netGoldTurns<T extends { values: ReviewTurn['values'] }>(turns: readonly T[]): T[] {
  return turns.map(point => {
    const { goldIncome, maintenance } = point.values
    const net = goldIncome == null || maintenance == null ? null : goldIncome - maintenance
    return { ...point, values: { ...point.values, goldIncome: net } }
  })
}

/** Turn 25, 50 and 75 when the recording reaches past them, then the last recorded turn. */
export function checkpointTurns(coverageTurns: readonly number[]): { turn: number; end: boolean }[] {
  const last = coverageTurns.at(-1)
  const first = coverageTurns[0]
  if (last == null || first == null) return []
  return [
    ...[25, 50, 75].filter(turn => turn >= first && turn < last).map(turn => ({ turn, end: false })),
    { turn: last, end: true },
  ]
}

/** "Seven_Seas.lua" as "Seven Seas". */
export function savedMapName(file: string | null) {
  const name = file
    ?.split(/[/\\}]/)
    .at(-1)
    ?.replace(/\.lua$/i, '')
  return name ? name.replaceAll('_', ' ').replace(/([a-z])([A-Z])/g, '$1 $2') : null
}

export const WONDERS: Record<string, string> = {
  STONEHENGE: 'Stonehenge',
  HANGING_GARDENS: 'Hanging Gardens',
  ORACLE: 'Oracle',
  PYRAMIDS: 'Pyramids',
  TEMPLE_ARTEMIS: 'Temple of Artemis',
  GREAT_BATH: 'Great Bath',
  ETEMENANKI: 'Etemenanki',
  COLOSSEUM: 'Colosseum',
  COLOSSUS: 'Colossus',
  GREAT_LIBRARY: 'Great Library',
  GREAT_LIGHTHOUSE: 'Great Lighthouse',
  MAHABODHI_TEMPLE: 'Mahabodhi Temple',
  PETRA: 'Petra',
  TERRACOTTA_ARMY: 'Terracotta Army',
  JEBEL_BARKAL: 'Jebel Barkal',
  APADANA: 'Apadana',
  STATUE_OF_ZEUS: 'Statue of Zeus',
  HALICARNASSUS_MAUSOLEUM: 'Mausoleum at Halicarnassus',
  MACHU_PICCHU: 'Machu Picchu',
  ALHAMBRA: 'Alhambra',
  ANGKOR_WAT: 'Angkor Wat',
  CHICHEN_ITZA: 'Chichen Itza',
  HAGIA_SOPHIA: 'Hagia Sophia',
  KILWA_KISIWANI: 'Kilwa Kisiwani',
  KOTOKU_IN: 'Kotoku-in',
  MONT_ST_MICHEL: 'Mont St. Michel',
  MEENAKSHI_TEMPLE: 'Meenakshi Temple',
  UNIVERSITY_SANKORE: 'University of Sankore',
  GREAT_ZIMBABWE: 'Great Zimbabwe',
  HUEY_TEOCALLI: 'Huey Teocalli',
  FORBIDDEN_CITY: 'Forbidden City',
  POTALA_PALACE: 'Potala Palace',
  VENETIAN_ARSENAL: 'Venetian Arsenal',
  CASA_DE_CONTRATACION: 'Casa de Contratación',
  TAJ_MAHAL: 'Taj Mahal',
  ST_BASILS_CATHEDRAL: "St. Basil's Cathedral",
  TORRE_DE_BELEM: 'Torre de Belém',
  LEANING_TOWER_OF_PISA: 'Leaning Tower of Pisa',
  BIG_BEN: 'Big Ben',
  BOLSHOI_THEATRE: 'Bolshoi Theatre',
  HERMITAGE: 'Hermitage',
  OXFORD_UNIVERSITY: 'Oxford University',
  RUHR_VALLEY: 'Ruhr Valley',
}
