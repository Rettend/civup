import type { CivBlitzModComponentMetadata } from './catalog-types.ts'
import { componentCatalog } from './generated/catalog.generated.ts'

const components: Readonly<Record<string, CivBlitzModComponentMetadata>> = componentCatalog
// BBG Expanded leaders that are draftable but are not Civ Blitz components.
const expandedLeaderTypes = new Map([
  ['austria-maria-theresa', 'LEADER_MER_MARIA_THERESA'],
  ['gaul-vercingetorix', 'LEADER_SUK_VERCINGETORIX'],
  ['goths-theodoric', 'LEADER_MER_THEODORIC'],
  ['macedon-olympias', 'LEADER_JFD_OLYMPIAS'],
  ['maya-te-k-inich-ii', 'LEADER_LL_TEKINICH_II'],
  ['phoenicia-ahiram', 'LEADER_LIME_PHOE_AHIRAM'],
  ['poland-stanislaw-ii', 'LEADER_JFD_STANISLAW'],
  ['swahili-al-hasan-ibn-sulaiman', 'LEADER_SUK_AL_HASAN'],
  ['taino-anacaona', 'LEADER_CVS_ANACAONA'],
  ['teotihuacan-spearthrower-owl', 'LEADER_LIME_TEO_OWL'],
  ['thule-kiviuq', 'LEADER_LIME_THULE_DAVE'],
  ['tibet-trisong-detsen', 'LEADER_SUK_TRISONG_DETSEN'],
])

/** Match the game's exact leader code, including persona variants. */
export function draftLeaderType(leaderId: string): string | null {
  const component = components[`civblitz:leaderAbility:${leaderId}`]
  return component?.leaderType ?? expandedLeaderTypes.get(leaderId) ?? null
}
