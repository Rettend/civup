import type { AnalysisView } from '../src/client/client/analysis-view'
import { createRouter } from '@solidjs/router'
import { cleanup, fireEvent, render, screen, within } from '@solidjs/testing-library'
import { afterEach, expect, test } from 'vite-plus/test'
import { discountShare, discountStory, discountTone } from '../src/client/client/discount-story'
import { goldSent } from '../src/client/client/gold-sent'
import { cityChanges, keyEvents } from '../src/client/client/key-events'
import { AnalysisExplorer } from '../src/client/client/MatchAnalysis'
import { armyValues, damagePerTurn, unitArt } from '../src/client/client/MilitaryTab'
import { playerFacts } from '../src/client/client/PlayerFacts'
import { civHash } from '../src/client/components/stats/game-types'
import { concededView, manyDistrictsView, unknownWinnerView, wonDuelView } from '../src/client/gallery/fixtures-game'

afterEach(cleanup)

function show(view: AnalysisView, search = {}) {
  window.history.replaceState(null, '', '/game')
  const updates: Record<string, string | undefined>[] = []
  const Router = createRouter({
    routes: [
      {
        path: '/game',
        component: () => (
          <AnalysisExplorer view={view} teamMode search={search} update={value => updates.push(value)} />
        ),
      },
    ],
  })
  return { ...render(() => <Router />), updates }
}

const cells = (table: string, name: string) =>
  [
    ...within(screen.getByRole('table', { name: table }))
      .getAllByRole('row')
      .find(row => row.querySelector('[role="cell"]')?.textContent === name)!
      .querySelectorAll('[role="cell"]'),
  ]
    .slice(1)
    .map(cell => cell.textContent)

test('gold sent adds lump sums and only the per-turn payments that were made', () => {
  const view = concededView()
  const [a, b, c] = view.subjects.map(subject => subject.key) as [string, string, string]
  const total = (transfers: AnalysisView['transfers'], subjects = view.subjects) =>
    goldSent({ coverage: view.coverage, subjects, transfers })
  expect(
    total([
      { turn: 10, from: a, to: b, amount: 100, duration: 0 },
      { turn: 10, from: a, to: b, amount: 5, duration: 30 },
      { turn: 75, from: b, to: a, amount: 4, duration: 30 },
      { turn: 80, from: a, to: c, amount: 9, duration: 30 },
    ]),
  ).toEqual([
    { from: a, to: b, amount: 250 },
    { from: b, to: a, amount: 20 },
  ])
  const eliminated = view.subjects.map(subject =>
    subject.key === b
      ? {
          ...subject,
          turns: subject.turns.map(point => (point.turn >= 20 ? { ...point, coverage: 'eliminated' as const } : point)),
        }
      : subject,
  )
  expect(total([{ turn: 10, from: a, to: b, amount: 5, duration: 30 }], eliminated)).toEqual([
    { from: a, to: b, amount: 50 },
  ])
  expect(total(null)).toEqual([])
})

test('the overview shows gold deals and leaves fighting to the Military tab', () => {
  const page = show(concededView(), { pacePlayer: '1' })
  expect(cells('Gold in deals', 'Bo')).toEqual(['560', '0', 'Ana380Cy180'])
  expect(screen.queryByRole('table', { name: 'Players' })).toBeNull()
  const names = within(screen.getByRole('group', { name: 'Metric' }))
    .getAllByRole('button')
    .map(button => button.getAttribute('aria-label'))
  for (const moved of ['Units present', 'Damage dealt', 'Units defeated']) expect(names).not.toContain(moved)
  expect(names).toContain('Military strength')
  expect(new Set(names).size).toBe(names.length)
  expect(page.container.querySelector('.mt-tab')).toBeNull()
})

test('the Military tab compares players and details the selected one', () => {
  const page = show(concededView(), { pacePlayer: '1', tab: 'military' })
  expect(cells('Players', 'Ana')).toEqual(['3,120', '2,210', '1,216', '21', '12', '1', '0', '3'])
  expect(cells('Players', 'Victory').slice(0, 2)).toEqual(['6,875', '5,455'])
  expect(cells('Army', 'Ana')).toEqual(['237', '77', '1,315', '17', '1,428', '732'])
  expect(within(screen.getByRole('table', { name: 'Units' })).getByText('Modded Hussar')).toBeTruthy()
  expect(cells('Opponents', 'Eli')).toEqual(['814', '1,048', '5', '8'])
  expect(page.container.querySelector('.mt-extras')?.textContent).toContain('Own improvements pillaged 6')
  expect(page.container.querySelector('.pg-gold')).toBeNull()
})

test('army efficiency needs five units and 100 production, and leaves out missing values', () => {
  const view = wonDuelView()
  const [subject] = view.subjects
  const player = view.military!.players.find(entry => entry.slot === subject!.slot)!
  const army = { production: 400, made: 4, killedWorth: null, lostWorth: null }
  player.army = army
  expect(armyValues(view, subject!)).toEqual({ ...army, perUnit: null, per100: null })
  player.army = { ...army, made: 5 }
  expect(armyValues(view, subject!)).toMatchObject({ perUnit: 80, per100: 370 })
  player.army = { ...army, made: 6, production: 28 }
  expect(armyValues(view, subject!)).toMatchObject({ made: 6, production: 28, perUnit: null, per100: null })
  player.army = null
  expect(armyValues(view, subject!)).toBeNull()
})

test('value columns go when one player has no value', () => {
  const view = concededView()
  const player = view.military!.players.find(entry => entry.slot === view.subjects[1]!.slot)!
  player.army = { ...player.army!, killedWorth: null }
  show(view, { tab: 'military' })
  const heads = within(screen.getByRole('table', { name: 'Army' }))
    .getAllByRole('columnheader')
    .map(head => head.textContent)
  expect(heads).not.toContain('Value killed')
  expect(heads).toContain('Value lost')
})

test('efficiency columns go when fewer than half the players have a value, and cheap units are not praised', () => {
  const heads = () =>
    within(screen.getByRole('table', { name: 'Army' }))
      .getAllByRole('columnheader')
      .map(head => head.textContent?.trim())
  const { container, unmount } = show(concededView(), { tab: 'military' })
  expect(heads()).toContain('Production per unit')
  const best = [...container.querySelectorAll('[data-best]')].map(cell =>
    [...cell.parentElement!.children].indexOf(cell),
  )
  expect(new Set(best)).toEqual(new Set([1, 5]))
  unmount()
  const view = concededView()
  for (const player of view.military!.players.slice(0, 4)) player.army = { ...player.army!, made: 2 }
  show(view, { tab: 'military' })
  expect(heads()).not.toContain('Damage per 100 production')
  expect(heads()).not.toContain('Production per unit')
  expect(heads()).toContain('Units made')
})

test('a city taken on the last turn is in the facts, the events and the totals of both players', () => {
  const view = concededView()
  const last = view.coverage.turns.at(-1)!
  const subjects = view.subjects.map(subject => ({
    ...subject,
    label: subject.label,
    leaderId: subject.leaderId,
    turns: subject.turns.map(point => {
      const more = Number(point.turn === last)
      const { citiesConquered, citiesLost } = point.values
      return {
        ...point,
        values: {
          ...point.values,
          citiesConquered:
            citiesConquered! + (subject.slot === 0 ? more : 0) + Number(subject.slot === 0 && point.turn >= 40),
          citiesLost: citiesLost! + (subject.slot === 4 ? more : 0),
        },
      }
    }),
  }))
  const minor = {
    type: 'cityOwnerChanged' as const,
    turn: 41,
    previousTurn: 40,
    evidence: 'snapshot-difference' as const,
    subjectKey: subjects.find(subject => subject.slot === 0)!.key,
    details: { previousOwner: 13, currentOwner: 0, name: 'LOC_CITY_NAME_PALENQUE' },
  }
  const game: AnalysisView = { ...view, subjects, events: [...view.events, minor] }
  const [winner, loser] = [0, 4].map(slot => subjects.find(subject => subject.slot === slot)!)
  expect(cityChanges(game, winner!).map(({ turn, name, minor }) => [turn, name, minor])).toEqual([
    [41, 'Palenque', true],
    [61, 'Seoul', false],
    [last, null, false],
  ])
  expect(playerFacts(game, winner!, true).map(fact => fact.label)).toEqual([
    'Took 2 cities',
    'Took 1 city-state',
    'Lost 12 units',
  ])
  expect(playerFacts(game, loser!, true)[0]!.label).toBe('Lost 2 cities')
  expect(keyEvents(game, loser!).map(event => event.label)).toEqual(
    expect.arrayContaining(['Lost Seoul', 'Lost a city']),
  )
  const page = show(game, { pacePlayer: '0', tab: 'military' })
  expect(cells('Players', winner!.label).slice(5, 7)).toEqual(['2', '0'])
  expect(cells('Players', loser!.label).slice(5, 7)).toEqual(['0', '2'])
  expect(page.container.querySelector('.mt-extras')?.textContent).toContain('Cities captured 1')
})

test('switching the player only moves the gold line, with no change in order, team colours or team lead', () => {
  const read = (tab: string | undefined, pacePlayer: string) => {
    const { container, unmount } = show(concededView(), { pacePlayer, tab })
    const texts = (selector: string) => [...container.querySelectorAll(selector)].map(node => node.textContent)
    const found = {
      buttons: texts('.pg-players:not(.ds-shares) .pg-player-label'),
      names: [...container.querySelectorAll('.pg-board, .ds-table, .pg-gold, .pg-starts, .mt-tab > .mt-card')].map(
        section => [...section.querySelectorAll('.pg-board-name, .sw-player')].map(node => node.textContent),
      ),
      sides: texts('.pg-lead-sides > span'),
      lead: container.querySelector('.pg-lead .cu-adv-line')?.getAttribute('d'),
    }
    const colors = Object.fromEntries(
      [...container.querySelectorAll('.pg-lines g[data-series]')].map(line => [
        line.getAttribute('data-series')!,
        line.getAttribute('stroke')!,
      ]),
    )
    unmount()
    return { found, colors }
  }
  for (const tab of [undefined, 'military']) {
    const { found: first, colors } = read(tab, '0')
    const second = read(tab, '5')
    expect(second.found).toEqual(first)
    expect(first.names.length).toBeGreaterThan(1)
    for (const names of first.names) expect(names).toEqual(first.buttons)
    const gold = [colors, second.colors].map(lines => Object.keys(lines).filter(key => lines[key] === 'var(--accent)'))
    expect(gold.map(keys => keys.length)).toEqual([1, 1])
    expect(gold[0]).not.toEqual(gold[1])
    const others = Object.keys(colors).filter(key => !gold.flat().includes(key))
    expect(new Set(others.map(key => colors[key]))).toEqual(new Set(['var(--team-1)', 'var(--team-2)']))
    for (const key of others) expect(second.colors[key]).toBe(colors[key])
  }
})

test('the Military tab leaves out visits and first techs, which the overview keeps', () => {
  const facts = (tab?: string) => {
    const { container, unmount } = show(concededView(), { pacePlayer: '1', tab })
    const labels = [...container.querySelectorAll('.pg-facts .cu-kw')].map(node => node.textContent)
    unmount()
    return labels
  }
  expect(facts('military')).toEqual(['Lost 14 units'])
  expect(facts()).toHaveLength(3)
})

test('units have the names players know and a picture', () => {
  expect(unitArt('UNIT_SULEIMAN_JANISSARY').name).toBe('Janissary')
  expect(unitArt('UNIT_FRENCH_GARDE_IMPERIALE').name).toBe('Garde Impériale')
  expect(unitArt('UNIT_POLISH_HUSSAR').name).toBe('Hussar')
  expect(unitArt('UNIT_HEAVY_CHARIOT').name).toBe('Heavy Chariot')
  expect(unitArt('UNIT_MAN_AT_ARMS')).toEqual({ icon: 'ICON_UNIT_MAN_AT_ARMS_PORTRAIT', name: 'Man at Arms' })
  expect(unitArt('UNIT_KHMER_DOMREY')).toEqual({ icon: '/assets/bbg/items/Domrey.webp', name: 'Domrey' })
})

test('damage from an unknown unit has no row', () => {
  const view = concededView()
  const player = view.military!.players.find(entry => entry.slot === 1)!
  const unknown = { type: 'UNKNOWN', dealt: 0, taken: 25, killed: 0, lost: 0, made: 0, production: 0 }
  player.units = [...player.units, unknown]
  player.bestUnit = { type: 'UNKNOWN', dealt: 900, kills: null }
  show(view, { pacePlayer: '1', tab: 'military' })
  expect(screen.getByRole('table', { name: 'Units' }).textContent).not.toContain('Unknown')
  expect(screen.queryByRole('region', { name: 'Best single unit' })).toBeNull()
})

test('damage each turn is the change in the running total and is unknown after a gap', () => {
  const view = concededView()
  const subject = view.subjects[0]!
  const values = [0, 40, 100, 160]
  const turns = [1, 2, 3, 6].map((turn, index) => ({
    ...subject.turns[0]!,
    turn,
    values: { ...subject.turns[0]!.values, damageDealt: values[index]!, damageTaken: null },
  }))
  const damage = damagePerTurn({ ...view, coverage: { ...view.coverage, turns: [1, 2, 3, 6] } }, { ...subject, turns })
  expect(damage.map(point => point.dealt)).toEqual([0, 40, 60, null])
  expect(damage.every(point => point.taken == null)).toBe(true)
})

test('a game without logs keeps military strength and leaves the rest out', () => {
  const page = show(unknownWinnerView(), { tab: 'military' })
  expect(page.container.querySelector('.mt-tab figcaption')?.textContent).toBe('Military strength')
  expect(page.container.querySelectorAll('.mt-tab figcaption')).toHaveLength(1)
  expect(page.container.querySelectorAll('.mt-tab section')).toHaveLength(1)
  expect(screen.queryByRole('table')).toBeNull()
})

test('facts name what stood out for each player', () => {
  const view = concededView()
  const labels = (slot: number, from = view) =>
    playerFacts(
      from,
      from.subjects.find(subject => subject.slot === slot)!,
    ).map(fact => fact.label)
  expect(labels(0)).toEqual(['Took 1 city', 'Lost 12 units', 'First to Feudalism, turn 44'])
  expect(labels(1)).toEqual([
    'Lost 14 units',
    expect.stringMatching(/^In .+’s land for 11 turns, up to 6 units$/),
    'First to Machinery, turn 48',
  ])
  expect(labels(5)).toEqual(['Lost 15 units', 'First to Education, turn 64'])
  expect(labels(1, { ...view, frontContacts: undefined }).join()).not.toContain('land')
  const unread = view.subjects.map(subject =>
    subject.slot === 6
      ? {
          ...subject,
          turns: subject.turns.map(point =>
            point.turn === 20 ? { ...point, values: { ...point.values, technologies: null, civics: null } } : point,
          ),
        }
      : subject,
  )
  expect(labels(1, { ...view, subjects: unread }).join()).not.toContain('First to')
  expect(labels(0, unknownWinnerView()).join()).not.toContain('Lost')
})

const districtCells = (table: string, name: string) => {
  const row = within(screen.getByRole('table', { name: table }))
    .getAllByRole('row')
    .find(entry => entry.querySelector('.pg-board-name')?.textContent === name)!
  return [...row.querySelectorAll('[role="cell"]')].slice(1).map(cell =>
    [...cell.querySelectorAll('img')].map(icon => {
      const entry = icon.closest('.ds-turned, .ds-kind')
      const tag = entry?.querySelector('.pg-discount')?.textContent ?? ''
      const text = entry?.textContent.slice(0, tag ? -tag.length : undefined)
      return `${icon.alt}${text ? ` ${text}` : ''}${tag ? `, ${tag} discounted` : ''}`
    }),
  )
}

test('each player gets their first six districts as finished, and all of them by kind', () => {
  show(manyDistrictsView())
  expect(districtCells('First districts', 'Cy')).toEqual([
    ['Campus T26', 'Holy Site T30', 'Acropolis T34', 'Campus T37', 'Holy Site T41', 'Harbor T42'],
  ])
  expect(districtCells('Total districts', 'Cy')[1]).toEqual([
    'Campus 3, 1 discounted',
    'Holy Site 2',
    'Acropolis 1',
    'Harbor 3, 1 discounted',
    'Industrial Zone 2',
    'Encampment 1',
    'Government Plaza 3, 1 discounted',
    'Aqueduct 2',
  ])
})

test('the first four cities keep their build order and later ones are counted together', () => {
  show(manyDistrictsView())
  const cities = districtCells('Districts by city', 'Cy')
  expect(cities).toHaveLength(5)
  expect(cities[1]).toEqual(['Holy Site', 'Campus', 'Aqueduct', 'Government Plaza'])
  expect(cities[4]).toContain('Harbor 3, 1 discounted')
  expect(districtCells('Districts by city', 'Dee').flat()).toEqual([])
})

test('discounts and cities are left out when the recording does not have them', () => {
  const view = concededView()
  const players = view.pace!.players.map(player => ({
    ...player,
    districts: player.districts!.map(({ type, placed, built }) => ({ type, placed, built, discounted: null })),
  }))
  const { container, unmount } = show(view)
  expect(container.querySelectorAll('.pg-discount').length).toBeGreaterThan(0)
  expect(screen.getByRole('table', { name: 'Districts by city' })).toBeTruthy()
  unmount()
  const older = show({ ...view, pace: { ...view.pace!, players } })
  expect(older.container.querySelectorAll('.pg-discount')).toHaveLength(0)
  expect(screen.queryByRole('table', { name: 'Districts by city' })).toBeNull()
})

/** Two campuses then a discounted harbor, with techs and civics that unlock five kinds. */
type District = NonNullable<NonNullable<AnalysisView['pace']>['players'][number]['districts']>[number]
const district = (name: string, placed: number, built: number | null, discounted: boolean | null): District => ({
  type: civHash(`DISTRICT_${name}`),
  placed,
  built,
  discounted,
  city: 1,
})

function discountView(
  districts = [
    district('CAMPUS', 12, 16, false),
    district('AQUEDUCT', 13, 14, null),
    district('CAMPUS', 14, 20, false),
    district('HARBOR', 21, null, true),
  ],
) {
  const view = concededView()
  const subject = view.subjects.find(entry => entry.slot === 0)!
  const unlocks = [
    ['techCompleted', 'TECH_WRITING', 10],
    ['techCompleted', 'TECH_CELESTIAL_NAVIGATION', 18],
    ['techCompleted', 'TECH_POTTERY', 19],
    ['civicCompleted', 'CIVIC_DRAMA_POETRY', 30],
  ] as const
  return {
    ...view,
    events: unlocks.map(([type, name, turn]) => ({
      type,
      turn,
      previousTurn: turn - 1,
      evidence: 'snapshot-difference' as const,
      subjectKey: subject.key,
      details: { hash: civHash(name) },
    })),
    pace: {
      ...view.pace!,
      players: view.pace!.players.map(player => (player.slot === 0 ? { ...player, districts } : player)),
    },
  } satisfies AnalysisView
}

test('unlocked kinds and finished districts are counted for the ones that share discounts', () => {
  const view = discountView()
  const subject = view.subjects.find(entry => entry.slot === 0)!
  const story = discountStory(view, subject)!
  expect(story.unlocked.map(kind => [kind.by, kind.turn, kind.used])).toEqual([
    ['TECH_WRITING', 10, true],
    ['TECH_CELESTIAL_NAVIGATION', 18, true],
    ['CIVIC_DRAMA_POETRY', 30, false],
  ])
  expect(story.placed.map(district => district.placed)).toEqual([12, 14, 21])
  expect(story.counts[17]).toEqual({ turn: 18, kinds: 2, finished: 1 })
  expect(story.counts[20]).toEqual({ turn: 21, kinds: 2, finished: 2 })
  expect(discountStory({ ...view, events: [] }, subject)).toBeNull()
  const later = { ...view.coverage, turns: view.coverage.turns.filter(turn => turn > 20) }
  expect(discountStory({ ...view, coverage: later }, subject)).toBeNull()
})

test('a kind can be discounted only while fewer of it were placed than the average', () => {
  const view = discountView([
    district('CAMPUS', 11, 13, false),
    district('CAMPUS', 12, 14, null),
    district('HARBOR', 22, 25, true),
  ])
  const story = discountStory(
    view,
    view.subjects.find(entry => entry.slot === 0)!,
  )!
  const stretches = Object.fromEntries(story.rows.map(row => [row.unlock!.by, row.possible]))
  expect(stretches.TECH_WRITING).toEqual([])
  expect(stretches.TECH_CELESTIAL_NAVIGATION![0]).toEqual({ from: 18, to: 22 })
  expect(stretches.CIVIC_DRAMA_POETRY![0]!.from).toBe(30)
})

test('the discount timeline follows the selected player and needs their techs', () => {
  const view = discountView()
  const { container, unmount } = show(view, { pacePlayer: '0' })
  const timeline = container.querySelector<HTMLElement>('.ds-story')!
  const kinds = [...timeline.querySelectorAll('.ds-story-kind')]
  expect(kinds.map(kind => kind.textContent)).toEqual(['Campus', 'Harbor', 'Theater Square'])
  const lanes = [...timeline.querySelectorAll('.ds-kind-lane')]
  expect(lanes.map(lane => lane.querySelectorAll('.ds-mark').length)).toEqual([2, 1, 0])
  expect(timeline.querySelectorAll('[data-unused]')).toHaveLength(1)
  expect(within(timeline).getAllByRole('img', { name: 'Discounted' })).toHaveLength(1)
  unmount()
  expect(show(view, { pacePlayer: '1' }).container.querySelector('.ds-story')).toBeNull()
})

test('a full price shows the unlocked kinds that were not placed yet', async () => {
  const { container } = show(discountView([district('CAMPUS', 11, 13, false), district('CAMPUS', 20, 25, false)]), {
    pacePlayer: '0',
  })
  const timeline = container.querySelector<HTMLElement>('.ds-story')!
  fireEvent.focusIn(within(timeline).getAllByRole('img', { name: 'Campus' })[1]!)
  const tip = await screen.findByRole('tooltip')
  expect(tip.textContent).toContain('1 finished, 2 types unlocked')
  expect(tip.textContent).toContain('Unlocked, not placed')
  expect(within(tip).getByRole('img', { name: 'Harbor' }).parentElement!.textContent).toBe('T18')
})

test('an unlock that led to another tech is not dimmed and names it', async () => {
  const view = discountView()
  const events = view.events.map(event =>
    event.turn === 19 ? { ...event, turn: 24, details: { hash: civHash('TECH_CURRENCY') } } : event,
  )
  const story = discountStory(
    { ...view, events },
    view.subjects.find(entry => entry.slot === 0)!,
  )!
  expect(story.unlocked.map(({ by, next, used }) => [by, next, used])).toEqual([
    ['TECH_WRITING', { by: 'TECH_CURRENCY', turn: 24 }, true],
    ['TECH_CELESTIAL_NAVIGATION', undefined, true],
    ['TECH_CURRENCY', undefined, false],
    ['CIVIC_DRAMA_POETRY', undefined, false],
  ])
  show({ ...view, events }, { pacePlayer: '0' })
  const timeline = document.querySelector<HTMLElement>('.ds-story')!
  fireEvent.focusIn(within(timeline).getAllByText('Campus')[0]!)
  expect((await screen.findByRole('tooltip')).textContent).toContain('Writing T10, needed for Currency T24')
})

test('each player shows how many of their districts were discounted and can be picked there', () => {
  const { container, updates } = show(discountView(), { pacePlayer: '0' })
  const buttons = within(container.querySelector<HTMLElement>('.ds-shares')!).getAllByRole('button')
  expect(buttons.find(button => button.getAttribute('aria-pressed') === 'true')!.textContent).toBe('1/3')
  fireEvent.click(buttons.find(button => button.getAttribute('aria-pressed') === 'false')!)
  expect(updates).toHaveLength(1)
  expect(updates[0]).toHaveProperty('pacePlayer')
})

test('districts still being built are shown in their city but not in the total', () => {
  const { container } = show(discountView(), { pacePlayer: '0' })
  const row = (section: string) => container.querySelector(`${section} .ds-row[data-you]`)!
  expect(row('.ds-cities').querySelectorAll('[data-unfinished] img')).toHaveLength(1)
  expect(row('.ds-totals').querySelector('strong')!.textContent).toBe('3')
})

test('the discount share counts unknown prices as placed and needs eight districts for a verdict', () => {
  expect(
    discountShare([
      district('CAMPUS', 12, 16, true),
      district('HARBOR', 14, null, null),
      district('THEATER', 15, 20, false),
      district('AQUEDUCT', 16, 20, null),
    ]),
  ).toEqual({ discounted: 1, placed: 3 })
  expect(discountShare([district('CAMPUS', 12, 16, null)])).toBeNull()
  expect(discountTone({ discounted: 1, placed: 13 })).toBe('bad')
  expect(discountTone({ discounted: 2, placed: 8 })).toBeNull()
  expect(discountTone({ discounted: 6, placed: 11 })).toBe('good')
  expect(discountTone({ discounted: 0, placed: 7 })).toBeNull()
})
