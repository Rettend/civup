import type { DocsAnswer, RequestFor } from './query-types.ts'
import comparing from './ai-docs/comparing-games.ts'
import scripts from './ai-docs/example-scripts.ts'
import limits from './ai-docs/limits.ts'
import metrics from './ai-docs/metrics.ts'
import start from './ai-docs/start-here.ts'
import { check, page } from './query-page.ts'

const common = new Set(
  'a an and are as at be by can could did do does for from had has have how i in into is it me my of on or our should that the their there these this to was were what when where which who why will with would you your'.split(
    ' ',
  ),
)
function singular(word: string) {
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.endsWith('ches')) return word.slice(0, -2)
  return word.length > 3 && !word.endsWith('ss') ? word.replace(/s$/, '') : word
}

function words(text: string) {
  const tokens =
    text
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  return new Set(tokens.filter(word => !common.has(word)).map(singular))
}

const topics = Object.entries({
  'start-here': start,
  metrics,
  'comparing-games': comparing,
  limits,
  'example-scripts': scripts,
}).map(([topic, text]) => {
  const tokens = words(`${topic} ${text}`)
  // A caller may have lowercased a metric such as goldIncome.
  for (const word of text.match(/[a-z]+(?:[A-Z][a-z]+)+/g) ?? []) tokens.add(singular(word.toLowerCase()))
  return { topic, text, tokens }
})
const index = topics.map(p => p.topic).join(', ')
export function docs(input: RequestFor<'docs'>['input']): DocsAnswer {
  check(typeof input.query === 'string' && input.query.length <= 256)
  const search = [...words(input.query)]
  const matches = topics
    .map(({ topic, text, tokens }) => ({ topic, text, score: search.filter(word => tokens.has(word)).length }))
    .filter(p => p.score > 0 || !input.query.trim())
    .sort((a, b) => b.score - a.score)
    .map(({ topic, text }) => ({ topic, text }))
  if (!matches.length || !input.query.trim()) {
    const home = { topic: 'start-here', text: `${start}\nTopics: ${index}.\n` }
    if (matches.length) matches[0] = home
    else matches.push(home)
  }
  return page(matches, input, (pages, next) => ({ pages, next }))
}
