export default `# Example scripts

## Compare my last five games

Review one game at a time. Compare each game's owner slot with its winning slots to read the result. Compare the same checkpoints within each mode. Don't compare different modes directly. Each recurring gap counts once per game. Retry unfinished reviews shortly.

\`\`\`js
const api = tools["civup"]
const recent = await api.games({ limit: 5 })
if (recent.error) return recent
const games = [], notReady = [], counts = {}
for (const g of recent.games) {
  const r = await api.review({ game: g.id })
  if (r.error === "still_working" || r.error === "busy") {
    notReady.push({ id: g.id, name: g.name })
    continue
  }
  if (r.error) return r
  const me = r.players.find(p => p.slot === r.ownerSlot)
  const gaps = r.gaps?.filter(gap => gap.tone === "bad").slice(0, 3) ?? null
  for (const metric of new Set(gaps?.map(gap => gap.metric)))
    counts[metric] = (counts[metric] ?? 0) + 1
  games.push({
    name: g.name, date: g.date, leader: g.leader ?? me?.leader ?? null, ownerSlot: r.ownerSlot ?? g.ownerSlot,
    mode: g.mode ?? r.mode, result: g.result ?? r.result,
    checkpoints: r.checkpoints, values: me?.values ?? null, gaps
  })
}
const recurring = Object.fromEntries(Object.entries(counts).filter(([, n]) => n >= 2))
return { games, recurring, notReady, leftOut: recent.leftOut }
\`\`\`

## Why did I fall behind in this game?

Supply the saved game ID as \`game\`. Look for the earliest weakness among the biggest gaps. Check whether slower expansion or a lost city came before a drop in science or production. A gap alone can't prove the cause. If the evidence is thin, say what's missing.

\`\`\`js
const r = await tools["civup"].review({ game })
if (r.error) return r
const me = r.players.find(p => p.slot === r.ownerSlot)
const setbacks = r.gaps?.filter(g => g.tone === "bad").sort((a, b) => a.turn - b.turn)
return {
  checkpoints: r.checkpoints, values: me?.values ?? null,
  milestones: me?.milestones ?? null, setbacks: setbacks ?? null,
  captures: r.firstCaptures.filter(e => e.previousOwner === me?.slot),
  wonders: r.firstWonders, missing: r.missing
}
\`\`\`

## Check production against the median

For an Online game, reuse the mode and your player’s slot and leader from the review. Pass \`null\` for an unknown leader. The comparison then covers all leaders in the mode.

\`\`\`js
const api = tools["civup"]
const range = { from: 60, to: 60, metrics: ["production"] }
const own = await api.turns({ game, players: [slot], ...range })
if (own.error || !own.turns.length) return own
const typical = await api.benchmarks({ mode, ...(leader ? { leader } : {}), ...range })
if (typical.error) return typical
return { cityProduction: own.players[0].columns.production[0],
  comparison: typical.rows[0]?.metrics.production ?? null }
\`\`\`

## Follow wonders and captures

\`\`\`js
let cursor = 0
const timeline = []
do {
  const page = await tools["civup"].events({ game, kinds: ["wonder", "capture"], cursor })
  if (page.error) return page
  timeline.push(...page.events)
  cursor = page.next
} while (cursor != null)
return timeline
\`\`\`
`
