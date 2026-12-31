import type { CivupAnalysisValues, CivupPostgameReport } from './postgame-types.ts'
import { CIVUP_ANALYSIS_METRICS } from './postgame-types.ts'

const metrics = Object.keys(CIVUP_ANALYSIS_METRICS) as (keyof CivupAnalysisValues)[]
const empty = Object.fromEntries(metrics.map(key => [key, null])) as CivupAnalysisValues

export function emptyAnalysisValues(): CivupAnalysisValues {
  return { ...empty }
}

export function buildAnalysisTeams(
  report: Pick<CivupPostgameReport, 'players' | 'coverage'>,
): CivupPostgameReport['teams'] {
  const teams = new Map<number, CivupPostgameReport['teams'][number]>()
  const majorPlayers = report.players
    .filter(player => player.classification === 'major')
    .sort((a, b) => a.slot - b.slot)
    .map(player => ({ player, byTurn: new Map(player.turns.map(point => [point.turn, point])) }))
  for (const turn of report.coverage.turns) {
    const members = majorPlayers.map(({ player, byTurn }) => {
      const point = byTurn.get(turn)
      return { player, point, identity: point?.identity == null ? null : player.identities[point.identity] }
    })
    const membershipKnown = members.every(member => member.identity?.team != null && member.identity.team >= 0)
    const teamIds = new Set(
      members.flatMap(member =>
        member.identity?.team == null || member.identity.team < 0 ? [] : [member.identity.team],
      ),
    )
    for (const team of teamIds) {
      const selected = members.filter(member => member.identity?.team === team)
      const slots = selected.map(member => member.player.slot)
      const observedSlots = selected
        .filter(member => member.point?.coverage === 'observed')
        .map(member => member.player.slot)
      const values = emptyAnalysisValues()
      if (membershipKnown) {
        for (const metric of metrics) {
          let total: number | null = 0
          for (const member of selected) {
            const value = member.point?.values[metric]
            if (value == null) {
              total = null
              break
            }
            total += value
          }
          values[metric] = total
        }
      }
      const group = teams.get(team) ?? { team, turns: [] }
      group.turns.push({
        turn,
        slots,
        observedSlots,
        coverage: !membershipKnown || observedSlots.length !== slots.length ? 'partial' : 'observed',
        values,
      })
      teams.set(team, group)
    }
  }
  return [...teams.values()].sort((a, b) => a.team - b.team)
}
