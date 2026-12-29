import type { LeaderStatsTable, TeamCompositionInput, TeamTagId } from '../src/team-composition.ts'
import { describe, expect, test } from 'bun:test'
import { analyzeTeamComposition, getLeaderMap, TEAM_TAG_IDS } from '../src/index.ts'

const column = (value: number | null, n = 10) => ({
  n50: n,
  n80: n,
  science50: value,
  culture50: value,
  production50: value,
  faith50: value,
  goldNet50: value,
  militaryStrength50: value,
  science80: value,
  culture80: value,
  production80: value,
  faith80: value,
  goldNet80: value,
  militaryStrength80: value,
})

const stats: LeaderStatsTable = {
  source: 'test',
  games: 1,
  pool: column(100, 100),
  leaders: { strong: column(150), weak: column(50), rare: column(120, 2) },
}

const fake = new Map<string, { id: string; tags: string[] }>()
function leader(id: string, ...tags: string[]) {
  fake.set(id, { id, tags })
  return id
}

const front = leader('front', 'role:frontline', 'win:domination', 'spike:mid')
const front2 = leader('front2', 'role:frontline', 'win:domination', 'spike:mid')
const front3 = leader('front3', 'role:frontline', 'win:domination', 'spike:mid')
const early = leader('early', 'role:frontline', 'spike:early')
const early2 = leader('early2', 'role:flex', 'spike:early')
const back = leader('back', 'role:backline', 'spike:mid')
const back2 = leader('back2', 'role:backline', 'spike:mid')
const late = leader('late', 'role:backline', 'spike:late')
const earlyAndLate = leader('earlyAndLate', 'role:flex', 'spike:early', 'spike:late')
const late2 = leader('late2', 'role:backline', 'spike:late')
const culture = leader('culture', 'role:backline', 'win:culture', 'spike:mid')
const science = leader('science', 'role:backline', 'win:science', 'spike:mid')
const faith = leader('faith', 'role:backline', 'econ:faith')
const faith2 = leader('faith2', 'role:flex', 'econ:faith')
const people = leader('people', 'role:backline', 'other:greatpeople')
const people2 = leader('people2', 'role:backline', 'other:greatpeople')
const naval = leader('naval', 'role:flex', 'other:naval')
const naval2 = leader('naval2', 'role:flex', 'other:naval')
const cavalry = leader('cavalry', 'role:flex', 'other:cavalry')
const cavalry2 = leader('cavalry2', 'role:flex', 'other:cavalry')
const defense = leader('defense', 'role:flex', 'other:defense')
const defense2 = leader('defense2', 'role:flex', 'other:defense')
const goldFront = leader('goldFront', 'role:frontline', 'econ:gold')
const flexWar = leader('flexWar', 'role:flex', 'win:domination')
const pericles = leader(
  'greece-pericles',
  'role:backline',
  'win:culture',
  'other:diplo',
  'other:citystates',
  'other:greatwriters',
)
const tamar = leader('georgia-tamar', 'role:flex', 'other:diplo')
const banker = leader('persia-cyrus', 'role:flex', 'econ:gold', 'spike:early', 'other:banker')
const ahiram = leader('phoenicia-ahiram', 'role:flex', 'other:naval', 'other:greatadmirals')
const victoria = leader('england-victoria-age-of-empire', 'role:backline', 'other:naval', 'other:greatadmirals')
const pedro = leader('brazil-pedro-ii', 'role:backline', 'win:culture', 'other:greatwriters')
const strongCulture = leader('strong', 'role:backline', 'win:culture', 'win:science')
const weakCulture = leader('weak', 'role:backline', 'win:culture', 'win:science')

function run(mode: TeamCompositionInput['mode'], teams: string[][]) {
  return analyzeTeamComposition({ mode, teams, leaders: fake, stats })
}
const tagIds = (teams: ReturnType<typeof run>, index = 0) => teams[index]!.tags.map(tag => tag.id)
const tag = (teams: ReturnType<typeof run>, id: TeamTagId, index = 0) => teams[index]!.tags.find(t => t.id === id)

describe('team composition tags', () => {
  test('every tag id has a rule that can fire', () => {
    expect(TEAM_TAG_IDS.length).toBeGreaterThanOrEqual(12)
  })

  test('strong frontline needs more frontliners than the mode needs', () => {
    expect(tag(run('4v4', [[front, front2, back, back2]]), 'strong-frontline')).toBeUndefined()
    const strong = tag(run('4v4', [[front, front2, front3, back]]), 'strong-frontline')
    expect(strong).toMatchObject({ polarity: 'positive', strength: 1, leaderIds: [front, front2, front3] })
    expect(tag(run('3v3', [[front, front2, back]]), 'strong-frontline')).toBeDefined()
    expect(tag(run('2v2', [[front, front2]]), 'strong-frontline')).toBeDefined()
    expect(tag(run('6v6', [[front, front2, front3]]), 'strong-frontline')).toBeUndefined()
  })

  test('weak frontline shows once the open seats can no longer cover the gap', () => {
    expect(tag(run('4v4', [[front, back]]), 'weak-frontline')).toBeUndefined()
    expect(tag(run('4v4', [[back, back2]]), 'weak-frontline')).toBeUndefined()
    expect(tag(run('4v4', [[back, back2, culture]]), 'weak-frontline')).toMatchObject({
      polarity: 'negative',
      strength: 1,
    })
    expect(tag(run('4v4', [[front, back, back2, culture]]), 'weak-frontline')).toBeDefined()
    expect(tag(run('3v3', [[front, back, culture]]), 'weak-frontline')).toBeUndefined()
    expect(tag(run('3v3', [[back, back2]]), 'weak-frontline')).toBeUndefined()
    expect(tag(run('3v3', [[back, back2, culture]]), 'weak-frontline')).toBeDefined()
    expect(tag(run('2v2', [[flexWar, flexWar]]), 'weak-frontline')).toBeUndefined()
  })

  test('early pressure and slow start', () => {
    expect(tag(run('1v1', [[early]]), 'early-pressure')).toBeDefined()
    expect(tag(run('4v4', [[early, back]]), 'early-pressure')).toBeUndefined()
    expect(tag(run('4v4', [[early, early2]]), 'early-pressure')?.strength).toBe(1)
    expect(tag(run('2v2', [[back, back2]]), 'slow-start')).toBeDefined()
    expect(tag(run('2v2', [[back]]), 'slow-start')).toBeUndefined()
    expect(tag(run('2v2', [[early, back]]), 'slow-start')).toBeUndefined()
    expect(tag(run('2v2', [[front, back]]), 'slow-start')).toBeUndefined()
    expect(tag(run('1v1', [[late]]), 'slow-start')).toBeDefined()
    expect(tag(run('1v1', [[earlyAndLate]]), 'slow-start')).toBeUndefined()
    expect(tag(run('1v1', [[earlyAndLate]]), 'early-pressure')).toBeDefined()
  })

  test('late scaling needs two late leaders in larger teams', () => {
    expect(tag(run('2v2', [[late]]), 'late-scaling')).toBeDefined()
    expect(tag(run('4v4', [[late]]), 'late-scaling')).toBeUndefined()
    expect(tag(run('4v4', [[late, late2]]), 'late-scaling')?.leaderIds).toEqual([late, late2])
  })

  test('culture threat uses stats when the sample is large enough', () => {
    expect(tag(run('4v4', [[culture]]), 'culture-threat')?.strength).toBe(1)
    expect(tag(run('4v4', [[culture, strongCulture]]), 'culture-threat')?.strength).toBe(2)
    expect(tag(run('4v4', [[strongCulture]]), 'culture-threat')).toBeDefined()
    expect(tag(run('4v4', [[weakCulture]]), 'culture-threat')).toBeUndefined()
  })

  test('low culture shows on a full team without a culture leader', () => {
    expect(tag(run('2v2', [[front, back]]), 'low-culture')).toMatchObject({ polarity: 'negative', strength: 1 })
    expect(tag(run('2v2', [[front]]), 'low-culture')).toBeUndefined()
    expect(tag(run('2v2', [[front, culture]]), 'low-culture')).toBeUndefined()
    expect(tag(run('3v3', [[front, back, back2]]), 'low-culture')?.strength).toBe(1)
  })

  test('science is a tech lead in team games and a victory threat only in FFA', () => {
    expect(tag(run('4v4', [[science]]), 'tech-lead')).toBeDefined()
    expect(tag(run('4v4', [[science]]), 'science-threat')).toBeUndefined()
    expect(tag(run('ffa', [[science], [back]]), 'science-threat')).toBeDefined()
    expect(tag(run('ffa', [[science], [back]]), 'tech-lead')).toBeUndefined()
    expect(tag(run('4v4', [[weakCulture]]), 'tech-lead')).toBeUndefined()
  })

  test('gold support and gold hunger', () => {
    expect(tag(run('4v4', [[banker]]), 'gold-support')).toBeDefined()
    expect(tag(run('1v1', [[banker]]), 'gold-support')).toBeUndefined()
    expect(tag(run('4v4', [[front, front2]]), 'gold-hungry')).toMatchObject({ polarity: 'negative' })
    expect(tag(run('4v4', [[front, front2, banker]]), 'gold-hungry')).toBeUndefined()
    expect(tag(run('4v4', [[front, front2, front3, banker]]), 'gold-hungry')).toBeDefined()
    expect(tag(run('4v4', [[front, goldFront]]), 'gold-hungry')).toBeUndefined()
  })

  test('city-state control and diplomacy', () => {
    expect(tag(run('4v4', [[pericles]]), 'city-states')?.leaderIds).toEqual([pericles])
    expect(tag(run('4v4', [[pericles]]), 'diplomacy')).toBeUndefined()
    expect(tag(run('4v4', [[pericles, tamar]]), 'diplomacy')?.strength).toBe(2)
    expect(tag(run('2v2', [[tamar]]), 'diplomacy')).toBeDefined()
  })

  test('faith, Great People, cavalry and defence need two leaders in larger teams', () => {
    const cases: [TeamTagId, string, string][] = [
      ['faith', faith, faith2],
      ['great-people', people, people2],
      ['cavalry', cavalry, cavalry2],
      ['defensive', defense, defense2],
    ]
    for (const [id, a, b] of cases) {
      expect(tag(run('4v4', [[a]]), id)).toBeUndefined()
      expect(tag(run('4v4', [[a, b]]), id)).toBeDefined()
      expect(tag(run('2v2', [[a]]), id)).toBeDefined()
    }
  })

  test('naval needs two leaders in larger teams', () => {
    expect(tag(run('4v4', [[naval]]), 'naval')).toBeUndefined()
    expect(tag(run('4v4', [[naval, naval2]]), 'naval')).toBeDefined()
    expect(tag(run('2v2', [[naval]]), 'naval')).toBeDefined()
  })

  test('Great Admiral and Great Writer races are shown for both teams', () => {
    const teams = run('4v4', [[ahiram], [victoria]])
    expect(tag(teams, 'admiral-race', 0)).toMatchObject({ polarity: 'negative', leaderIds: [ahiram] })
    expect(tag(teams, 'admiral-race', 1)?.leaderIds).toEqual([victoria])
    expect(tag(run('4v4', [[ahiram], [back]]), 'admiral-race')).toBeUndefined()
    expect(tag(run('4v4', [[pericles], [pedro]]), 'writer-race')).toBeDefined()
    expect(tag(run('4v4', [[pericles, pedro], [back]]), 'writer-race')).toBeDefined()
  })

  test('empty and unknown picks give no tags', () => {
    const teams = run('4v4', [[], ['missing-leader']])
    expect(teams[0]!.tags).toEqual([])
    expect(teams[1]!.tags).toEqual([])
    expect(teams[1]!.leaderIds).toEqual([])
  })

  test('tags update after each pick', () => {
    const one = run('2v2', [[early]])
    const two = run('2v2', [[early, culture]])
    expect(tagIds(one)).not.toContain('culture-threat')
    expect(tagIds(two)).toContain('culture-threat')
    expect(one[0]!.openSeats).toBe(1)
    expect(two[0]!.openSeats).toBe(0)
  })
})

describe('free for all', () => {
  test('tags each player on their own', () => {
    const players = run('ffa', [[early], [science], [ahiram], [victoria], [back]])
    expect(tagIds(players, 0)).toEqual(['early-pressure'])
    expect(tagIds(players, 1)).toEqual(['science-threat'])
    expect(tagIds(players, 2)).toContain('admiral-race')
    expect(tagIds(players, 2)).toContain('naval')
    expect(players[4]!.tags).toEqual([])
    expect(players.every(player => player.openSeats === 0)).toBe(true)
  })
})

describe('team stats', () => {
  test('averages leader medians and compares them with the median player', () => {
    const [team] = run('2v2', [[strongCulture, weakCulture]])
    expect(team!.stats.byTurn[80].science).toEqual({ average: 100, total: 200, index: 100, leaders: 2, games: 20 })
  })

  test('leaves out leaders without data and counts the games behind a value', () => {
    const rare = leader('rare', 'role:flex')
    const [team] = run('2v2', [[rare, front]])
    expect(team!.stats.byTurn[50].culture).toMatchObject({ average: 120, leaders: 1, index: 120, games: 2 })
  })

  test('uses live leader tags with supplied performance data', () => {
    const teams = analyzeTeamComposition({
      stats: { ...stats, leaders: { 'greece-pericles': column(120) } },
      mode: '4v4',
      teams: [
        ['mongolia-genghis-khan', 'zulu-shaka', 'greece-pericles', 'egypt-ramses-ii'],
        ['england-victoria-age-of-empire', 'phoenicia-ahiram'],
      ],
    })
    expect(getLeaderMap('live').has('zulu-shaka')).toBe(true)
    expect(teams[0]!.tags.map(t => t.id)).toEqual(
      expect.arrayContaining(['gold-hungry', 'city-states', 'culture-threat']),
    )
    expect(teams[1]!.tags.map(t => t.id)).toContain('admiral-race')
    expect(teams[0]!.stats.byTurn[50].science.average).toBeGreaterThan(0)
  })
})
