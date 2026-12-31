type Distribution = [mean: number, spread: number]
interface SpawnScale {
  capital: Distribution
  cities: Distribution
  total: Distribution
}

export interface SpawnWeights {
  scale: SpawnScale
  capital: number
  cities: number
  points: number
  gold: number
  faith: number
  production: number
  secondRing: number
  thirdRing: number
  housing: number
  hill: number
  chop: number
  strategic: number
  luxury: number
}

export function validSpawnWeights(data: unknown): data is SpawnWeights {
  if (!data || typeof data !== 'object') return false
  const w = data as SpawnWeights
  for (const row of [w.scale?.capital, w.scale?.cities, w.scale?.total]) {
    if (!Array.isArray(row) || row.length !== 2 || !Number.isFinite(row[0]) || !Number.isFinite(row[1]) || row[1] <= 0)
      return false
  }
  return [
    w.capital,
    w.cities,
    w.points,
    w.gold,
    w.faith,
    w.production,
    w.secondRing,
    w.thirdRing,
    w.housing,
    w.hill,
    w.chop,
    w.strategic,
    w.luxury,
  ].every(n => Number.isFinite(n) && n > 0)
}

export function landScore(w: SpawnWeights, capital: number, cities: number) {
  const { scale } = w
  const standard = (v: number, [mean, spread]: Distribution) => (v - mean) / spread
  const a = w.capital * standard(capital, scale.capital)
  const b = w.cities * standard(cities, scale.cities)
  const score = Math.max(0, Math.min(100, Math.round(50 + w.points * standard(a + b, scale.total))))
  const [offset, spread] = scale.total
  const first = (-w.points * offset) / spread + (w.points * a) / spread
  const second = (w.points * b) / spread
  const factor = Math.min(1, 50 / Math.abs(first + second))
  const x = first * factor
  const y = second * factor
  // Largest remainder, breaking ties in favor of the capital.
  const left = score - 50 - Math.floor(x) - Math.floor(y)
  const point = left === 2 || (left === 1 && x - Math.floor(x) >= y - Math.floor(y))
  const part = Math.floor(x) + Number(point)
  return { score, parts: { capital: part, cities: score - 50 - part } }
}
