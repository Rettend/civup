import { BENCHMARK_METRICS } from '../query-types.ts'

const names = BENCHMARK_METRICS.map(name => `\`${name}\``).join(', ')

export default `# Metrics and units

\`turns\` needs \`from\`, \`to\` and a nonempty \`metrics\` array. Both endpoints count. For each player, \`columns.science[i]\` belongs to \`turns[i]\`. An absent turn has no snapshot. A null value means the snapshot cannot answer that question.

- Per turn: \`science\`, \`culture\`, \`production\`, \`food\`, \`faithIncome\` sum city yields. Food is before consumption. \`goldIncome\` is city gold less \`maintenance\`, as in the review. \`treasury\` and \`faithBalance\` are balances.
- Counts: \`cities\`, \`population\` (citizens), \`districts\` (including unfinished), \`districtsBuilt\`, \`improvements\`, \`units\` (including civilians), \`militaryStrength\` (unit combat strength scaled by health, an estimate), \`tradeRoutes\`, \`technologies\`, \`civics\`, \`technologiesBoosted\`, \`civicsBoosted\`.
- Deals: \`goldGiven\` and \`goldReceived\` are cumulative lump sums in gold. \`goldPerTurnGiven\` and \`goldPerTurnReceived\` are active rates in gold per turn.
- Cumulative HP: \`damageDealt\`, \`damageTaken\`, \`damageDealtUnits\`, \`damageDealtCities\`, \`damageTakenUnits\`, \`damageTakenCities\`, \`damageDealtOther\`, \`damageTakenOther\`.
- Cumulative counts: \`kills\`, \`unitsLost\`, \`killsOther\`, \`unitsLostOther\`, \`unitsCaptured\`, \`citiesConquered\`, \`citiesLost\`, \`pillagedImprovements\`, \`pillagedBuildings\`, \`pillagedDistricts\`. Pillage counts describe the owner’s losses.
- Older or incomplete recordings can lack entire columns. \`goldNetIncome\`, \`citiesFounded\` and \`wonders\` have no measured series in saved reviews. Use \`events\` for observed wonders.

\`benchmarks\` supports ${names}. Gold is after upkeep. Military strength is in Civ strength points. Log yields and save city sums can differ. The review keeps their comparisons separate.
`
