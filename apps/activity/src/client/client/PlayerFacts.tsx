import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { CivupAnalysisMetric } from '@civup/analyzer/postgame'
import { createMemo, For, Show } from 'solid-js'
import { civIconUrl } from '../components/icons/CivIcon'
import { leaderInfo } from '../components/stats/format'
import { civHash } from '../components/stats/game-types'
import { LeaderPortrait } from '../components/stats/Identity'
import { counted, valueAt } from './analysis-view'
import { t } from './i18n'
import { cityChanges, readableName } from './key-events'

/** Techs and civics players plan a game around, latest first. */
const KEY_STEPS = [
  'TECH_COMBUSTION',
  'TECH_STEEL',
  'TECH_REFINING',
  'TECH_BALLISTICS',
  'TECH_MILITARY_SCIENCE',
  'TECH_INDUSTRIALIZATION',
  'CIVIC_URBANIZATION',
  'CIVIC_NATIONALISM',
  'TECH_GUNPOWDER',
  'CIVIC_DIPLOMATIC_SERVICE',
  'TECH_EDUCATION',
  'TECH_MACHINERY',
  'TECH_STIRRUPS',
  'CIVIC_GUILDS',
  'TECH_APPRENTICESHIP',
  'CIVIC_FEUDALISM',
]
const MAX_FACTS = 5
const MIN_UNITS_LOST = 5
const MIN_TURNS_IN_LAND = 5

interface PlayerFact {
  icon?: string
  leaderId?: string | null
  label: string
  tone?: 'good' | 'bad'
}

/** Whether every player's techs or civics were read on every turn from the start up to `turn`. */
function allKnown(view: AnalysisView, metric: CivupAnalysisMetric, turn: number) {
  const turns = view.coverage.turns.filter(value => value <= turn)
  if (!turns.length || turns[0]! > 5 || turns.at(-1) !== turn || turns.at(-1)! - turns[0]! !== turns.length - 1)
    return false
  return view.subjects.every(subject => {
    const read = subject.turns.filter(
      point =>
        point.turn <= turn && (point.coverage === 'eliminated' || (counted(point) && point.values[metric] != null)),
    )
    return read.length >= turns.length
  })
}

function firstTo(view: AnalysisView, subject: AnalysisSubject) {
  const facts: PlayerFact[] = []
  for (const step of KEY_STEPS) {
    if (facts.length === 2) break
    const tech = step.startsWith('TECH_')
    const hash = civHash(step)
    const done = view.events.filter(
      event => event.type === (tech ? 'techCompleted' : 'civicCompleted') && event.details.hash === hash,
    )
    const mine = done.find(event => event.subjectKey === subject.key)
    if (!mine || done.some(event => event.subjectKey !== subject.key && event.turn <= mine.turn)) continue
    if (view.subjects.length < 2 || !allKnown(view, tech ? 'technologies' : 'civics', mine.turn)) continue
    facts.push({
      icon: `ICON_${step}`,
      label: t('fact_first_to', { name: readableName(step.replace(/^(TECH|CIVIC)_/, '')), turn: String(mine.turn) }),
    })
  }
  return facts
}

function enemyLand(view: AnalysisView, subject: AnalysisSubject): PlayerFact[] {
  const visits = Map.groupBy(
    (view.frontContacts ?? []).filter(row => row.slot === subject.slot && row.outgoing),
    row => row.enemy,
  )
  const [longest] = [...visits].sort((a, b) => b[1].length - a[1].length)
  if (!longest || longest[1].length < MIN_TURNS_IN_LAND) return []
  const enemy = view.subjects.find(entry => entry.slot === longest[0])
  if (!enemy) return []
  const leader = leaderInfo(enemy.leaderId ?? null)?.name ?? enemy.label
  const turns = String(longest[1].length)
  const units = Math.max(0, ...longest[1].map(row => row.units ?? 0))
  return [
    {
      leaderId: enemy.leaderId,
      label: units
        ? t('fact_enemy_land_units', { leader, turns, units: String(units) })
        : t('fact_enemy_land', { leader, turns }),
    },
  ]
}

/** What stood out about one player's game, most telling first. */
export function playerFacts(view: AnalysisView, subject: AnalysisSubject, fighting = false): PlayerFact[] {
  const total = (metric: CivupAnalysisMetric) => valueAt(subject.turns, metric, Infinity) ?? 0
  const facts: PlayerFact[] = []
  const cities = cityChanges(view, subject)
  const minors = cities.filter(change => change.minor).length
  const lost = cities.filter(change => change.lost).length
  const taken = cities.length - minors - lost
  const units = total('unitsLost')
  if (taken)
    facts.push({
      icon: 'ICON_CAPITAL',
      tone: 'good',
      label: taken === 1 ? t('fact_took_city') : t('fact_took_cities', { count: String(taken) }),
    })
  if (minors)
    facts.push({
      icon: 'ICON_CAPITAL',
      tone: 'good',
      label: minors === 1 ? t('fact_took_city_state') : t('fact_took_city_states', { count: String(minors) }),
    })
  if (lost)
    facts.push({
      icon: 'ICON_CAPITAL',
      tone: 'bad',
      label: lost === 1 ? t('fact_lost_city') : t('fact_lost_cities', { count: String(lost) }),
    })
  if (units >= MIN_UNITS_LOST)
    facts.push({ icon: 'ICON_UNIT_SWORDSMAN', label: t('fact_lost_units', { count: String(units) }) })
  if (fighting) return facts
  return [...facts, ...enemyLand(view, subject), ...firstTo(view, subject)].slice(0, MAX_FACTS)
}

export function PlayerFacts(props: {
  view: AnalysisView
  subject: AnalysisSubject | null
  /** Only what happened to cities and units. */
  fighting?: boolean
}) {
  const all = createMemo(
    () => new Map(props.view.subjects.map(subject => [subject, playerFacts(props.view, subject, props.fighting)])),
  )
  return (
    <Show when={[...all().values()].some(facts => facts.length)}>
      <div class="pg-facts">
        <For each={props.subject ? all().get(props.subject) : []}>
          {fact => (
            <span class="cu-kw" data-tone={fact.tone}>
              <Show when={fact.icon} fallback={<LeaderPortrait leaderId={fact.leaderId ?? null} size={20} plain />}>
                {icon => <img class="cu-kw-icon" src={civIconUrl(icon())} alt="" />}
              </Show>
              <span>{fact.label}</span>
            </span>
          )}
        </For>
      </div>
    </Show>
  )
}
