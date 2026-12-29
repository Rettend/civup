import type { LeaderGuideLeader } from '../components/leader-guide'
// The Civ lobby panel for a 4v4 draft with a few seats that still need fixing.
import type { LobbyPreview } from '../platform/companion'
import { useParams } from '@solidjs/router'
import { createSignal, For, Show } from 'solid-js'
import { createDefaultGameSettingsAgreement, getLeader } from '@civup/game'
import { CivChecklistView, settingRows } from '../client/CivChecklist'
import { CivLobbyView } from '../client/CivLobby'
import { t } from '../client/i18n'
import { paceLeader } from '../client/leader-types'
import { A } from '../client/Link'
import { MatchWorkspaceFooter } from '../client/MatchWorkspaceFooter'
import { PaceCard } from '../client/pace/PaceCard'
import { SteamLobbyButton } from '../components/draft/SteamLobbyButton'
import { LeaderGuideButton } from '../components/leader-guide'
import { buttonClass } from '../components/ui/Button'
import { bundledBenchmarks, liveRows, YOU_LEADER } from './fixtures-game'
import '../client/client.css'
import '../client/match-workspace.css'

const SEATS = [
  ['Ana', 'indonesia-gitarja', 'matched'],
  ['Bo', 'greece-pericles', 'matched'],
  ['Cy', 'korea-seondeok', 'leader'],
  ['Dee', 'mali-mansa-musa', 'missing'],
  ['Eli', 'macedon-alexander', 'team'],
  ['Fay', 'aztec-montezuma', 'matched'],
  ['Gus', 'japan-hojo-tokimune', 'matched'],
  ['Hal', 'babylon-hammurabi', 'position'],
] as const

const LOBBY: LobbyPreview = {
  host: true,
  order: 1,
  sessionId: 'gallery',
  key: 'gallery',
  revision: 1,
  bound: true,
  editable: true,
  link: false,
  seats: SEATS.map(([player, leader, status], index) => ({
    lobbySlot: index,
    place: index,
    draftSeat: index,
    team: index < 4 ? 0 : 1,
    player,
    leader: getLeader(leader).name,
    slot: status === 'missing' ? null : status === 'position' ? 2 : index,
    status,
    actual: status === 'leader' ? 'LEADER_TRAJAN' : null,
  })),
  differences: [
    { field: 'mapScript', display: 'pangaea', enabled: true, manual: true },
    { field: 'speed', display: 'online', enabled: true, manual: false },
    { field: 'scoreVictory', display: false, enabled: false, manual: false },
    { field: 'religiousVictory', display: false, enabled: false, manual: false },
    { field: 'hutTypes', display: 'Gold', enabled: false, manual: true },
    { field: 'hutTypes', display: 'Faith', enabled: false, manual: true },
    { field: 'cityStateCount', display: 12, enabled: true, manual: false },
  ],
}

const AGREEMENT = createDefaultGameSettingsAgreement({ playType: 'ranked' })
const checklist = () => ({
  seats: LOBBY.seats.map(({ status: _status, slot: _slot, actual: _actual, ...seat }, index) => ({
    ...seat,
    own: index === 0,
  })),
  settings: settingRows(
    {
      mode: '4v4',
      gameSettings: {
        ...AGREEMENT,
        values: {
          ...AGREEMENT.values,
          mapScript: 'seven-seas',
          mapType: 'standard',
          cityStateCount: 12,
          scoreVictory: false,
          religiousVictory: false,
        },
      },
    },
    8,
  ),
})

/** Halfway through Apply: Civ took the map, speed and victories, and the seats come last. */
const APPLYING: LobbyPreview = {
  ...LOBBY,
  differences: LOBBY.differences.filter(row => row.field === 'hutTypes' || row.field === 'cityStateCount'),
  seats: LOBBY.seats.map(seat => (seat.status === 'leader' ? { ...seat, status: 'matched', actual: null } : seat)),
}

type State = 'correct' | 'swap' | 'no-app'

/** The lobby after the host applied it. */
function applied(state: State): LobbyPreview {
  const places = LOBBY.seats.map((_, index) => index)
  if (state !== 'correct') [places[1], places[2]] = [2, 1]
  return {
    ...LOBBY,
    editable: false,
    applied: true,
    follow: state === 'swap',
    differences: [],
    seats: LOBBY.seats.map((seat, index) => ({
      ...seat,
      slot: places[index]!,
      actual: null,
      status: places[index] === index ? 'matched' : state === 'swap' ? 'moving' : index === 1 ? 'blocked' : 'position',
      waitingFor: state === 'no-app' && index === 1 ? SEATS[2][0] : null,
    })),
  }
}

const GUIDES: LeaderGuideLeader[] = SEATS.map(([, leaderId], index) => ({
  leaderId,
  relation: index === 0 ? 'you' : index < 4 ? 'teammate' : 'opponent',
}))
const noop = () => {}

/**
 * `/civ-lobby` is the match page while the lobby is open and `/civ-lobby/playing` is the same page in the game.
 * `checklist` is the same page for a match without a connected lobby.
 * `applying` stops halfway once Apply is clicked.
 * `correct`, `swap` and `no-app` show the lobby after the host applied it.
 */
export default function CivLobbyGallery() {
  const params = useParams<{ state?: string }>()
  const [applying, setApplying] = createSignal(false)
  const lobby = () => {
    if (params.state === 'applying') return applying() ? APPLYING : LOBBY
    return params.state ? applied(params.state as State) : LOBBY
  }
  return (
    <div class="client-live-match match-workspace">
      <nav class="match-workspace-tabs">
        <For each={['draft', 'game', 'players', 'result'] as const}>
          {name => (
            <A href={`/match/gallery/${name}`} aria-current={name === 'game' ? 'page' : undefined}>
              {t(name)}
            </A>
          )}
        </For>
      </nav>
      <div class="match-game-page">
        <Show
          when={params.state === 'playing'}
          fallback={
            <section class="match-game-checklist">
              <div class="match-game-heading">
                <h1>{t('game_setup')}</h1>
                <LeaderGuideButton leaders={GUIDES} mode="squad" />
              </div>
              <Show when={params.state === 'checklist'}>
                <p>{t('match_workspace_host_steps')}</p>
              </Show>
              <div class="match-game-link">
                <span>{t('match_workspace_share_link')}</span>
                <SteamLobbyButton class="h-9 w-9" steamLobbyLink={null} savePending={false} onSaveSteamLink={noop} />
              </div>
              <Show
                when={params.state !== 'checklist'}
                fallback={
                  <CivChecklistView {...checklist()} host order={1} busy={false} failed={false} onSwap={noop} />
                }
              >
                <CivLobbyView
                  lobby={lobby()}
                  absence={null}
                  busy={applying()}
                  retrying={false}
                  gameBound={false}
                  pairBlocked={false}
                  pending={false}
                  differs={false}
                  actions={{
                    pair: noop,
                    unpair: noop,
                    apply: () => setApplying(true),
                    pick: noop,
                    swap: noop,
                    retry: noop,
                  }}
                />
              </Show>
              <Report />
            </section>
          }
        >
          <section class="match-game-checklist match-game-playing">
            <h1>{t('game')}</h1>
            <span class="match-recording-mark i-ph:record-fill" role="img" aria-label={t('recording_active')} />
            <span class="match-game-spacer" />
            <Report />
          </section>
          <section class="match-pace">
            <PaceCard
              pace={liveRows(45)}
              benchmarks={bundledBenchmarks(YOU_LEADER, 'squad')}
              mode="squad"
              rankBand={null}
              leader={paceLeader}
              actions={<LeaderGuideButton leaders={GUIDES} mode="squad" compact />}
            />
          </section>
        </Show>
      </div>
      <MatchWorkspaceFooter />
    </div>
  )
}

const Report = () => (
  <button type="button" class={buttonClass('primary')}>
    <span class="i-ph-flag-checkered-bold" aria-hidden="true" />
    {t('match_workspace_report_result')}
  </button>
)
