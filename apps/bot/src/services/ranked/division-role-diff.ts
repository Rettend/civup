import type { DivisionRolePreparation } from './division-role-preparation.ts'

export interface DivisionRoleAssignment {
  desiredRoleId: string | null
  appliedRoleId: string | null
  ranked: boolean
  pending: boolean
}

export function managedDivisionRoleIds(preparation: DivisionRolePreparation): string[] {
  return [
    ...new Set([
      ...preparation.sourceRoleIds,
      preparation.unrankedRoleId,
      ...Object.values(preparation.roleIdsByMinimum),
    ]),
  ]
}

/** Pure comparison shared by delivery, discovery, and read-only diagnostics.
 * A member without a saved state is only in scope while holding a rank role; one with a saved state also gets a missing Unranked back.
 */
export function diffDivisionMemberRoles(input: {
  preparation: DivisionRolePreparation
  roleIds: readonly string[]
  assignment: DivisionRoleAssignment | null
}) {
  const { preparation, roleIds, assignment } = input
  const managed = new Set(managedDivisionRoleIds(preparation))
  const actual = [...new Set(roleIds.filter(id => managed.has(id)))]
  const hasRankRole = actual.some(id => id !== preparation.unrankedRoleId)
  const inScope = !!(
    assignment?.ranked ||
    assignment?.pending ||
    (assignment?.desiredRoleId && managed.has(assignment.desiredRoleId)) ||
    (assignment?.appliedRoleId &&
      managed.has(assignment.appliedRoleId) &&
      assignment.appliedRoleId !== preparation.unrankedRoleId) ||
    hasRankRole
  )
  const desired = assignment?.desiredRoleId
  const needsCalculation = inScope && !desired
  const addRoleIds = inScope && desired && managed.has(desired) && !actual.includes(desired) ? [desired] : []
  const removeRoleIds = inScope && desired && managed.has(desired) ? actual.filter(id => id !== desired) : []
  return {
    inScope,
    needsCalculation,
    addRoleIds,
    removeRoleIds,
    drifted: needsCalculation || addRoleIds.length > 0 || removeRoleIds.length > 0,
  }
}
