import type { KeywordCurve, Tone } from '../components/viz'
import { useParams } from '@solidjs/router'
import { createSignal, For, Show } from 'solid-js'
import { formatStatistic } from '../client/StatisticsChart'
import { leaderInfo } from '../components/stats/format'
import { LeaderPortrait } from '../components/stats/Identity'
import { RankEmblem } from '../components/stats/Rank'
import { IconButton } from '../components/ui/IconButton'
import {
  AdvantageChart,
  BandChart,
  ChoiceTile,
  CivIcon,
  CohortChip,
  DeltaChip,
  KeywordPill,
  PhaseStrength,
  RefBar,
  signedText,
  SplitBar,
  StatCell,
  TurnTimeline,
} from '../components/viz'
import {
  bandOf,
  growth,
  GUIDE,
  LANES,
  LOBBY,
  PACE_ROWS,
  PACE_SCIENCE,
  POSTGAME,
  REVIEW,
  scaleLine,
  TEAMS,
  TIMELINE_KEY,
} from './fixtures-design'
import './design-gallery.css'

const SURFACES = ['kit', 'pace', 'leader-guide', 'team-comp', 'postgame', 'lobby'] as const

export function DesignGallery() {
  const params = useParams()
  const surface = () => params.surface ?? 'kit'
  return (
    <div class="dg-page" data-surface={surface()}>
      <Show when={surface() === 'kit'}>
        <KitSheet />
      </Show>
      <Show when={surface() === 'pace'}>
        <PaceSheet />
      </Show>
      <Show when={surface() === 'leader-guide'}>
        <LeaderGuideSheet />
      </Show>
      <Show when={surface() === 'team-comp'}>
        <TeamCompSheet />
      </Show>
      <Show when={surface() === 'postgame'}>
        <PostgameSheet />
      </Show>
      <Show when={surface() === 'lobby'}>
        <LobbySheet />
      </Show>
      <Show when={!SURFACES.includes(surface() as never)}>
        <KitSheet />
      </Show>
    </div>
  )
}

function Icon(props: { id: string; size?: number; label?: string }) {
  return (
    <Show when={props.id.startsWith('i-')} fallback={<CivIcon id={props.id} size={props.size} label={props.label} />}>
      <span
        class={['dg-ph', props.id]}
        style={{ 'font-size': `${props.size ?? 16}px` }}
        role="img"
        aria-label={props.label}
      />
    </Show>
  )
}

/* ── Kit ─────────────────────────────────────────────────────────────── */

function KitSheet() {
  const yields = [
    'ICON_FOOD',
    'ICON_PRODUCTION',
    'ICON_GOLD',
    'ICON_SCIENCE',
    'ICON_CULTURE',
    'ICON_FAITH',
    'ICON_TOURISM',
    'ICON_FAVOR',
    'ICON_CITIZEN',
    'ICON_CAPITAL',
    'ICON_GLORY_GOLDEN_AGE',
    'ICON_GREATPERSON',
  ]
  const art = [
    'ICON_UNIT_SETTLER_PORTRAIT',
    'ICON_UNIT_BUILDER_PORTRAIT',
    'ICON_UNIT_SCOUT',
    'ICON_UNIT_SLINGER',
    'ICON_IMPROVEMENT_FARM',
    'ICON_IMPROVEMENT_MINE',
    'ICON_IMPROVEMENT_PASTURE',
    'ICON_DISTRICT_CAMPUS',
    'ICON_DISTRICT_HOLY_SITE',
    'ICON_GOVERNMENT_AUTOCRACY',
    'ICON_GOVERNMENT_CLASSICAL_REPUBLIC',
    'ICON_BELIEF_GOD_OF_THE_SEA',
    'ICON_TECH_ASTROLOGY',
    'ICON_CIVIC_EARLY_EMPIRE',
    'ICON_BELIEF_RELIGIOUS_SETTLEMENTS',
    'ICON_RELIGION_BUDDHISM',
    'ICON_BUILDING_LIBRARY',
    'ICON_DISTRICT_HARBOR',
  ]
  return (
    <div class="dg-grid">
      <section class="dg-card dg-span-2">
        <h3>Icons</h3>
        <div class="dg-icon-row">
          <For each={yields}>{id => <CivIcon id={id} size={24} label={id} tip />}</For>
        </div>
        <div class="dg-icon-row">
          <For each={art}>{id => <CivIcon id={id} size={32} label={id} tip />}</For>
        </div>
      </section>
      <section class="dg-card">
        <h3>Delta chip</h3>
        <div class="dg-row-gap">
          <DeltaChip value={6} />
          <DeltaChip value={-4} />
          <DeltaChip value={0} />
          <DeltaChip value={-3} higherIsBetter={false} />
          <DeltaChip value={12} suffix="%" />
        </div>
        <h3>Reference bar</h3>
        <div class="dg-stack">
          <RefBar value={41} median={44} low={36} high={51} max={62} />
          <RefBar value={30} median={24} low={19} high={29} max={38} />
          <RefBar value={52} median={51} low={44} high={60} max={74} thick />
        </div>
      </section>
      <section class="dg-card">
        <h3>Stat cell</h3>
        <div class="dg-row-gap dg-wrap">
          <StatCell icon="ICON_SCIENCE" value="41" delta={-3} label="Science" />
          <StatCell icon="ICON_CULTURE" value="30" delta={6} label="Culture" />
          <StatCell icon="ICON_CAPITAL" value="6" delta={1} label="Cities" caption="T45" size="lg" />
        </div>
        <h3>Split bar</h3>
        <div class="dg-stack">
          <SplitBar left={203} right={236} icon="ICON_SCIENCE" label="Science" />
          <SplitBar left={166} right={119} icon="ICON_CULTURE" label="Culture" />
          <SplitBar left={110} right={null} icon="ICON_FAITH" label="Faith" />
        </div>
      </section>
      <section class="dg-card">
        <h3>Band chart</h3>
        <BandChart
          lines={[{ points: PACE_SCIENCE.you, tone: 'you', label: 'You' }]}
          band={PACE_SCIENCE.band}
          height={110}
          axis
          to={60}
          label="Science"
          markers={[
            { turn: 22, icon: 'ICON_DISTRICT_CAMPUS', label: 'Campus' },
            { turn: 31, icon: 'ICON_GOVERNMENT_AUTOCRACY', label: 'Autocracy' },
          ]}
        />
      </section>
      <section class="dg-card">
        <h3>Team advantage</h3>
        <AdvantageChart points={POSTGAME.advantage} height={110} label="Score difference" />
      </section>
      <section class="dg-card">
        <h3>Keywords</h3>
        <div class="dg-row-gap dg-wrap">
          <KeywordPill
            icon="ICON_UNIT_SETTLER_PORTRAIT"
            label="Fast expansion"
            tone="good"
            fact="6 cities by turn 45. Typical is 5."
          />
          <KeywordPill
            icon="ICON_PRODUCTION"
            label="Low production T40–60"
            tone="bad"
            fact="38 per turn at turn 50. Typical is 52."
            curve={lowProductionCurve()}
          />
          <KeywordPill icon="i-ph:trend-up-duotone" label="Late bloomer" tone="even" />
        </div>
        <h3>Phase strength</h3>
        <PhaseStrength phases={GUIDE.phases} />
      </section>
      <section class="dg-card">
        <h3>Turn timeline</h3>
        <TurnTimeline
          items={POSTGAME.timings}
          lanes={[LANES.expansion, LANES.districts, LANES.government, LANES.religion]}
          to={70}
          spacing={0.05}
          legend={TIMELINE_KEY}
          label="Timings"
        />
      </section>
      <section class="dg-card">
        <h3>Choice tile and cohort</h3>
        <div class="dg-choices">
          <For each={GUIDE.openers[0]!.choices}>
            {(choice, index) => <ChoiceTile {...choice} top={index() === 0} />}
          </For>
        </div>
        <CohortChip
          leaderId="england-eleanor-of-aquitaine-england"
          tier="tier3"
          rankLabel="Gladiator"
          mode="Duel"
          games={34}
        />
      </section>
    </div>
  )
}

function lowProductionCurve() {
  const band = bandOf(41, 120, 80, 1, 2)
  const you = scaleLine(growth(42, 120, 80, 1, 1), turn => (turn < 38 ? 1.02 : turn < 62 ? 0.74 : 0.9))
  return {
    lines: [{ points: you, tone: 'you' as const, label: 'You' }],
    band,
    highlight: { from: 40, to: 60, tone: 'bad' as const },
  }
}

/* ── Live pace ───────────────────────────────────────────────────────── */

function PaceSheet() {
  return (
    <div class="dg-pace-layout">
      <div class="dg-stack-lg">
        <PaceCard expanded="science" />
        <PaceCard early />
      </div>
      <div class="dg-stack-lg">
        <div class="dg-overlay-stage">
          <PaceOverlay />
        </div>
        <section class="dg-card dg-pace-card">
          <PaceHeader turn={null} />
          <div class="dg-pace-empty">
            <span class="i-ph:file-x-duotone" aria-hidden="true" />
            <span>Turn on game logs in Settings</span>
          </div>
        </section>
      </div>
    </div>
  )
}

function PaceHeader(props: { turn: number | null; games?: number }) {
  const ahead = () => PACE_ROWS.filter(row => row.you > row.p50).length
  const behind = () => PACE_ROWS.filter(row => row.you < row.p50).length
  return (
    <header class="dg-pace-head">
      <Show
        when={props.turn != null}
        fallback={
          <span class="dg-pace-turn" data-empty>
            T–
          </span>
        }
      >
        <span class="dg-pace-turn cu-num">T{props.turn}</span>
      </Show>
      <Show when={props.turn != null}>
        <CohortChip
          leaderId="england-eleanor-of-aquitaine-england"
          tier="tier3"
          rankLabel="Gladiator"
          mode="Duel"
          games={props.games ?? 34}
        />
        <span class="dg-tally">
          <span data-tone="good">
            <span class="i-ph:caret-up-fill" aria-hidden="true" />
            {ahead()}
          </span>
          <span data-tone="bad">
            <span class="i-ph:caret-down-fill" aria-hidden="true" />
            {behind()}
          </span>
        </span>
      </Show>
      <IconButton label="Open overlay" side="left">
        <span class="i-ph:picture-in-picture" aria-hidden="true" />
      </IconButton>
    </header>
  )
}

function PaceCard(props: { expanded?: string; early?: boolean }) {
  const rows = () =>
    props.early
      ? PACE_ROWS.map(row => ({
          ...row,
          you: Math.max(0, Math.round(row.you / 9)),
          p25: row.p25 / 10,
          p50: Math.round(row.p50 / 9),
          p75: row.p75 / 8,
          max: row.max / 8,
        }))
      : PACE_ROWS
  return (
    <section class="dg-card dg-pace-card">
      <PaceHeader turn={props.early ? 4 : 45} games={props.early ? 12 : 34} />
      <div class="dg-pace-rows" role="table">
        <For each={rows()}>
          {row => (
            <>
              <div class="dg-pace-row" role="row" data-open={props.expanded === row.metric || undefined}>
                <CivIcon id={row.icon} size={20} label={row.label} tip />
                <span class="dg-pace-value cu-num">{formatStatistic(row.you)}</span>
                <RefBar value={row.you} median={row.p50} low={row.p25} high={row.p75} max={row.max} />
                <span class="dg-pace-median cu-num">{formatStatistic(row.p50)}</span>
                <DeltaChip value={Math.round((row.you - row.p50) * 10) / 10} even={0.4} />
              </div>
              <Show when={props.expanded === row.metric}>
                <div class="dg-pace-curve">
                  <BandChart
                    lines={[{ points: PACE_SCIENCE.you, tone: 'you', label: 'You' }]}
                    band={PACE_SCIENCE.band}
                    height={84}
                    to={60}
                    axis
                    ticks={6}
                    label="Science per turn against the cohort"
                    markers={[
                      { turn: 22, icon: 'ICON_DISTRICT_CAMPUS', label: 'Campus' },
                      { turn: 31, icon: 'ICON_GOVERNMENT_AUTOCRACY', label: 'Autocracy' },
                    ]}
                  />
                </div>
              </Show>
            </>
          )}
        </For>
      </div>
    </section>
  )
}

function PaceOverlay() {
  return (
    <section class="dg-overlay" aria-label="Pace">
      <header class="dg-overlay-head">
        <span class="dg-pace-turn cu-num">T45</span>
        <LeaderPortrait leaderId="england-eleanor-of-aquitaine-england" size={20} plain />
        <RankEmblem tier="tier3" label="Gladiator" size={14} />
        <span class="dg-overlay-n cu-num">
          <span class="i-ph:users-three-duotone" aria-hidden="true" />
          34
        </span>
        <span class="dg-overlay-close i-ph:x" role="button" aria-label="Close" tabindex="0" />
      </header>
      <div class="dg-overlay-grid">
        <For each={PACE_ROWS}>
          {row => (
            <div class="dg-overlay-cell">
              <div class="dg-overlay-line">
                <CivIcon id={row.icon} size={18} label={row.label} />
                <span class="cu-num dg-overlay-value">{formatStatistic(row.you)}</span>
                <DeltaChip value={Math.round((row.you - row.p50) * 10) / 10} even={0.4} />
              </div>
              <RefBar value={row.you} median={row.p50} low={row.p25} high={row.p75} max={row.max} />
            </div>
          )}
        </For>
      </div>
    </section>
  )
}

/* ── Leader guide ────────────────────────────────────────────────────── */

function LeaderGuideSheet() {
  const [turn, setTurn] = createSignal(60)
  const people = [
    { leaderId: GUIDE.leaderId, label: 'You', team: 1 },
    { leaderId: 'greece-pericles', label: 'Teammate', team: 1 },
    { leaderId: 'aztec-montezuma', label: 'Opponent', team: 2 },
  ]
  return (
    <div class="dg-guide-layout">
      <section class="dg-card dg-guide">
        <nav class="dg-guide-people" aria-label="Leaders in this match">
          <For each={people}>
            {(person, index) => (
              <button
                class="dg-guide-person"
                data-team={person.team}
                aria-pressed={index() === 0 ? 'true' : 'false'}
                aria-label={person.label}
              >
                <LeaderPortrait leaderId={person.leaderId} size={32} plain />
              </button>
            )}
          </For>
        </nav>
        <header class="dg-guide-head">
          <LeaderPortrait leaderId={GUIDE.leaderId} size={64} plain />
          <div class="dg-guide-name">
            <strong>Gitarja</strong>
            <span>Indonesia</span>
          </div>
          <div class="dg-guide-figures">
            <div class="dg-figure">
              <span class="dg-figure-label">Win rate</span>
              <span class="dg-figure-line">
                <span class="dg-figure-value cu-num">56%</span>
                <DeltaChip value={6} suffix="%" />
              </span>
              <RefBar value={56.3} median={50} max={100} />
            </div>
            <div class="dg-figure">
              <span class="dg-figure-label">Pick rate</span>
              <span class="dg-figure-line">
                <span class="dg-figure-value cu-num">30%</span>
              </span>
              <RefBar value={30} median={12} max={60} tone="even" />
            </div>
            <div class="dg-figure">
              <span class="dg-figure-label">Games</span>
              <span class="dg-figure-line">
                <span class="dg-figure-value cu-num">48</span>
              </span>
              <CohortChip tier="tier3" rankLabel="Gladiator" mode="Squad" games={48} />
            </div>
          </div>
        </header>

        <div class="dg-guide-openers">
          <For each={GUIDE.openers}>
            {group => (
              <div class="dg-opener">
                <span class="dg-section-label">{group.label}</span>
                <div class="dg-choices">
                  <For each={group.choices}>
                    {(choice, index) => <ChoiceTile {...choice} top={index() === 0} round={group.round} />}
                  </For>
                </div>
              </div>
            )}
          </For>
          <div class="dg-opener">
            <span class="dg-section-label">Build</span>
            <div class="dg-choices">
              <For each={GUIDE.builds}>{(build, index) => <ChoiceTile {...build} top={index() === 0} />}</For>
            </div>
          </div>
          <div class="dg-opener">
            <span class="dg-section-label">Strength</span>
            <PhaseStrength phases={GUIDE.phases} />
          </div>
        </div>

        <div class="dg-guide-targets-head">
          <span class="dg-section-label">Targets</span>
          <div class="dg-segmented" role="group" aria-label="Turn">
            <For each={[40, 60, 80]}>
              {value => (
                <button aria-pressed={turn() === value ? 'true' : 'false'} onClick={() => setTurn(value)}>
                  T{value}
                </button>
              )}
            </For>
          </div>
        </div>
        <div class="dg-targets">
          <For each={GUIDE.targets}>
            {(target, index) => {
              const band = bandOf(60 + index(), target.scale, 80, 10, 2, target.shape ?? 1.7)
              const at = () => band.find(point => point.turn >= turn()) ?? band.at(-1)!
              return (
                <div class="dg-target">
                  <div class="dg-target-line">
                    <CivIcon id={target.icon} size={18} label={target.label} tip />
                    <span class="cu-num dg-target-value">{formatStatistic(Math.round(at().p50 * 10) / 10)}</span>
                  </div>
                  <BandChart
                    lines={[]}
                    band={band}
                    height={34}
                    from={10}
                    to={80}
                    cursor={turn()}
                    label={`${target.label} by turn`}
                  />
                  <span class="dg-target-range cu-num">
                    {formatStatistic(Math.round(at().p25))}–{formatStatistic(Math.round(at().p75))}
                  </span>
                </div>
              )
            }}
          </For>
        </div>

        <span class="dg-section-label">Timings</span>
        <TurnTimeline
          items={GUIDE.timings}
          lanes={[LANES.expansion, LANES.districts, LANES.government, LANES.religion]}
          to={50}
          spacing={0.05}
          label="Typical timings"
        />
      </section>
    </div>
  )
}

/* ── Team composition ────────────────────────────────────────────────── */

function TeamCompSheet() {
  return (
    <div class="dg-teamcomp-layout">
      <aside class="dg-sidepanel" aria-label="Team composition">
        <TeamComposition layout="panel" teamTwo={TEAMS.two} />
      </aside>
      <div class="dg-modal-stage">
        <div class="dg-modal" role="dialog" aria-label="Team composition">
          <header class="dg-modal-head">
            <h2>Team composition</h2>
            <IconButton label="Close" side="left">
              <span class="i-ph:x" aria-hidden="true" />
            </IconButton>
          </header>
          <TeamComposition layout="modal" teamTwo={TEAMS.twoFull} />
        </div>
      </div>
    </div>
  )
}

function TeamSeats(props: {
  seats: { leaderId: string | null; player: string }[]
  team: 1 | 2
  tags: { icon: string; label: string; tone: string }[]
  align?: 'end'
}) {
  return (
    <div class="dg-team" data-team={props.team} data-align={props.align}>
      <div class="dg-team-seats">
        <For each={props.seats}>
          {seat => (
            <div class="dg-seat">
              <Show
                when={seat.leaderId}
                fallback={<span class="dg-seat-empty" aria-label={`${seat.player}, no leader yet`} />}
              >
                <LeaderPortrait leaderId={seat.leaderId} size={48} plain />
              </Show>
              <span class="dg-seat-leader">{leaderInfo(seat.leaderId)?.name ?? ''}</span>
              <span class="dg-seat-name">{seat.player}</span>
            </div>
          )}
        </For>
      </div>
      <div class="cu-kws dg-team-tags">
        <For each={props.tags}>{tag => <KeywordPill icon={tag.icon} label={tag.label} tone={tag.tone as Tone} />}</For>
      </div>
    </div>
  )
}

function TeamComposition(props: { layout: 'panel' | 'modal'; teamTwo: { leaderId: string | null; player: string }[] }) {
  const [turn, setTurn] = createSignal(80)
  const complete = () => props.teamTwo.every(seat => seat.leaderId)
  const yields = () => TEAMS.yields[turn()]!
  const bars = () => (
    <div class="dg-team-bars">
      <div class="dg-team-bars-head">
        <div class="dg-segmented" role="group" aria-label="Turn">
          <For each={[50, 80]}>
            {value => (
              <button aria-pressed={turn() === value ? 'true' : 'false'} onClick={() => setTurn(value)}>
                T{value}
              </button>
            )}
          </For>
        </div>
      </div>
      <For each={yields()}>
        {([icon, label, left, right]) => (
          <SplitBar left={left} right={complete() ? right : Math.round(right * 0.5)} icon={icon} label={label} />
        )}
      </For>
    </div>
  )
  return (
    <div class="dg-teamcomp" data-layout={props.layout}>
      <TeamSeats seats={TEAMS.one} team={1} tags={TEAMS.tagsOne} />
      <Show
        when={props.layout === 'modal'}
        fallback={
          <>
            <TeamSeats seats={props.teamTwo} team={2} tags={complete() ? TEAMS.tagsTwo : TEAMS.tagsTwo.slice(0, 1)} />
            {bars()}
          </>
        }
      >
        {bars()}
        <TeamSeats seats={props.teamTwo} team={2} tags={TEAMS.tagsTwo} align="end" />
      </Show>
    </div>
  )
}

/* ── Post-game ───────────────────────────────────────────────────────── */

const METRICS = [
  { key: 'score', icon: 'i-ph:star-four-duotone', label: 'Score' },
  { key: 'science', icon: 'ICON_SCIENCE', label: 'Science' },
  { key: 'culture', icon: 'ICON_CULTURE', label: 'Culture' },
  { key: 'production', icon: 'ICON_PRODUCTION', label: 'Production' },
  { key: 'gold', icon: 'ICON_GOLD', label: 'Gold' },
]

interface PgKeyword {
  id: string
  icon: string
  label: string
  tone: 'good' | 'bad'
  you: number
  typical: number
  max: number
  curve?: KeywordCurve
  timing?: (typeof REVIEW.timings)[number]
}

const PG_KEYWORDS: PgKeyword[] = [
  {
    id: 'gold',
    icon: 'ICON_GOLD',
    label: 'High gold',
    tone: 'good',
    you: 105,
    typical: 77,
    max: 130,
    curve: reviewCurve(REVIEW.charts[4]!, [60, 95], 'good'),
  },
  {
    id: 'builder',
    icon: 'ICON_UNIT_BUILDER_PORTRAIT',
    label: 'Early builder',
    tone: 'good',
    you: 14,
    typical: 17,
    max: 30,
    timing: REVIEW.timings[1],
  },
  ...REVIEW.findings.slice(0, 3).map((finding, index) => ({
    id: `f${index}`,
    icon: finding.icon,
    label: `${finding.label} ${finding.turn}`,
    tone: 'bad' as const,
    you: finding.you,
    typical: finding.typical,
    max: finding.max,
    curve: findingCurve(finding),
  })),
]

function PostgameSheet() {
  const [metric, setMetric] = createSignal('score')
  const [selected, setSelected] = createSignal<string | null>('f2')
  const keyword = () => PG_KEYWORDS.find(entry => entry.id === selected())
  const you = POSTGAME.players[0]!
  const max = (key: 'science' | 'culture' | 'production') => Math.max(...POSTGAME.players.map(player => player[key]))
  const team = (n: number) => POSTGAME.players.filter(player => player.team === n)
  const total = (n: number, key: 'science' | 'culture' | 'production' | 'cities') =>
    team(n).reduce((sum, player) => sum + player[key], 0)
  return (
    <div class="dg-postgame">
      <header class="dg-pg-head" data-result="win">
        <LeaderPortrait leaderId={you.leaderId} size={64} plain />
        <div class="dg-pg-title">
          <span class="dg-pg-result">Victory</span>
          <span class="dg-pg-meta cu-num">
            <CivIcon id="ICON_TURN" size={14} />
            <span>95</span> <span>4v4</span> <img class="dg-map" src="/assets/maps/Map_Pangaea.webp" alt="" />
            Pangaea
          </span>
        </div>
        <div class="dg-pg-rp cu-num">
          +18<small>RP</small>
        </div>
        <div class="cu-kws dg-pg-keywords">
          <For each={PG_KEYWORDS}>
            {keyword => (
              <KeywordPill
                icon={keyword.icon}
                label={keyword.label}
                tone={keyword.tone}
                selected={selected() === keyword.id}
                onSelect={() => setSelected(current => (current === keyword.id ? null : keyword.id))}
              />
            )}
          </For>
        </div>
      </header>

      <Show when={keyword()}>
        {entry => (
          <section class="dg-card dg-pg-detail" aria-label={entry().label}>
            <div class="dg-pg-detail-figures">
              <span class="dg-pg-detail-title" data-tone={entry().tone}>
                <CivIcon id={entry().icon} size={28} />
                <strong>{entry().label}</strong>
              </span>
              <Show when={!entry().timing}>
                <span class="dg-figure-line">
                  <span class="dg-figure-value cu-num">{formatStatistic(entry().you)}</span>
                  <DeltaChip value={Math.round((entry().you - entry().typical) * 10) / 10} />
                </span>
                <RefBar value={entry().you} median={entry().typical} max={entry().max} thick />
                <span class="dg-pg-detail-typical cu-num">
                  <i aria-hidden="true" />
                  {TIMELINE_KEY.typical} {formatStatistic(entry().typical)}
                </span>
              </Show>
            </div>
            <Show
              when={entry().curve}
              fallback={<TurnTimeline items={[entry().timing!]} to={40} legend={TIMELINE_KEY} label={entry().label} />}
            >
              {curve => <BandChart {...curve()} height={110} axis ticks={6} label={entry().label} />}
            </Show>
          </section>
        )}
      </Show>

      <div class="dg-pg-review">
        <For each={REVIEW.charts}>
          {chart => (
            <section class="dg-card dg-review-chart">
              <StatCell
                icon={chart.icon}
                value={formatStatistic(chart.value)}
                delta={chart.delta}
                label={chart.label}
                size="sm"
              />
              <BandChart
                lines={[
                  {
                    points: scaleLine(
                      growth(chart.seed, chart.scale, REVIEW.lastTurn, 1, 1, chart.shape ?? 1.7),
                      chart.factor,
                    ),
                    tone: 'you',
                    label: 'You',
                  },
                ]}
                band={bandOf(chart.seed + 1, chart.scale, REVIEW.lastTurn, 1, 2, chart.shape ?? 1.7)}
                height={64}
                cursor={60}
                ticks={3}
                label={`${chart.label} against Cyrus players`}
              />
            </section>
          )}
        </For>
      </div>

      <section class="dg-card">
        <div class="dg-card-head">
          <h3>Timings</h3>
          <CohortChip leaderId="persia-cyrus" tier="tier3" rankLabel="Gladiator" mode="FFA" games={212} />
        </div>
        <TurnTimeline
          items={REVIEW.timings}
          lanes={[LANES.expansion, LANES.districts, LANES.science, LANES.government]}
          to={90}
          spacing={0.022}
          legend={TIMELINE_KEY}
          label="Your timings against typical turns"
        />
      </section>

      <div class="dg-pg-top">
        <section class="dg-card">
          <div class="dg-card-head">
            <h3>Team lead</h3>
            <div class="dg-segmented" role="group" aria-label="Statistic">
              <For each={METRICS}>
                {entry => (
                  <button
                    aria-pressed={metric() === entry.key ? 'true' : 'false'}
                    aria-label={entry.label}
                    onClick={() => setMetric(entry.key)}
                  >
                    <Icon id={entry.icon} size={16} />
                  </button>
                )}
              </For>
            </div>
          </div>
          <AdvantageChart
            points={POSTGAME.advantage}
            height={120}
            label="Team score difference"
            markers={[
              { turn: 52, icon: 'ICON_GLORY_GOLDEN_AGE', label: 'Golden age' },
              { turn: 88, icon: 'ICON_STRENGTH', label: 'City captured' },
            ]}
          />
        </section>
        <section class="dg-card">
          <div class="dg-card-head">
            <h3>Team totals</h3>
          </div>
          <div class="dg-stack">
            <SplitBar left={total(1, 'science')} right={total(2, 'science')} icon="ICON_SCIENCE" label="Science" />
            <SplitBar left={total(1, 'culture')} right={total(2, 'culture')} icon="ICON_CULTURE" label="Culture" />
            <SplitBar
              left={total(1, 'production')}
              right={total(2, 'production')}
              icon="ICON_PRODUCTION"
              label="Production"
            />
            <SplitBar left={total(1, 'cities')} right={total(2, 'cities')} icon="ICON_CAPITAL" label="Cities" />
          </div>
        </section>
      </div>

      <section class="dg-card dg-board">
        <For each={[1, 2]}>
          {n => (
            <div class="dg-board-team" data-team={n}>
              <div class="dg-board-row dg-board-header">
                <span class="dg-board-teamname" data-result={n === 1 ? 'win' : 'loss'}>
                  {n === 1 ? 'Victory' : 'Defeat'}
                </span>
                <span />
                <span class="dg-board-col">
                  <CivIcon id="ICON_CAPITAL" size={16} label="Cities" tip />
                </span>
                <span class="dg-board-col">
                  <CivIcon id="ICON_SCIENCE" size={16} label="Science per turn" tip />
                </span>
                <span class="dg-board-col">
                  <CivIcon id="ICON_CULTURE" size={16} label="Culture per turn" tip />
                </span>
                <span class="dg-board-col">
                  <CivIcon id="ICON_PRODUCTION" size={16} label="Production per turn" tip />
                </span>
                <span />
                <span class="dg-board-col">RP</span>
              </div>
              <For each={team(n)}>
                {player => (
                  <div class="dg-board-row" data-you={player.you || undefined} data-result={n === 1 ? 'win' : 'loss'}>
                    <span class="dg-board-who">
                      <LeaderPortrait leaderId={player.leaderId} size={32} plain />
                      <span class="dg-board-name">{player.name}</span>
                      <RankEmblem tier={player.tier} size={14} />
                    </span>
                    <span class="dg-board-build">
                      <For each={player.build}>{id => <CivIcon id={id} size={22} label={id} tip />}</For>
                    </span>
                    <span class="dg-board-num cu-num">{player.cities}</span>
                    <NumBar value={player.science} max={max('science')} />
                    <NumBar value={player.culture} max={max('culture')} />
                    <NumBar value={player.production} max={max('production')} />
                    <span class="cu-kws">
                      <For each={player.keywords}>
                        {([icon, label, tone]) => <KeywordPill icon={icon!} label={label!} tone={tone as Tone} />}
                      </For>
                    </span>
                    <span class="dg-board-rp cu-num" data-tone={player.rp > 0 ? 'good' : 'bad'}>
                      {signedText(player.rp)}
                    </span>
                  </div>
                )}
              </For>
            </div>
          )}
        </For>
      </section>
    </div>
  )
}

function reviewCurve(chart: (typeof REVIEW.charts)[number], range: [number, number], tone: 'good' | 'bad') {
  return {
    lines: [
      {
        points: scaleLine(growth(chart.seed, chart.scale, REVIEW.lastTurn, 1, 1, chart.shape ?? 1.7), chart.factor),
        tone: 'you' as const,
        label: 'You',
      },
    ],
    band: bandOf(chart.seed + 1, chart.scale, REVIEW.lastTurn, 1, 2, chart.shape ?? 1.7),
    highlight: { from: range[0], to: range[1], tone },
  }
}

function findingCurve(finding: (typeof REVIEW.findings)[number]) {
  return {
    lines: [
      {
        points: scaleLine(growth(finding.seed, finding.scale, 60, 1, 1, finding.shape ?? 1.7), finding.factor),
        tone: 'you' as const,
        label: 'You',
      },
    ],
    band: bandOf(finding.seed + 1, finding.scale, 60, 1, 2, finding.shape ?? 1.7),
    highlight: { from: finding.highlight[0]!, to: finding.highlight[1]!, tone: 'bad' as const },
  }
}

function NumBar(props: { value: number; max: number }) {
  return (
    <span class="dg-numbar">
      <span class="cu-num">{formatStatistic(props.value)}</span>
      <span class="dg-numbar-track" aria-hidden="true">
        <span style={{ width: `${(props.value / props.max) * 100}%` }} />
      </span>
    </span>
  )
}

/* ── Civ lobby ───────────────────────────────────────────────────────── */

const SEAT_STATUS: Record<string, { icon: string; label: string; tone: Tone }> = {
  matched: { icon: 'i-ph:check-circle-fill', label: 'Ready', tone: 'good' },
  missing: { icon: 'i-ph:user-circle-dashed', label: 'Not in the lobby', tone: 'bad' },
  leader: { icon: 'i-ph:arrows-left-right', label: 'Wrong leader', tone: 'bad' },
  team: { icon: 'i-ph:flag-banner-duotone', label: 'Wrong team', tone: 'bad' },
  position: { icon: 'i-ph:arrows-down-up', label: 'Wrong slot', tone: 'bad' },
}

function LobbySheet() {
  const ready = () => LOBBY.seats.filter(seat => seat.status === 'matched').length
  return (
    <div class="dg-lobby-layout">
      <section class="dg-card dg-lobby">
        <header class="dg-card-head">
          <h3>Civ lobby</h3>
          <span class="dg-lobby-count cu-num" data-tone={ready() === LOBBY.seats.length ? 'good' : 'bad'}>
            <span class="i-ph:check-circle-fill" aria-hidden="true" />
            {ready()}/{LOBBY.seats.length}
          </span>
          <span class="dg-lobby-link">
            <span class="i-ph:link-simple-bold" aria-hidden="true" />
            Linked
          </span>
          <span class="dg-spacer" />
          <IconButton label="Refresh" side="left">
            <span class="i-ph:arrow-clockwise" aria-hidden="true" />
          </IconButton>
          <button class="dg-primary">Apply</button>
        </header>
        <div class="dg-lobby-seats">
          <For each={LOBBY.seats}>
            {seat => {
              const status = SEAT_STATUS[seat.status]!
              return (
                <div class="dg-lobby-seat" data-team={seat.team + 1} data-status={seat.status}>
                  <span class="dg-lobby-slot cu-num">{seat.slot}</span>
                  <LeaderPortrait leaderId={seat.leaderId} size={32} plain />
                  <span class="dg-lobby-who">
                    <strong>{seat.player}</strong>
                  </span>
                  <span class="dg-lobby-status" data-tone={status.tone}>
                    <Show when={seat.status === 'leader' && seat.actual}>
                      <LeaderPortrait leaderId={seat.actual!} size={20} plain />
                    </Show>
                    <span class={status.icon} aria-hidden="true" />
                    <Show when={seat.status !== 'matched'}>
                      <span>{status.label}</span>
                    </Show>
                  </span>
                  <span class="dg-lobby-pick">
                    <span class="cu-num">Slot {seat.slot}</span>
                    <span class="i-ph:caret-down" aria-hidden="true" />
                  </span>
                </div>
              )
            }}
          </For>
        </div>
        <div class="dg-lobby-diffs">
          <For each={LOBBY.differences}>
            {diff => (
              <div class="dg-lobby-diff" data-manual={diff.manual || undefined}>
                <Show
                  when={diff.icon.startsWith('/assets/maps')}
                  fallback={<Icon id={diff.icon} size={20} label={diff.label} />}
                >
                  <img class="dg-map-thumb" src={diff.icon} alt="" />
                </Show>
                <span class="dg-lobby-diff-text">
                  <span>{diff.label}</span>
                  <strong>{diff.value}</strong>
                </span>
                <Show when={diff.manual}>
                  <span class="dg-lobby-manual i-ph:hand-pointing-duotone" role="img" aria-label="Set in Civ" />
                </Show>
              </div>
            )}
          </For>
        </div>
      </section>
    </div>
  )
}
