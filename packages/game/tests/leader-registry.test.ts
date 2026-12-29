import { describe, expect, test } from 'bun:test'
import {
  allLeaderIds,
  betaLeaderDataVersionLabel,
  CIV_BLITZ_MAX_OPTION_COUNT,
  getCivBlitzComponentIds,
  getCivBlitzOptionCountMaximum,
  getCivBlitzRegistry,
  getFaction,
  getLeader,
  getLeaders,
  hasBetaLeaderData,
  liveLeaderDataVersionLabel,
  searchLeaders,
} from '../src/index.ts'
import { leaders as betaLeaders } from '../src/leaders-beta.ts'
import { leaders as liveLeaders } from '../src/leaders.ts'

const formerBetaOnlyLeaderIds = ['austria-maria-theresa', 'goths-theodoric', 'poland-stanislaw-ii', 'taino-anacaona']

const bbgExpandedLeaderIds = [
  'austria-maria-theresa',
  'gaul-vercingetorix',
  'goths-theodoric',
  'macedon-olympias',
  'maya-te-k-inich-ii',
  'phoenicia-ahiram',
  'poland-stanislaw-ii',
  'swahili-al-hasan-ibn-sulaiman',
  'taino-anacaona',
  'teotihuacan-spearthrower-owl',
  'thule-kiviuq',
  'tibet-trisong-detsen',
]

const undraftableCivBlitzComponentIds = [
  'civblitz:civilizationAbility:babylon',
  'civblitz:civilizationAbility:byzantium',
  'civblitz:infrastructure:copacabana',
  'civblitz:infrastructure:feitoria',
  'civblitz:infrastructure:p',
  'civblitz:infrastructure:qhapaq-an',
  'civblitz:infrastructure:queens-bibliotheque',
  'civblitz:leaderAbility:france-eleanor-of-aquitaine-france',
  'civblitz:leaderAbility:mongolia-kublai-khan-mongolia',
  'civblitz:unit:black-army',
  'civblitz:unit:comandante-general',
  'civblitz:unit:hetairos',
  'civblitz:unit:janissary',
  'civblitz:unit:p-51-mustang',
  'civblitz:unit:redcoat',
  'civblitz:unit:rough-rider',
  'civblitz:unit:tagma',
  'civblitz:unit:u-boat',
  'civblitz:unit:viking-longship',
]

describe('leader registry', () => {
  test('BBG 7.6.1 preserves live leader order and includes the promoted leaders', () => {
    const betaLeaderIds = getLeaders('beta').map(leader => leader.id)

    expect(hasBetaLeaderData).toBe(true)
    expect(liveLeaderDataVersionLabel).toBe('7.5.1')
    expect(betaLeaderDataVersionLabel).toBe('7.6.1')
    expect(getLeaders('beta')).toBe(betaLeaders)
    expect(betaLeaderIds).toEqual(allLeaderIds)
    expect(formerBetaOnlyLeaderIds.every(id => betaLeaderIds.includes(id))).toBe(true)
    expect(formerBetaOnlyLeaderIds.every(id => allLeaderIds.includes(id))).toBe(true)
  })

  test('versioned lookup returns matching live and beta leader entries', () => {
    const liveLeader = getLeader('america-abraham-lincoln')
    const betaLeader = getLeader('america-abraham-lincoln', 'beta')

    expect(searchLeaders('Lincoln', 'beta')).toEqual([betaLeader])
    expect(betaLeader.ability.description).toContain('-1 :gold: Gold maintenance per unit')
    expect(liveLeader.ability.description).not.toContain('maintenance per unit')
    expect(betaLeader.id).toBe(liveLeader.id)
    expect(betaLeader.name).toBe(liveLeader.name)
    expect(betaLeader.civilization).toBe(liveLeader.civilization)
  })

  test('shared improvements and districts cover every persona, including Expanded', () => {
    for (const [civilization, name, bonus] of [
      ['China', 'Great Wall', '+3 :faith: Faith if adjacent to another Great Wall'],
      ['Egypt', 'Sphinx', '+1 :faith: Faith with Divine Right'],
      ['Greece', 'Acropolis', '+2 :culture: Culture for an adjacent City Center'],
      ['Maya', 'Observatory', 'each adjacent Mountain'],
      ['Persia', 'Pairidaeza', '+1 :production: Production with Civil Service'],
    ] as const) {
      const personas = betaLeaders.filter(leader => leader.civilization === civilization)
      expect(personas.length).toBeGreaterThan(1)
      for (const leader of personas) {
        const live = getLeader(leader.id)
        const item = (entry: typeof leader) =>
          [...entry.uniqueBuildings, ...entry.uniqueImprovements].find(unique => unique.name === name)
        expect(item(leader)?.description).toContain(bonus)
        expect(item(live)?.description).not.toContain(bonus)
      }
    }
  })

  test('leader-specific bonuses stay with their respective personas', () => {
    for (const [id, bonus] of [
      ['china-kublai-khan-china', 'Great Merchant or Great Admiral'],
      ['china-wu-zetian', 'Divine Right'],
      ['egypt-ramses-ii', '20% :culture: Culture'],
      ['england-victoria-age-of-steam', 'Strategic Resources with Early Empire'],
      ['germany-ludwig-ii', 'Commercial Hub triggers a Culture Bomb'],
      ['india-gandhi', 'Religion with followers'],
      ['macedon-olympias', '+1 :science: Science per :citizen: population'],
      ['sumeria-gilgamesh', 'within 8 tiles'],
      ['zulu-shaka', '+5 :strength: Combat Strength'],
    ] as const) {
      expect(getLeader(id, 'beta').ability.description).toContain(bonus)
      expect(getLeader(id).ability.description).not.toContain(bonus)
    }
    for (const id of ['mongolia-kublai-khan-mongolia', 'india-chandragupta']) {
      expect(getLeader(id, 'beta')).toEqual(getLeader(id))
    }
    for (const id of ['ottomans-suleiman-kanuni', 'ottomans-suleiman-muhtesem']) {
      const bazaar = getLeader(id, 'beta').uniqueBuildings.find(item => item.name === 'Grand Bazaar')
      expect(bazaar?.description).toContain('130 :production: Production')
      expect(bazaar?.description).toContain('capacity with Banking')
    }
  })

  test('both German leaders get the Tiger I and only Barbarossa gets the Teutonic Knight', () => {
    const barbarossa = getLeader('germany-frederick-barbarossa', 'beta')
    const ludwig = getLeader('germany-ludwig-ii', 'beta')
    expect(barbarossa.ability.description).toContain('per adjacent Holy Site')
    expect(barbarossa.ability.description).not.toContain('Encampments')
    expect(barbarossa.ability.description).not.toContain('Tiger I')
    expect(barbarossa.uniqueUnits.map(unit => unit.name)).toEqual(['U-Boat', 'Tiger I', 'Teutonic Knight'])
    expect(ludwig.uniqueUnits.map(unit => unit.name)).toEqual(['U-Boat', 'Tiger I'])
    const knight = barbarossa.uniqueUnits.find(unit => unit.name === 'Teutonic Knight')
    expect(knight?.replaces).toBe('Man-at-Arms')
    expect(knight?.description).toContain('48 :strength: Combat Strength, +4 with Political Philosophy')
    expect(knight?.description).toContain('in the territory of an enemy city following your Religion')
    const registry = getCivBlitzRegistry('beta')
    expect(registry.componentMap.has('civblitz:unit:teutonic-knight')).toBe(false)
    expect(registry.componentMap.has('civblitz:unit:tiger-i')).toBe(false)
  })

  test('Expanded CivBlitz uses the beta governor, unit and improvement bonuses', () => {
    const registry = getCivBlitzRegistry('beta', { excludeBbgExpanded: false })
    const description = (name: string) => registry.components.find(component => component.name === name)?.description
    expect(description('Gallic Confederation')).toContain('Great Engineer grants 1 :envoy:')
    expect(description('Macana')).toContain('+4 with Political Philosophy')
    expect(description("Hunter's House")).toContain('after Early Empire')
    expect(description('Gothorum Romanorumque')).toContain('within 6 tiles of a Temple')
    const governor = description('Lord of the West')
    expect(governor).toContain('3 :envoy: Envoys')
    expect(governor).toContain('count double')
    expect(governor?.match(/\+30% .*?within 20 tiles/g)).toHaveLength(2)
    expect(governor).toContain('+3 :influenceperturn: Influence Points')
  })

  test('leaders include civilization abilities and multiple district uniques', () => {
    const hammurabi = getLeader('babylon-hammurabi')
    const pedro = getLeader('brazil-pedro-ii')

    expect(hammurabi.civilizationAbility.name).toBe('Enuma Anu Enlil')
    expect(pedro.uniqueBuildings.map(unique => unique.name)).toEqual(['Street Carnival', 'Copacabana'])
  })

  test('BBG gives Sea Dogs to Elizabeth rather than every English leader', () => {
    const seaDogLeaders = getLeaders('live').filter(leader => leader.uniqueUnits.some(unit => unit.name === 'Sea Dog'))
    expect(seaDogLeaders.map(leader => leader.id)).toEqual(['england-elizabeth-i'])
  })

  test('CivBlitz leader ability components use ability names without leader prefixes', () => {
    const lincoln = getLeader('america-abraham-lincoln')
    const component = getCivBlitzRegistry().componentMap.get('civblitz:leaderAbility:america-abraham-lincoln')

    expect(component?.name).toBe(lincoln.ability.name)
    expect(component?.name).not.toContain(lincoln.name)
  })

  test('CivBlitz civilization ability components use civilization icons', () => {
    const registry = getCivBlitzRegistry()
    const expandedRegistry = getCivBlitzRegistry('beta', { excludeBbgExpanded: false })

    expect(registry.componentMap.get('civblitz:civilizationAbility:america')?.iconUrl).toBe(
      '/assets/bbg/civilizations/American.png',
    )
    expect(registry.componentMap.get('civblitz:civilizationAbility:netherlands')?.iconUrl).toBe(
      '/assets/bbg/civilizations/Dutch.png',
    )
    expect(expandedRegistry.componentMap.get('civblitz:civilizationAbility:austria')?.iconUrl).toBe(
      '/assets/bbg/civilizations/Austria.webp',
    )
    expect(
      expandedRegistry.components.find(
        component => component.category === 'civilizationAbility' && component.civilization === 'Teotihuacán',
      )?.iconUrl,
    ).toBe('/assets/bbg/civilizations/Teotihuacan.webp')
  })

  test('CivBlitz excludes BBG Expanded source leaders by default', () => {
    const excludedRegistry = getCivBlitzRegistry('beta')
    const includedRegistry = getCivBlitzRegistry('beta', { excludeBbgExpanded: false })

    for (const leaderId of bbgExpandedLeaderIds) {
      expect(includedRegistry.components.some(component => component.sourceLeaderId === leaderId)).toBe(true)
      expect(excludedRegistry.components.some(component => component.sourceLeaderId === leaderId)).toBe(false)
    }
  })

  test('CivBlitz keeps unsafe and implicitly granted components out of future draft pools', () => {
    for (const version of ['live', 'beta'] as const) {
      const registry = getCivBlitzRegistry(version)
      const draftableIds = getCivBlitzComponentIds(version)

      for (const componentId of undraftableCivBlitzComponentIds) {
        expect(registry.componentMap.has(componentId)).toBe(true)
        expect(draftableIds).not.toContain(componentId)
        expect(Object.values(registry.componentPools).flat()).not.toContain(componentId)
      }
    }
  })

  test('CivBlitz global option max covers beta BBG Expanded data', () => {
    expect(CIV_BLITZ_MAX_OPTION_COUNT).toBe(getCivBlitzOptionCountMaximum('beta', { excludeBbgExpanded: false }))
  })

  test('BBG Expanded 2.0 uniques have item icons', () => {
    const expectedIcons = [
      'Grenzer',
      'Coffee House',
      'Gadrauht',
      'Militōnd',
      'Hlaiw',
      'Uhlan',
      'Macana',
      'Batéy',
      'Conuco',
    ]
    const registry = getCivBlitzRegistry('beta', { excludeBbgExpanded: false })

    for (const name of expectedIcons) {
      const component = registry.components.find(component => component.name === name)
      expect(component?.iconUrl).toMatch(/^\/assets\/bbg\/items\//)
    }
  })

  test('Gaul does not include Dūnon in leader data or CivBlitz', () => {
    for (const version of ['live', 'beta'] as const) {
      for (const leaderId of ['gaul-ambiorix', 'gaul-vercingetorix']) {
        const leader = getLeader(leaderId, version)
        expect(leader.uniqueImprovements.map(unique => unique.name)).not.toContain('Dūnon')
      }

      const registry = getCivBlitzRegistry(version, { excludeBbgExpanded: false })
      expect(registry.components.some(component => component.name === 'Dūnon')).toBe(false)
    }
  })

  test('expanded leaders use BBG-updated descriptions', () => {
    const olympias = getLeader('macedon-olympias')
    const ahiram = getLeader('phoenicia-ahiram')
    const spearthrowerOwl = getLeader('teotihuacan-spearthrower-owl')

    expect(olympias.ability.description).toContain(
      'Cities with a Basilikoi and Holy Site give 0.5 :science: science per :citizen: population',
    )
    expect(ahiram.ability.description).toContain(
      'International :traderoute: trade routes provides +0.5 :production: Production and +2 :gold: Gold',
    )
    expect(spearthrowerOwl.ability.description).toContain(
      '+1 :traderoute: Trade route capacity when completing the Pochteca Enclave and its buildings',
    )
    expect(spearthrowerOwl.ability.description).toContain(
      '+100% :production: Production for buildings in the Pochteca Enclave',
    )
  })

  test('all live and beta leaders have resolved civilization and leader abilities', () => {
    const assertResolvedAbilities = (label: string, leaderSet: typeof liveLeaders) => {
      const failures: string[] = []

      for (const leader of leaderSet) {
        if (!leader.civilizationAbility.name) failures.push(`${label}:${leader.id}: missing civilization ability name`)
        if (!leader.civilizationAbility.description)
          failures.push(`${label}:${leader.id}: missing civilization ability description`)
        if (!leader.ability.name) failures.push(`${label}:${leader.id}: missing leader ability name`)
        if (!leader.ability.description) failures.push(`${label}:${leader.id}: missing leader ability description`)

        if (leader.civilizationAbility.name.startsWith('LOC_'))
          failures.push(`${label}:${leader.id}: unresolved civilization ability name`)
        if (leader.civilizationAbility.description.startsWith('LOC_'))
          failures.push(`${label}:${leader.id}: unresolved civilization ability description`)
        if (leader.ability.name.startsWith('LOC_'))
          failures.push(`${label}:${leader.id}: unresolved leader ability name`)
        if (leader.ability.description.startsWith('LOC_'))
          failures.push(`${label}:${leader.id}: unresolved leader ability description`)
      }

      expect(failures).toEqual([])
    }

    assertResolvedAbilities('live', liveLeaders)
    assertResolvedAbilities('beta', betaLeaders)
  })

  test('red death factions are available through both faction and leader lookup', () => {
    const faction = getFaction('rd-aliens')
    const leader = getLeader('rd-aliens')

    expect(faction.id).toBe('rd-aliens')
    expect(leader.id).toBe('rd-aliens')
    expect(leader.civilizationAbility.name).toBe('Xenological Regeneration')
  })
})
