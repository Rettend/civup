/** Synthetic Civ logs for tests. */

const MAYHEM_HEADER = 'Game Turn, Event, Attacker, Unit, Defender, Unit, Mayhem, Current Total'

export const SYNTHETIC_MAYHEM = [
  MAYHEM_HEADER,
  '1, Declare war, 0, , 1, , 4.0, 4.0',
  '1, Combat, 0, UNIT_WARRIOR, 1, UNIT_ARCHER, 1.0, 5.0',
  '1, Death, 0, UNIT_WARRIOR, 1, UNIT_ARCHER, 1.0, 6.0',
  '1, Unit Capture, 1, UNIT_ARCHER, 0, UNIT_BUILDER, 1.0, 7.0',
  '2, District Death, 0, UNIT_WARRIOR, 1, DISTRICT_CITY_CENTER, 3.0, 10.0',
  '2, District Death, 0, UNIT_WARRIOR, 1, DISTRICT_ENCAMPMENT, 1.0, 11.0',
  '2, Improvement Pillaged, -1, , 1, IMPROVEMENT_MINE, 1.0, 12.0',
  '2, Building Pillaged, -1, , 0, BUILDING_MONUMENT, 2.0, 14.0',
  '2, District Pillaged, -1, , 1, DISTRICT_CAMPUS, 2.0, 16.0',
  '2, Death, 9, UNIT_WARRIOR, 0, UNIT_WARRIOR, 1.0, 17.0',
].join('\r\n')

export const SYNTHETIC_DEALS = [
  'Turn 1, Enacting Deal id 1000 for player 0 and 1',
  ', Enacting Deal Item ID 2, from player 0, to player 1, type Gold, subType 0 (), value type YIELD_GOLD, amount 50, duration 0',
  ', Enacting Deal Item ID 3, from player 1, to player 0, type RESOURCE_IRON, subType 0 (), value type RESOURCE_IRON, amount 5, duration 0',
  'Turn 1, Removing expired Deal Items from id 1000 for player 0 and 1',
  ', Removing expired Deal Item ID 2, from player 0, to player 1, type Gold, subType 0 (), value type YIELD_GOLD, amount 50, duration 0',
  'Turn 2, Enacting Deal id 1001 for player 1 and 0',
  ', Enacting Deal Item ID 2, from player 1, to player 0, type Gold, subType 0 (), value type YIELD_GOLD, amount 7, duration 30',
  '',
].join('\r\n')
