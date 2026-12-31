import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { CivupPaceDistrict } from '@civup/analyzer/pace'
import { getLeaders } from '@civup/game'
import { civHash, districtType } from '../components/stats/game-types'
import { DISCOUNT_FAMILIES, districtFamily, districtUnlock, unlockLeadsTo } from './pace-review'

const typeName = (name: string) => `DISTRICT_${name.toUpperCase().replaceAll(' ', '_')}`

/** The leader's own version of a district, which can have an earlier or later unlock. */
function leaderDistrict(leaderId: string | null | undefined, family: string) {
  const uniques = getLeaders().find(leader => leader.id === leaderId)?.uniqueBuildings ?? []
  const own = uniques.map(unique => typeName(unique.name)).find(type => districtFamily(civHash(type)) === family)
  return own && districtType(own) ? civHash(own) : undefined
}

/** The turn each kind of district was unlocked, or none when the recording can't tell. */
function unlockedKinds(view: AnalysisView, subject: AnalysisSubject, districts: readonly CivupPaceDistrict[]) {
  const first = view.coverage.turns[0]
  // A recording that starts later has no turn for what was unlocked before it.
  if (first == null || first > 5) return []
  const known = new Map<unknown, number>()
  for (const { subjectKey, type, details, turn } of view.events)
    if (subjectKey === subject.key && (type === 'techCompleted' || type === 'civicCompleted'))
      known.set(details.hash, Math.min(turn, known.get(details.hash) ?? turn))
  return DISCOUNT_FAMILIES.flatMap(family => {
    const own = districts.find(district => districtFamily(district.type) === family)?.type
    const type = own ?? leaderDistrict(subject.leaderId, family) ?? civHash(`DISTRICT_${family}`)
    const by = districtUnlock(type)!
    const turn = known.get(civHash(by))
    if (turn == null) return []
    const [next] = unlockLeadsTo(by)
      .flatMap(name => {
        const completed = known.get(civHash(name))
        return completed == null || completed < turn ? [] : [{ by: name, turn: completed }]
      })
      .sort((a, b) => a.turn - b.turn)
    return [{ type, by, turn, next, used: own != null || next != null }]
  }).sort((a, b) => a.turn - b.turn)
}
export type UnlockedKind = ReturnType<typeof unlockedKinds>[number]

const ONE_PER_PLAYER = new Set<string>(['GOVERNMENT', 'DIPLOMATIC_QUARTER'])

/** What the game page's discount chip calls few and many, from this many districts on. */
const DISCOUNT_LIMITS = { placed: 8, few: 0.25, many: 0.45 }

/** How many of the districts a player placed were discounted, or none when no price is known. */
export function discountShare(districts: readonly CivupPaceDistrict[]) {
  const counted = districts.filter(district => districtUnlock(district.type))
  if (!counted.some(district => district.discounted != null)) return null
  return { discounted: counted.filter(district => district.discounted).length, placed: counted.length }
}

export function discountTone({ discounted, placed }: NonNullable<ReturnType<typeof discountShare>>) {
  if (placed < DISCOUNT_LIMITS.placed) return null
  if (discounted / placed < DISCOUNT_LIMITS.few) return 'bad'
  return discounted / placed >= DISCOUNT_LIMITS.many ? 'good' : null
}

/** Every district a player placed, finished or not. */
export const placedDistricts = (view: AnalysisView, subject: AnalysisSubject) =>
  view.pace?.players.find(player => player.slot === subject.slot)?.districts

/** When each kind of district was unlocked and each district placed, for the kinds that count toward discounts. */
export function discountStory(view: AnalysisView, subject: AnalysisSubject | null) {
  const districts = subject && placedDistricts(view, subject)
  const last = view.coverage.turns.at(-1)
  if (!districts || last == null) return null
  const unlocked = unlockedKinds(view, subject, districts)
  const placed = districts
    .filter(district => districtUnlock(district.type))
    .toSorted((a, b) => a.placed - b.placed || (a.built ?? last + 1) - (b.built ?? last + 1))
  if (!unlocked.length || !placed.length) return null
  const waiting = (turn: number) =>
    unlocked.filter(
      kind =>
        kind.turn <= turn &&
        !placed.some(({ type, placed }) => placed <= turn && districtFamily(type) === districtFamily(kind.type)),
    )
  const counts = Array.from({ length: last }, (_, index) => ({
    turn: index + 1,
    kinds: unlocked.filter(kind => kind.turn <= index + 1).length,
    finished: placed.filter(district => district.built != null && district.built <= index + 1).length,
  }))
  const rows = [...Map.groupBy([...unlocked, ...placed], ({ type }) => districtFamily(type)!)].map(
    ([family, items]) => {
      const own = placed.filter(({ type }) => districtFamily(type) === family)
      const unlock = unlocked.find(({ type }) => districtFamily(type) === family)
      const from = Math.min(unlock?.turn ?? last, own[0]?.placed ?? last)
      // The same check the game makes: enough finished for the unlocked kinds, and fewer of this one than average.
      const possible = spans(
        counts.filter(({ turn, kinds, finished }) => {
          const before = own.filter(district => district.placed < turn).length
          if (!kinds || turn < from || (before && ONE_PER_PLAYER.has(family))) return false
          return finished >= kinds && before < finished / kinds
        }),
      )
      return { type: items[0]!.type, unlock, from, placed: own, possible }
    },
  )
  return { last, rows: rows.sort((a, b) => a.from - b.from), unlocked, placed, counts, waiting }
}

/** Neighbouring turns joined into stretches. */
function spans(turns: readonly { turn: number }[]) {
  const joined: { from: number; to: number }[] = []
  for (const { turn } of turns) {
    const open = joined.at(-1)
    if (open?.to === turn - 1) open.to = turn
    else joined.push({ from: turn, to: turn })
  }
  return joined
}
export type DiscountStory = NonNullable<ReturnType<typeof discountStory>>
