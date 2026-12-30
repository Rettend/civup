import type { PublicMatch } from '../client/public-data'
import type { MiniFixture } from './fixtures-shell'
import type { InboxItem } from '@civup/session'
import { useParams, useSearchParams } from '@solidjs/router'
import { createSignal, For, Show } from 'solid-js'
import { applyGameSettingsPreset, createDefaultGameSettingsAgreement } from '@civup/game'
import { GameSettingsPanel } from '../client/GameSettingsPanel'
import { t } from '../client/i18n'
import { InboxList } from '../client/InboxList'
import { LobbiesView } from '../client/LobbyBrowser'
import { actionIcon, actionLabel } from '../client/MatchActions'
import { MatchMiniCard } from '../client/MatchMiniView'
import SettingsPage from '../client/SettingsPage'
import { ModCheckPanel } from '../components/mod-check/ModCheck'
import { Button } from '../components/ui/Button'
import { IconButton } from '../components/ui/IconButton'
import { Menu } from '../components/ui/Menu'
import { DraftSetupActions } from '../pages/draft-setup/DraftSetupActions'
import { setLocalCheck } from '../platform/mod-check'
import { ANA, BOB_PLAYER, LONG, MATCH_4V4, MATCH_CHANGED, MATCH_DUEL, MATCH_FFA12 } from './fixtures'
import { LOBBY_FIXTURES, MINI_FIXTURES } from './fixtures-shell'
import './shell-gallery.css'

/**
 * `/shell/lobbies?state=…`, `/shell/mini` for every mini view state, `/shell/mini/<state>` over the Lobbies page,
 * `/shell/settings` for the settings layout, `/shell/inbox` for notifications, and `/shell/actions` for lobby and
 * match-change buttons.
 */
export function ShellGallery() {
  const params = useParams<{ view?: string; state?: string }>()
  return (
    <Show
      when={params.view === 'mini'}
      fallback={
        params.view === 'settings' ? (
          <SettingsPage />
        ) : params.view === 'mod-check' ? (
          <ModCheckSheet />
        ) : params.view === 'lobby-settings' ? (
          <LobbySettingsSheet />
        ) : params.view === 'inbox' ? (
          <InboxSheet />
        ) : params.view === 'actions' ? (
          <ActionsSheet />
        ) : (
          <LobbiesGallery />
        )
      }
    >
      <Show when={MINI_FIXTURES.find(fixture => fixture.id === params.state)} fallback={<MiniSheet />}>
        {fixture => (
          <>
            <LobbiesGallery />
            <MiniCard fixture={fixture()} />
          </>
        )}
      </Show>
    </Show>
  )
}

/** The Game settings mod check with an outdated BBG, an update for BGE, logs off and one extra gameplay mod. */
function ModCheckSheet() {
  const mod = (id: string, version: number, name: string, gameplay = true) => ({
    id,
    version,
    name,
    enabled: true,
    gameplay,
  })
  setLocalCheck({
    mods: [
      mod('cb84075d-5007-4207-b662-c35a5f7be260', 70500, 'Better Balanced Game 7.5.0'),
      mod('619ac86e-d99d-4bf3-b8f0-8c5b8c402567', 180, 'MPH 1.8.0'),
      mod('c88cba8b-8311-4d35-90c3-51a4a5d66542', 3, 'BBM 1.40.1'),
      mod('1745e7c5-caca-4aaa-bd3f-82e691b80e3a', 1, 'Goody Huts', false),
      mod('gallery-gameplay', 1, 'Synthetic Civilization Pack'),
      mod('gallery-ui-1', 1, 'More Lenses', false),
      mod('gallery-ui-2', 1, 'Better Trade Screen', false),
    ],
    logging: false,
    installation: {
      gameDir: 'C:/Games/Civilization VI',
      state: 'installed',
      installedVersion: '1.4.0',
      recordedVersion: '1.4.0',
      recoveryPending: false,
      originalsVerified: true,
      update: 'available',
      files: [],
    },
    release: { id: 'gallery', version: '1.5.0', downloaded: false, gameCompatibilityVerified: true },
    checkedAt: 0,
  })
  return (
    <div class="cu-page">
      <div class="client-settings-content gallery-mod-check">
        <ModCheckPanel />
      </div>
    </div>
  )
}

/** The host's settings column: a preset with one changed value. */
function LobbySettingsSheet() {
  const preset = applyGameSettingsPreset(createDefaultGameSettingsAgreement(), 'cpl-premier')
  const agreement = { ...preset, values: { ...preset.values, disasterLevel: 3 as const } }
  return (
    <div class="cu-page">
      <div class="gallery-lobby-settings">
        <GameSettingsPanel
          agreement={agreement}
          mode="1v1"
          playerIds={['a', 'b']}
          targetSize={2}
          redDeath={false}
          host
          lobbyId="gallery"
          userId="a"
          onSaved={() => {}}
        />
      </div>
    </div>
  )
}

function LobbiesGallery() {
  const [search] = useSearchParams<{ state?: string }>()
  const [filter, setFilter] = createSignal<Parameters<typeof LobbiesView>[0]['filter']>()
  const lobbies = () =>
    search.state === 'empty' || search.state === 'loading'
      ? []
      : LOBBY_FIXTURES.filter(
          lobby =>
            !filter() ||
            lobby.mode === filter() ||
            (filter() === '4v4' && (lobby.mode === '5v5' || lobby.mode === '6v6')),
        )
  return (
    <LobbiesView
      lobbies={lobbies()}
      filter={filter()}
      loading={search.state === 'loading'}
      waiting={search.state === 'loading'}
      failed={search.state === 'error'}
      more={search.state === 'more'}
      createDisabled={false}
      onFilter={setFilter}
      onRefresh={() => {}}
      onMore={() => {}}
      onCreate={() => {}}
    />
  )
}

function MiniCard(props: { fixture: MiniFixture }) {
  const [collapsed, setCollapsed] = createSignal(props.fixture.collapsed ?? false)
  return (
    <MatchMiniCard
      state={props.fixture.state}
      seats={props.fixture.seats}
      collapsed={collapsed()}
      href="/shell/mini"
      onDismiss={() => {}}
      onToggle={() => setCollapsed(value => !value)}
      onAction={() => {}}
    />
  )
}

function MiniSheet() {
  return (
    <div class="cu-page">
      <h1>Mini view</h1>
      <div class="gallery-mini-sheet">
        <For each={MINI_FIXTURES}>
          {fixture => (
            <section>
              <h2>{fixture.name}</h2>
              <MiniCard fixture={fixture} />
            </section>
          )}
        </For>
      </div>
    </div>
  )
}

const inboxItem = (input: Partial<InboxItem> & Pick<InboxItem, 'id' | 'event' | 'createdAt'>): InboxItem => ({
  readAt: null,
  actionable: false,
  actionId: null,
  payload: {},
  channels: [],
  ...input,
})
const INBOX_MATCHES = [MATCH_4V4, MATCH_FFA12, MATCH_DUEL, MATCH_CHANGED]
const [FIRST, FFA, DUEL, CHANGED] = INBOX_MATCHES.map(match => match.completedAt!) as [number, number, number, number]
const resultItem = (
  match: PublicMatch,
  event: 'result_reported' | 'result_revised',
  at: number,
  readAt: number | null,
) =>
  inboxItem({
    id: `result-${match.id}`,
    event,
    createdAt: at,
    readAt,
    payload: { matchId: match.id, sessionId: match.id, revision: 1 },
  })
const INBOX_ITEMS: InboxItem[] = [
  inboxItem({
    id: 'invite',
    event: 'invite',
    createdAt: FIRST + 7_200_000,
    actionable: true,
    actionId: 'invite',
    payload: { fromPlayerId: BOB_PLAYER.playerId, sessionId: 'gallery-lobby' },
  }),
  resultItem(MATCH_4V4, 'result_reported', FIRST, null),
  resultItem(MATCH_CHANGED, 'result_revised', FIRST - 3_600_000, null),
  inboxItem({
    id: 'request',
    event: 'friend_request',
    createdAt: FFA + 3_600_000,
    actionable: true,
    actionId: 'request',
    payload: { fromPlayerId: LONG.playerId },
  }),
  resultItem(MATCH_FFA12, 'result_reported', FFA, FFA),
  inboxItem({
    id: 'accepted',
    event: 'friend_accepted',
    createdAt: DUEL + 3_600_000,
    readAt: DUEL,
    payload: { fromPlayerId: BOB_PLAYER.playerId },
  }),
  resultItem(MATCH_DUEL, 'result_reported', DUEL, DUEL),
  resultItem({ ...MATCH_CHANGED, id: 'gallery-unknown' }, 'result_reported', CHANGED, CHANGED),
]

function InboxFrame(props: { title: string; items: readonly InboxItem[]; loading?: boolean }) {
  return (
    <section>
      <h2>{props.title}</h2>
      <aside class="client-social">
        <div class="client-section-heading">
          <h2>{t('inbox')}</h2>
          <IconButton label={t('close')} side="left">
            <span class="i-ph-x" aria-hidden="true" />
          </IconButton>
        </div>
        <div class="social-panel-content">
          <Show when={props.items.length} fallback={<p>{t('social_inbox_empty')}</p>}>
            <InboxList
              items={props.items}
              playerId={ANA.playerId}
              match={item =>
                props.loading ? undefined : (INBOX_MATCHES.find(match => match.id === item.payload.matchId) ?? null)
              }
              player={item =>
                props.loading
                  ? undefined
                  : ([BOB_PLAYER, LONG].find(player => player.playerId === item.payload.fromPlayerId) ?? null)
              }
              isNew={item => item.readAt === null}
              busy={() => false}
              failed={() => false}
              onOpenMatch={() => {}}
              onRespond={() => {}}
            />
          </Show>
        </div>
      </aside>
    </section>
  )
}

function InboxSheet() {
  return (
    <div class="cu-page">
      <h1>Inbox</h1>
      <div class="gallery-inbox">
        <InboxFrame title="Notifications" items={INBOX_ITEMS} />
        <InboxFrame title="Loading" items={INBOX_ITEMS} loading />
        <InboxFrame title="Empty" items={[]} />
      </div>
    </div>
  )
}

type LobbyActions = Parameters<typeof DraftSetupActions>[0]['actions']
type LobbyStatus = Parameters<typeof DraftSetupActions>[0]['status']

function lobbyActions(host: boolean) {
  const [ready, setReady] = createSignal(false)
  const no = () => false
  const nothing = () => {}
  return {
    isHost: () => host,
    isLobbyMode: () => true,
    pending: { start: no, cancel: no, repeat: no, locked: no, ready: no, leave: no, join: no },
    readyCount: () => ({ ready: 6, total: 8 }),
    modProblemCount: () => (host ? 1 : 0),
    isCurrentUserReady: ready,
    toggleReady: () => setReady(value => !value),
    canStartLobby: () => true,
    repeatDraft: () => ({ kind: 'repeat' }),
    showRandomizeLobbyAction: () => true,
    randomizeButtonLabel: () => 'Randomize teams',
    showBalanceLobbyAction: () => true,
    arrangeTargetLabel: () => 'teams',
    fillTestPlayersAvailable: no,
    sendStart: nothing,
    cancel: nothing,
    joinLobby: nothing,
    leaveLobby: nothing,
    startLobbyDraft: nothing,
    repeatLobbyDraft: nothing,
    randomizeLobby: nothing,
    balanceLobby: nothing,
    fillTestPlayers: nothing,
  } as unknown as LobbyActions
}

function lobbyStatus(seated: boolean) {
  return {
    text: () => t('match_workspace_waiting_start'),
    isCurrentUserSlotted: () => seated,
    canLeaveLobby: () => seated,
    canJoinLobby: () => !seated,
    joinLobbyButtonTitle: () => '',
  } as unknown as LobbyStatus
}

function ActionsSheet() {
  const hostActions = lobbyActions(true)
  const guestActions = lobbyActions(false)
  const kinds = ['result', 'leaders', 'substitute', 'scrap'] as const
  return (
    <div class="cu-page gallery-actions">
      <h1>Actions</h1>
      <section>
        <h2>Lobby host</h2>
        <DraftSetupActions actions={hostActions} status={lobbyStatus(true)} icons />
      </section>
      <section>
        <h2>Lobby guest</h2>
        <DraftSetupActions actions={guestActions} status={lobbyStatus(false)} icons />
        <DraftSetupActions actions={guestActions} status={lobbyStatus(true)} icons />
      </section>
      <section>
        <h2>Match changes</h2>
        <div class="gallery-actions-row">
          <Menu
            label={t('match_actions')}
            items={kinds.map(kind => ({
              label: t(actionLabel(kind)),
              icon: actionIcon(kind),
              tone: kind === 'scrap' ? ('danger' as const) : undefined,
              onSelect: () => {},
            }))}
          />
          <For each={kinds}>
            {kind => (
              <Button variant="secondary" aria-pressed={kind === 'result' ? 'true' : 'false'}>
                <span class={actionIcon(kind)} aria-hidden="true" />
                {t(actionLabel(kind))}
              </Button>
            )}
          </For>
          <Button variant="primary">
            <span class="i-ph-check-bold" aria-hidden="true" />
            {t('save_change')}
          </Button>
        </div>
      </section>
    </div>
  )
}
