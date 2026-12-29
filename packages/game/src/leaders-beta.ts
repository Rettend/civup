import type { Leader, LeaderAbility } from './types.ts'
import { leaders as liveLeaders } from './leaders.ts'

// BBG 7.6.1 beta. The 7.6.0 notes: https://docs.google.com/document/d/1yiwJCMoqGvECXbmDDVuXOXxnnGNu9LoufGPDXMvtc60
export const leaders: Leader[] = liveLeaders.map(leader => ({
  ...leader,
  ability: { ...leader.ability },
  civilizationAbility: { ...leader.civilizationAbility },
  uniqueBuildings: leader.uniqueBuildings.map(item => ({ ...item })),
  uniqueImprovements: leader.uniqueImprovements.map(item => ({ ...item })),
  uniqueUnits: leader.uniqueUnits.map(item => ({ ...item })),
  tags: [...leader.tags],
}))
export const leaderMap = new Map(leaders.map(leader => [leader.id, leader]))
export const allLeaderIds = leaders.map(leader => leader.id)

export function getLeader(id: string): Leader {
  const leader = leaderMap.get(id)
  if (!leader) throw new Error(`Leader not found: ${id}`)
  return leader
}

export function searchLeaders(query: string): Leader[] {
  const q = query.toLowerCase()
  return leaders.filter(leader => leader.name.toLowerCase().includes(q) || leader.civilization.toLowerCase().includes(q))
}

function replace(item: LeaderAbility, from: string, to: string) {
  if (!item.description.includes(from)) throw new Error(`BBG 7.6.1: missing "${from}" in ${item.name}`)
  item.description = item.description.replace(from, to)
}

function unique(leader: Leader, name: string) {
  const items = [...leader.uniqueUnits, ...leader.uniqueBuildings, ...leader.uniqueImprovements]
  const item = items.find(entry => entry.name === name)
  if (!item) throw new Error(`BBG 7.6.1: missing ${name} for ${leader.id}`)
  return item
}

function civilization(name: string) {
  return leaders.filter(leader => leader.civilization === name)
}

getLeader('america-abraham-lincoln').ability.description += ' -1 :gold: Gold maintenance per unit.'
replace(
  getLeader('byzantium-theodora').ability,
  'for each adjacent district.',
  'for each adjacent district, increasing to +2 :culture: Culture with Civil Engineering.',
)
unique(getLeader('canada-wilfrid-laurier'), 'Ice Hockey Rink').description +=
  ' +2 :culture: Culture if adjacent to an Entertainment Complex after Urbanization.'

for (const leader of civilization('China')) {
  replace(
    unique(leader, 'Great Wall'),
    'Varied yields when lead by each leader of China and adjacent to 2 other Great Wall tiles: +1 :faith: Faith and +1 :gold: Gold when lead by Qin Shi, Mandate of Heaven +1 :production: Prodution when lead by Qin Shi, Unifier +1 :culture: Culture when lead by Kublai Khan +1 :science: Science when lead by Wu Zetian +1 :food: Food when lead by Yongle',
    'Under Qin Shi Huang (Mandate of Heaven), +3 :faith: Faith if adjacent to another Great Wall. With two adjacent Great Wall tiles, other leaders grant the following bonuses: Qin Shi Huang (Unifier) +1 :production: Production, Kublai Khan +1 :culture: Culture, Wu Zetian +1 :science: Science, Yongle +1 :food: Food.',
  )
}
getLeader('china-kublai-khan-china').ability.description +=
  ' Receive a :techboosted: Eureka and :civicboosted: Inspiration whenever you recruit a Great Merchant or Great Admiral.'
replace(getLeader('china-wu-zetian').ability, 'Civil Service', 'Divine Right')

for (const leader of civilization('Egypt')) {
  replace(unique(leader, 'Sphinx'), '+2 :faith: Faith.', '+1 :faith: Faith. +1 :faith: Faith with Divine Right.')
}
replace(getLeader('egypt-ramses-ii').ability, '25% :culture: Culture', '20% :culture: Culture')
replace(
  getLeader('england-victoria-age-of-steam').ability,
  'to all improved Strategic Resources.',
  'to all improved Strategic Resources with Early Empire.',
)
replace(
  unique(getLeader('ethiopia-menelik-ii'), 'Rock-Hewn Church'),
  '+1 :faith: Faith for every adjacent Mountain and Hills tile.',
  '+1 :food: Food and +3 :faith: Faith. +1 :faith: Faith with Feudalism and another +1 :faith: Faith with Reformed Church.',
)

for (const leader of civilization('Germany')) {
  leader.uniqueUnits.push({
    name: 'Tiger I',
    replaces: 'Tank',
    iconUrl: '/assets/bbg/items/Tiger%20I.webp',
    description:
      'German unique Modern era unit unlocked with Combustion. Replaces the Tank. +3 :strength: Combat Strength and another +3 :strength: Combat Strength when not adjacent to another Tiger I.',
  })
}
const barbarossa = getLeader('germany-frederick-barbarossa')
replace(
  barbarossa.ability,
  'Hansa receives major adjacency bonus from Encampments. Gain the Tiger I unique unit when Combustion is researched.',
  'Hansas gain +2 :production: Production per adjacent Holy Site. Each Holy Site grants its City Center +1 :faith: Faith per visible resource on adjacent tiles, even if unworked. Policies that double adjacency bonuses do not affect this Faith.',
)
barbarossa.uniqueUnits.push({
  name: 'Teutonic Knight',
  replaces: 'Man-at-Arms',
  description:
    'Replaces the Man-at-Arms. 48 :strength: Combat Strength, +4 with Political Philosophy. +2 :strength: Combat Strength in the territory of an enemy city following your Religion. Costs 100 :production: Production and 5 :resourceiron: Iron. Same maintenance as the Man-at-Arms.',
})
getLeader('germany-ludwig-ii').ability.description +=
  ' Completing a Commercial Hub triggers a Culture Bomb. With Diplomatic Service, Wonders gain an additional +1 :culture: Culture per adjacent district.'

for (const leader of civilization('Greece')) {
  replace(unique(leader, 'Acropolis'), '+1 :culture: Culture for an adjacent City Center', '+2 :culture: Culture for an adjacent City Center')
}
replace(getLeader('inca-pachacuti').civilizationAbility, 'Industrial Era', 'Renaissance Era')
getLeader('india-gandhi').ability.description +=
  ' Each City Center gains +2 :faith: Faith for each Religion with followers in the city.'
getLeader('khmer-jayavarman-vii').ability.description +=
  ' Holy Sites gain +1 :faith: Faith adjacency from Rivers.'
const sundiata = getLeader('mali-sundiata-keita').ability
replace(sundiata, '2 slots for :greatworkwriting: Great Works', '1 slot for a :greatworkwriting: Great Work')
replace(sundiata, '+2 :culture: Culture and +4 :gold: Gold', '+1 :culture: Culture and +3 :gold: Gold')
unique(getLeader('mapuche-lautaro'), 'Chemamull').description += ' +1 :food: Food with Diplomatic Service.'
for (const leader of civilization('Maya')) {
  unique(leader, 'Observatory').description +=
    ' +1 :science: Science for each adjacent Mountain. Can be built on Jungle without removing it.'
}
getLeader('mongolia-genghis-khan').ability.description =
  'Light cavalry units and Keshigs gain +1 :strength: Combat Strength, increasing to +2 in the Medieval era and +3 in the Industrial era. They have a chance to capture defeated enemy cavalry units.'
replace(
  getLeader('netherlands-wilhelmina').ability,
  ' and +1 :culture: Culture for the sender.',
  '. Foreign civilizations that send you a Trade Route also gain +2 :culture: Culture.',
)
replace(unique(getLeader('nubia-amanitore'), 'Nubian Pyramid'), 'any flat tile or desert hill', 'flat tiles or Hills')
for (const leader of civilization('Ottomans')) {
  replace(
    unique(leader, 'Grand Bazaar'),
    '+1 :traderoute: Trade route capacity.',
    'Costs 130 :production: Production. +1 :traderoute: Trade Route capacity with Banking.',
  )
}
for (const leader of civilization('Persia')) {
  replace(unique(leader, 'Pairidaeza'), '+1 :culture: Culture with Diplomatic Service.', '+1 :production: Production with Civil Service. +1 :culture: Culture with Diplomatic Service.')
}
const robert = getLeader('scotland-robert-the-bruce')
replace(robert.ability, '+50%', '+75%')
unique(robert, 'Golf Course').description += '. +1 :food: Food and +1 :production: Production with Industrialization.'
const gilgamesh = getLeader('sumeria-gilgamesh')
gilgamesh.civilizationAbility.description = `Start with a War-Cart instead of a Warrior. ${gilgamesh.civilizationAbility.description}`
replace(gilgamesh.ability, 'within 5 tiles', 'within 8 tiles')
unique(gilgamesh, 'War-Cart').description += ' +3 :strength: Combat Strength against melee units.'
replace(getLeader('zulu-shaka').ability, '+2 :strength: base Combat Strength', '+5 :strength: Combat Strength')

getLeader('goths-theodoric').ability.description += ' Settlers gain +1 :movement: Movement within 6 tiles of a Temple.'
replace(getLeader('macedon-olympias').ability, '0.5 :science: science', '+1 :science: Science')
replace(
  unique(getLeader('taino-anacaona'), 'Macana'),
  ':strength: Base Combat Strength -5.',
  '15 :strength: Combat Strength, +4 with Political Philosophy.',
)
getLeader('teotihuacan-spearthrower-owl').ability.description +=
  ' Arrival of Strangers: Provides 3 :envoy: Envoys in the assigned City-State. Friendly units within its borders gain +5 :strength: Combat Strength. Envoys sent to City-States with an active :traderoute: Trade Route from you count double.'
  + ' Waka Outpost: +30% :production: Production toward Commercial Hub and Harbor districts in your cities within 20 tiles.'
  + ' Fall of Jaguar Paw: +30% :production: Production toward Commercial Hub, Harbor and City Center buildings in your cities within 20 tiles.'
  + ' Overseer of Kings: +2 :favor: Diplomatic Favor and +3 :influenceperturn: Influence Points per turn for each City-State you are Suzerain of.'
replace(unique(getLeader('thule-kiviuq'), "Hunter's House"), 'Foreign Trade', 'Early Empire')
