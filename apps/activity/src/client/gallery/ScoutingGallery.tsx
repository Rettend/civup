import type { LobbySnapshot, RankedRoleOptionSnapshot } from '../stores'
import type { DraftSeat, MapVoteSnapshot } from '@civup/game'
import { useParams } from '@solidjs/router'
import { onSettled, Show, untrack } from 'solid-js'
import {
  createDefaultGameSettingsAgreement,
  createDraft,
  default1v1,
  default2v2,
  default4v4,
  defaultFfa,
  defaultPlayerCount,
  EMPTY_MAP_VOTE_SNAPSHOT,
  getDraftFormat,
  getLeaders,
  isGameMode,
  maxPlayerCount,
  normalizeMapVoteSelection,
  resolveMapVoteWinner,
} from '@civup/game'
import { PUBLIC_RATING_FORMULA_VERSION } from '@civup/rating'
import { chooseMotion, motionPreference } from '../client/preferences'
import { ScoutingProvider } from '../client/ScoutingProvider'
import { DraftView } from '../components/draft'
import { ScoutingPlayersPanel } from '../components/stats/Scouting'
import { DraftSetupPage } from '../pages/draft-setup'
import { setLobbyModChecks, setLobbyReady } from '../stores/connection-store'
import { initDraft, resetDraft, setOptimisticSeatPick } from '../stores/draft-store'
import { setGridOpen } from '../stores/ui-store'
import { setAuthenticatedUser } from '../stores/user-store'
import { FFA_PLAYERS, fixtureScouting, SQUAD_PLAYERS } from './fixtures-scouting'
import '../client/match-workspace.css'

const ROSTERS = {
  squad: { mode: '4v4', ladder: 'squad', players: SQUAD_PLAYERS },
  duo: {
    mode: '2v2',
    ladder: 'duo',
    players: [SQUAD_PLAYERS[0]!, SQUAD_PLAYERS[4]!, SQUAD_PLAYERS[1]!, SQUAD_PLAYERS[5]!],
  },
  ffa: { mode: 'ffa', ladder: 'ffa', players: FFA_PLAYERS },
  duel: { mode: '1v1', ladder: 'duel', players: FFA_PLAYERS.slice(0, 2) },
} as const

type RosterName = keyof typeof ROSTERS
const rosterOf = (name: string | undefined) => ROSTERS[(name as RosterName) in ROSTERS ? (name as RosterName) : 'squad']

export function lobbyFor(name: string | undefined, loading: boolean): LobbySnapshot {
  const roster = rosterOf(name)
  // One open seat in the team lobby, so empty seats show next to scouted ones.
  const entries = roster.players.map((player, index) =>
    roster.mode === '4v4' && index === roster.players.length - 1
      ? null
      : { playerId: player.playerId, displayName: player.displayName, avatarUrl: player.avatarUrl },
  )
  return {
    id: `gallery-${name}${loading ? '-loading' : ''}`,
    revision: 1,
    mode: roster.mode,
    hostId: roster.players[0]!.playerId,
    status: 'open',
    steamLobbyLink: null,
    minRole: null,
    maxRole: null,
    memberPlayerIds: entries.flatMap(entry => (entry ? [entry.playerId] : [])),
    entries,
    minPlayers: 2,
    targetSize: roster.players.length,
    draftConfig: {
      banTimerSeconds: 60,
      pickTimerSeconds: 90,
      leaderPoolSize: null,
      leaderDataVersion: 'live',
      mapVoteEnabled: true,
      blindBans: true,
      blindPicks: false,
      simultaneousPick: false,
      redDeath: false,
      permanentAlly: false,
      dealOptionsSize: null,
      civBlitz: false,
      civBlitzOptionCount: 4,
      civBlitzExcludeBbgExpanded: true,
      randomDraft: false,
      hiddenDraft: false,
      duplicateFactions: false,
    },
    serverDefaults: { banTimerSeconds: 60, pickTimerSeconds: 90 },
  }
}

/**
 * A draft partway through its picks: the first few seats have leaders. `turn=mine` seats the viewer on the next pick,
 * `turn=picked` shows the viewer's own pick before the server confirms it, and `confirm` confirms it shortly after.
 */
function startDraft(name: string | undefined, search: URLSearchParams) {
  const roster = rosterOf(name)
  const phase = search.get('phase')
  const complete = phase === 'complete' || phase === 'reported'
  const voting = phase === 'map-vote' || phase === 'map-reveal'
  const cancelled = phase === 'cancelled'
  const picking = !phase || phase === 'pick'
  const ownTurn = search.get('turn') === 'mine'
  const ownPick = search.get('turn') === 'picked' && roster.mode === '4v4'
  const banCount = Number(search.get('bans')) || undefined
  const previewBans = phase === 'ban' && banCount != null
  const players =
    banCount && roster.mode === '4v4'
      ? roster.players.slice(0, 4).flatMap((player, index) => [player, roster.players[index + 4]!])
      : roster.players
  const seats: DraftSeat[] = players.map(player => ({
    playerId: player.playerId,
    displayName: player.displayName,
    avatarUrl: player.avatarUrl,
    team: player.team ?? undefined,
  }))
  const leaders = getLeaders('live').map(leader => leader.id)
  const format = search.has('visible')
    ? getDraftFormat(roster.mode, { blindBans: false, seatCount: seats.length })
    : { '1v1': default1v1, '2v2': default2v2, '4v4': default4v4, 'ffa': defaultFfa }[roster.mode]
  const draft = createDraft('gallery-draft', format, seats, leaders, { banCount })
  const picked = complete ? seats.length : picking || ownPick ? Math.ceil(seats.length / 2) : 0
  const pickStep = draft.steps.findIndex(
    step => step.action === 'pick' && (!ownTurn || step.seats === 'all' || step.seats.some(seat => seat >= picked)),
  )
  const stepIndex = complete ? draft.steps.length : ownPick ? pickStep + 2 : picking ? Math.max(0, pickStep) : 0
  const stepSeats = draft.steps[ownPick ? stepIndex : pickStep]?.seats
  const pickSeats = stepSeats === 'all' || stepSeats == null ? seats.map((_, index) => index) : stepSeats
  const teammateHover = previewBans && roster.mode === '4v4' && search.has('hover')
  const viewerSeat = teammateHover
    ? 2
    : previewBans || search.has('host')
      ? 0
      : ownTurn || ownPick
        ? (pickSeats.find(seatIndex => seatIndex >= picked) ?? pickSeats[0] ?? null)
        : complete || voting
          ? 0
          : null
  const confirmedCivId = search.has('confirm') && viewerSeat != null ? leaders[seats.length * 7]! : null
  const picks = ownPick
    ? draft.steps
        .slice(pickStep, stepIndex)
        .flatMap((step, index) =>
          step.seats === 'all'
            ? []
            : step.seats.map(seatIndex => ({ seatIndex, civId: leaders[seatIndex * 7]!, stepIndex: pickStep + index })),
        )
    : seats.slice(0, picked).map((_, seatIndex) => ({ seatIndex, civId: leaders[seatIndex * 7]!, stepIndex: pickStep }))
  const remainingLeaders = leaders.filter(id => !picks.some(pick => pick.civId === id))
  const bans = banCount
    ? seats
        .slice(0, roster.mode === 'ffa' ? seats.length : 2)
        .flatMap((_, seatIndex) =>
          remainingLeaders
            .slice(seatIndex * banCount, (seatIndex + 1) * banCount)
            .map(civId => ({ seatIndex, civId, stepIndex: 0 })),
        )
    : [
        { seatIndex: 0, civId: leaders[1]!, stepIndex: 0 },
        { seatIndex: 1, civId: leaders[2]!, stepIndex: 0 },
      ]
  const available = remainingLeaders.filter(id => !bans.some(ban => ban.civId === id))
  const hoveredCivId = teammateHover || (picking && search.has('hover')) ? available[5] : confirmedCivId
  const sampleVote = (seat: number) =>
    normalizeMapVoteSelection(
      {
        maps: [
          {
            map: 'pangaea-ultima',
            position: ['close-teammates', 'east-vs-west', 'standard', 'close-teammates'][seat % 4],
          },
          { map: 'rich-highlands', position: 'east-vs-west' },
          { map: 'lakes', position: 'standard' },
        ].slice(seat >= 6 ? 1 : 0),
      },
      roster.mode,
    )
  const revealedVotes: MapVoteSnapshot['revealedVotes'] =
    phase === 'map-reveal'
      ? seats.map((_, seatIndex) => ({
          seatIndex,
          confirmed: true,
          maps: sampleVote(seatIndex).maps,
        }))
      : null
  const now = Date.now()
  const remaining = phase === 'map-reveal' ? 4 : voting ? 12 : (draft.steps[stepIndex]?.timer ?? 60) * 0.75
  const endsAt = now + remaining * 1_000
  initDraft(
    {
      ...draft,
      status: complete ? 'complete' : cancelled ? 'cancelled' : voting ? 'waiting' : 'active',
      cancelReason: cancelled ? 'timeout' : null,
      currentStepIndex: stepIndex,
      bans: picking || ownPick || complete ? bans : [],
      ...(banCount && picking ? { availableCivIds: available } : {}),
      picks,
    },
    'live',
    roster.players[0]!.playerId,
    viewerSeat,
    complete || voting || cancelled ? null : endsAt,
    complete ? now : null,
    {
      bans: previewBans ? { 0: leaders.slice(0, banCount) } : {},
      picks: hoveredCivId && viewerSeat != null ? { [viewerSeat]: [hoveredCivId] } : {},
    },
    null,
    voting
      ? {
          ...EMPTY_MAP_VOTE_SNAPSHOT,
          enabled: true,
          supported: true,
          phase: phase === 'map-reveal' ? 'reveal' : 'voting',
          endsAt,
          revealedVotes,
          selection: search.has('ranked') ? sampleVote(0) : null,
          teammatePicks:
            phase === 'map-vote' && (roster.mode === '4v4' || roster.mode === '2v2') && search.has('ranked')
              ? Object.fromEntries(
                  seats.flatMap((seat, index) =>
                    index && seat.team === seats[0]?.team ? [[index, sampleVote(index).maps.slice(0, 4 - index)]] : [],
                  ),
                )
              : undefined,
          result: revealedVotes ? resolveMapVoteWinner(revealedVotes, () => 0.5, 'gallery', roster.mode) : null,
        }
      : EMPTY_MAP_VOTE_SNAPSHOT,
    'steam://joinlobby/289070/example',
  )
  if (ownPick) setOptimisticSeatPick('gran-colombia-simon-bolivar')
  return confirmedCivId
}

/**
 * `/scouting/lobby/<squad|ffa>`, `/scouting/draft/<squad|ffa>` and `/scouting/players/<squad|ffa>`, with fixture
 * cards in place of the batched read. Add `?state=loading` for the placeholders. Drafts also take `?turn=mine` for the
 * viewer's own pick turn, `?presentation=activity` for the Discord Activity layout and `?motion=full|reduced`.
 * Use `?phase=ban|pick|map-vote|complete|reported|cancelled&host` for the draft header states.
 */
export function ScoutingGallery() {
  const params = useParams<{ view?: string; roster?: string }>()
  const search = new URLSearchParams(location.search)
  const loading = search.get('state') === 'loading'
  const roster = () => rosterOf(params.roster)
  if (search.has('host')) useGalleryHost(roster().players[0]!)
  const scouting = () => fixtureScouting(roster().players, roster().ladder, loading ? 'loading' : 'ready')
  return (
    <Show when={`${params.view}/${params.roster}`} keyed>
      {_key => (
        <ScoutingProvider value={scouting()}>
          <div class="client-live-match match-workspace">
            <Show when={params.view === 'draft'}>
              <GalleryDraft roster={params.roster} />
            </Show>
            <Show when={params.view === 'players'}>
              <div class="match-game-page">
                <section>
                  <ScoutingPlayersPanel players={roster().players} />
                </section>
              </div>
            </Show>
            <Show when={params.view !== 'draft' && params.view !== 'players'}>
              <DraftSetupPage
                presentation="workspace"
                lobby={lobbyFor(params.roster, loading)}
                prefetchedRankedRoleOptions={GALLERY_RANKED_ROLES.map(role => ({ ...role }))}
                onSwitchTarget={() => {}}
              />
            </Show>
          </div>
        </ScoutingProvider>
      )}
    </Show>
  )
}

/** Signs the gallery in as this player, so lobby pages show the host's controls. */
export function useGalleryHost(host: { playerId: string; displayName: string; avatarUrl?: string | null }) {
  onSettled(() => {
    setAuthenticatedUser({ userId: host.playerId, displayName: host.displayName, avatarUrl: host.avatarUrl ?? null })
    return () => setAuthenticatedUser(null)
  })
}

/** Server roles with their live names and colors; the lowest has no color, and division roles have their own. */
const GALLERY_RANKED_ROLES: RankedRoleOptionSnapshot[] = [
  { tier: 'tier1', rank: 1, roleId: 'role-1', label: 'Elite', color: '#e5484d' },
  {
    tier: 'tier2',
    rank: 2,
    roleId: 'role-2',
    label: 'Legion',
    color: '#8e4ec6',
    divisions: [
      { division: 3, minimum: 1200, roleId: 'role-2-3', label: 'Legion III', color: '#7b3fb4' },
      { division: 2, minimum: 1300, roleId: 'role-2-2', label: 'Legion II', color: '#8e4ec6' },
      { division: 1, minimum: 1400, roleId: 'role-2-1', label: 'Legion I', color: '#a46ddb' },
    ],
  },
  {
    tier: 'tier3',
    rank: 3,
    roleId: 'role-3',
    label: 'Gladiator',
    color: '#3e63dd',
    divisions: [
      { division: 3, minimum: 900, roleId: 'role-3-3', label: 'Gladiator III', color: '#3e63dd' },
      { division: 2, minimum: 1000, roleId: 'role-3-2', label: 'Gladiator II', color: '#3e63dd' },
      { division: 1, minimum: 1100, roleId: 'role-3-1', label: 'Gladiator I', color: null },
    ],
  },
  { tier: 'tier4', rank: 4, roleId: 'role-4', label: 'Squire', color: '#30a46c' },
  { tier: 'tier5', rank: 5, roleId: 'role-5', label: 'Recruit', color: null },
]

/** RP-season ratings for the embedded lobby: a server role from another mode, and one player without a role here. */
const GALLERY_RP_SEATS = [
  {
    rankedRole: { tier: 'tier1', sourceMode: 'duo', overallRating: 1712 },
    balanceRating: {
      publicRating: 1240,
      seasonGames: 24,
      seasonWins: 15,
      rank: 7,
      modeRank: { tier: 'tier3', division: 1 },
    },
    pastRanks: [{ seasonNumber: 8, tier: 'tier2', division: 2 }],
  },
  {
    rankedRole: { tier: 'tier2', sourceMode: 'squad', division: 3 },
    balanceRating: {
      publicRating: 1090,
      seasonGames: 31,
      seasonWins: 17,
      rank: 12,
      modeRank: { tier: 'tier2', division: 3 },
    },
    pastRanks: [],
  },
  {
    rankedRole: null,
    balanceRating: { publicRating: 760, seasonGames: 2, seasonWins: 1, rank: null, modeRank: null },
    pastRanks: [],
  },
] as const

export function EmbeddedLobbyGallery() {
  const search = new URLSearchParams(location.search)
  const mode = search.get('mode')
  const base = lobbyFor(isGameMode(mode) ? 'ffa' : 'squad', false)
  if (isGameMode(mode)) {
    base.mode = mode
    base.targetSize = mode === 'ffa' ? maxPlayerCount(mode) : defaultPlayerCount(mode)
    base.entries = base.entries.slice(0, base.targetSize)
    base.memberPlayerIds = base.entries.flatMap(entry => (entry ? [entry.playerId] : []))
    base.lobbyRank = { tier: 'tier3', leaderPoolSize: null }
  }
  if (mode === '2v2') {
    base.ratingRules = {
      ratingPolicy: 'rp-v4',
      publicRating: {
        formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
        offset: 0,
        calibration: {
          version: 'gallery',
          scope: 'duo',
          sourceDigest: 'synthetic',
          population: 100,
          anchors: [
            { hiddenScore: 0, target: 0 },
            { hiddenScore: 40, target: 2000 },
          ],
        },
      },
    }
  }
  const lobby: LobbySnapshot = {
    ...base,
    entries: base.entries.map((entry, index) => {
      const seat = GALLERY_RP_SEATS[index % GALLERY_RP_SEATS.length]!
      if (!entry) return entry
      return {
        ...entry,
        rankedRole: seat.rankedRole ? { ...seat.rankedRole } : null,
        balanceRating: {
          mu: 25,
          sigma: 4,
          gamesPlayed: 60,
          wins: 30,
          ratingSystem: 'rp' as const,
          seasonNumber: 9,
          ...seat.balanceRating,
          modeRank: seat.balanceRating.modeRank ? { ...seat.balanceRating.modeRank } : null,
          pastRanks: seat.pastRanks.map(rank => ({ ...rank })),
        },
      }
    }),
  }
  if (search.has('unranked'))
    lobby.draftConfig = {
      ...lobby.draftConfig,
      gameSettings: createDefaultGameSettingsAgreement({ playType: 'normal' }),
    }
  useGalleryHost(lobby.entries[search.get('viewer') === 'member' ? 1 : 0]!)
  if (search.has('ready'))
    setLobbyReady({
      lobbyId: lobby.id,
      playerIds: lobby.entries.flatMap((entry, index) => (entry && index % 2 === 1 ? [entry.playerId] : [])),
    })
  if (search.has('mods')) {
    const [ok, problem, warning] = lobby.entries.flatMap(entry => (entry ? [entry.playerId] : []))
    setLobbyModChecks({
      lobbyId: lobby.id,
      checks: {
        ...(ok ? { [ok]: { status: 'ok' as const, items: [] } } : {}),
        ...(problem
          ? { [problem]: { status: 'problem' as const, items: ['bbg-version' as const, 'extra-mods' as const] } }
          : {}),
        ...(warning ? { [warning]: { status: 'warning' as const, items: ['logging-off' as const] } } : {}),
      },
    })
  }
  return (
    <DraftSetupPage
      lobby={lobby}
      prefetchedRankedRoleOptions={GALLERY_RANKED_ROLES.map(role => ({ ...role }))}
      onSwitchTarget={() => {}}
    />
  )
}

/** `/embedded-draft`: the Activity's draft on its own page, as Discord shows it. Takes the same options as drafts above. */
export function EmbeddedDraftGallery() {
  const search = new URLSearchParams(location.search)
  const requested = search.get('roster')
  const name = requested === 'ffa' || requested === 'duel' || requested === 'duo' ? requested : 'squad'
  const roster = rosterOf(name)
  const phase = search.get('phase')
  if (phase === 'complete') useGalleryHost(roster.players[0]!)
  return (
    <ScoutingProvider value={fixtureScouting(roster.players, roster.ladder, 'ready')}>
      <GalleryDraft roster={name} presentation="activity" />
    </ScoutingProvider>
  )
}

function GalleryDraft(props: { roster: string | undefined; presentation?: 'activity' }) {
  const search = new URLSearchParams(location.search)
  const motion = search.get('motion')
  const previousMotion = motionPreference()
  if (motion === 'full' || motion === 'reduced') chooseMotion(motion)
  const { roster, presentation } = untrack(() => ({ roster: props.roster, presentation: props.presentation }))
  if (presentation === 'activity' && search.has('host')) useGalleryHost(rosterOf(roster).players[0]!)
  const confirmedCivId = startDraft(roster, search)
  onSettled(() => {
    const timer = confirmedCivId
      ? setTimeout(() => {
          setOptimisticSeatPick(confirmedCivId)
          setGridOpen(false)
        }, 150)
      : undefined
    return () => {
      clearTimeout(timer)
      resetDraft()
      chooseMotion(previousMotion)
    }
  })
  const draft = (layout: 'activity' | 'workspace') => (
    <DraftView
      presentation={layout}
      matchId="gallery-draft"
      lobbyMode={rosterOf(props.roster).mode}
      onSwitchTarget={() => {}}
      reportResultStatus={search.get('phase') === 'reported' ? 'done' : undefined}
      gameSettings={search.has('unranked') ? createDefaultGameSettingsAgreement({ playType: 'normal' }) : undefined}
    />
  )
  return (
    <Show
      when={props.presentation !== 'activity' && search.get('presentation') !== 'activity'}
      fallback={draft('activity')}
    >
      <div class="match-workspace-content">
        <div class="match-draft-owner">{draft('workspace')}</div>
      </div>
    </Show>
  )
}
