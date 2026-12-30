import type { CompanionState, SavedGame, SavedTurn } from '../platform/companion'
import type { PublicMatch } from './public-data'
import { useNavigate } from '@solidjs/router'
import { invoke } from '@tauri-apps/api/core'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { SkeletonRows } from '../components/stats/Figures'
import { matchTime } from '../components/stats/format'
import { Button, buttonClass } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { IconButton } from '../components/ui/IconButton'
import { Menu } from '../components/ui/Menu'
import { companion, companionBusy, companionError, companionState, retryCompanion } from '../platform/companion'
import { isDesktop } from '../platform/desktop-platform'
import { account } from './account'
import { CompanionFeedback, companionText } from './CompanionFeedback'
import { Habits } from './Habits'
import { t } from './i18n'
import { A } from './Link'
import { LocalGame, OpenLocalGame } from './LocalGame'
import { createMatchFeed } from './match-feed'
import { locale } from './preferences'
import { statisticsQuery } from './public-data'
import { SaveRow } from './SaveRow'
import { createSavedGames, recordingStatus, storageFull } from './saves-model'
import { UploadRecovery } from './UploadRecovery'
import '../components/stats/stats.css'
import './saves.css'

const MATCH_LIMIT = 500

interface SaveRequest {
  id: string
  turn: number
  matchId: string
}

export function LocalSavesPage(props: { externalGameHref?: (gameId: string) => string }) {
  return (
    <Show
      when={isDesktop()}
      fallback={
        <div class="cu-page client-saves">
          <header class="client-saves-header">
            <h1>{t('saves')}</h1>
            <span class="client-saves-spacer" />
            <OpenLocalGame />
          </header>
          <LocalGame />
          <p class="client-muted">{t('recording_desktop_only')}</p>
          <Habits />
        </div>
      }
    >
      <DesktopSaves externalGameHref={props.externalGameHref} />
    </Show>
  )
}

function DesktopSaves(props: { externalGameHref?: (gameId: string) => string }) {
  const navigate = useNavigate()
  const saved = createSavedGames()
  const games = () => saved.list()?.games ?? []
  const [analyzing, setAnalyzing] = createSignal<readonly string[]>([])
  const [deleting, setDeleting] = createSignal<{ id: string; tried: boolean } | null>(null)
  const [turns, setTurns] = createSignal<{
    id: string
    rows: SavedTurn[] | null
    failed: boolean
    tried?: boolean
  } | null>(null)
  const [requests, setRequests] = createSignal<SaveRequest[]>([])
  let current = true
  onSettled(() => {
    const refresh = () =>
      void invoke<SaveRequest[]>('companion_save_requests')
        .then(rows => {
          if (current) setRequests(rows ?? [])
        })
        .catch(() => {
          if (current) setRequests([])
        })
    refresh()
    const timer = setInterval(refresh, 60000)
    return () => {
      current = false
      clearInterval(timer)
    }
  })

  const playerId = () => account()?.playerId ?? null
  const linked = createMemo(() => games().some(game => game.matchIds.length))
  const feed = createMatchFeed(() =>
    playerId() && linked() ? `/matches${statisticsQuery({ season: 'all', limit: '50', playerId: playerId()! })}` : null,
  )
  const matches = createMemo(() => new Map(feed.items().map(match => [match.id, match])))
  const matchFor = (game: SavedGame): PublicMatch | null => {
    for (const id of game.matchIds) {
      const match = matches().get(id)
      if (match) return match
    }
    return null
  }
  // Older linked games need older pages of the player's matches.
  createEffect(
    () => {
      const items = feed.items()
      if (feed.status() !== 'ready' || !feed.hasMore() || feed.loadingMore() || feed.moreFailed()) return null
      if (items.length >= MATCH_LIMIT) return null
      const oldest = Math.min(...items.map(matchTime))
      return games().some(game => game.matchIds.length && !matchFor(game) && game.at < oldest) ? items.length : null
    },
    needed => {
      if (needed !== null) feed.more()
    },
  )
  const add = async (folder: boolean) => {
    const reviewId = await companion.addGame(folder)
    // Reading a game takes a while, and the player may have left this page.
    if (reviewId && current) navigate(`/games/local-${reviewId}`)
  }
  const analyze = async (id: string) => {
    setAnalyzing(ids => [...ids, id])
    await companion.analyzeGame(id)
    setAnalyzing(ids => ids.filter(value => value !== id))
  }
  const exportTurns = (id: string) => {
    setTurns({ id, rows: null, failed: false })
    void invoke<SavedTurn[]>('companion_game_saves', { id })
      .then(rows => {
        if (!Array.isArray(rows)) throw new Error('Saved turns response is not a list')
        setTurns(open => (open?.id === id ? { id, rows, failed: false } : open))
      })
      .catch(error => {
        console.error('Saved turns could not be read', error)
        setTurns(open => (open?.id === id ? { id, rows: null, failed: true } : open))
      })
  }
  const remove = async () => {
    const id = deleting()!.id
    setDeleting({ id, tried: false })
    const done = await companion.deleteGame(id)
    setDeleting(open => (open?.id !== id ? open : done ? null : { id, tried: true }))
  }

  // Uploads and save requests sit on their game's row, and above the list when that row isn't shown.
  const uploadMatch = () => {
    const state = companionState()
    if (!state || state.upload.externalGameId || !hasUpload(state)) return null
    return state.upload.sessionId ?? state.association?.sessionId ?? null
  }
  const uploadShown = () => {
    const id = uploadMatch()
    return !!id && games().some(game => game.matchIds.includes(id))
  }
  const looseRequests = () =>
    requests().filter(request => !games().some(game => game.matchIds.includes(request.matchId)))
  const send = (request: SaveRequest) =>
    void companion.sendSave(request.id).then(sent => {
      if (sent) setRequests(rows => rows.filter(row => row.id !== request.id))
    })

  const exportTurn = (id: string) => {
    setTurns(open => open && { ...open, tried: true })
    void companion.export(id)
  }
  // Recording makes room by itself, so it is only full when nothing may be dropped.
  const full = () => !!companionState() && storageFull(companionState()!)

  const rowActions = (game: SavedGame) => {
    const running = () => game.analysis === 'running' || analyzing().includes(game.id)
    return (
      <>
        <Show when={!game.playing && game.analysis !== 'done'}>
          <Button
            variant="secondary"
            size="sm"
            disabled={running()}
            aria-busy={running() ? 'true' : undefined}
            onClick={() => void analyze(game.id)}
          >
            <span class={running() ? 'i-gg:spinner animate-spin' : 'i-ph-chart-line'} aria-hidden="true" />
            {t('saves_analyze')}
          </Button>
        </Show>
        <For each={requests().filter(request => game.matchIds.includes(request.matchId))}>
          {request => (
            <Button variant="secondary" size="sm" disabled={companionBusy()} onClick={() => send(request)}>
              {t('saves_send_turn', { turn: String(request.turn) })}
            </Button>
          )}
        </For>
        <Show when={uploadMatch() && game.matchIds.includes(uploadMatch()!)}>
          <Uploads />
        </Show>
      </>
    )
  }

  return (
    <div class="cu-page client-saves">
      <header class="client-saves-header">
        <h1>{t('saves')}</h1>
        <Show when={companionState() && recordingStatus(companionState()!)}>
          {status => (
            <>
              <span class="client-saves-recording" data-live={status().live || undefined} role="status">
                {t(status().label)}
              </span>
              <Show when={status().setup}>
                <A class={buttonClass('primary', 'sm')} href="/settings/recording">
                  {t('capture_button')}
                </A>
              </Show>
            </>
          )}
        </Show>
        <span class="client-saves-spacer" />
        <Menu
          label={t('saves_add')}
          items={[
            { label: t('saves_add_files'), icon: 'i-ph:file', onSelect: () => void add(false) },
            { label: t('saves_add_folder'), icon: 'i-ph:folder', onSelect: () => void add(true) },
          ]}
          trigger={trigger => (
            <Button variant="secondary" disabled={companionBusy()} {...trigger}>
              <span class="i-ph-plus" aria-hidden="true" />
              {t('saves_add')}
            </Button>
          )}
        />
        <IconButton label={t('recording')} onClick={() => navigate('/settings/recording')}>
          <span class="i-ph-gear" aria-hidden="true" />
        </IconButton>
      </header>
      <Show
        when={companionState()}
        fallback={
          <Show when={companionError()}>
            <StatusFailed />
          </Show>
        }
      >
        {state => (
          <div class="client-saves-notices">
            <Show when={!state().status.available}>
              <StatusFailed />
            </Show>
            <Show when={full()}>
              <p role="alert">{t(state().storage.keepForever ? 'archive_drive_full' : 'recording_storage_full')}</p>
            </Show>
            <Show when={!(full() && state().error?.code === 'storage_full') && state().error}>
              {error => <p role="alert">{companionText(error().code)}</p>}
            </Show>
            <Show when={state().issues.some(issue => issue !== 'StorageFull')}>
              <p role="status">{t('recording_gaps')}</p>
            </Show>
            <Show when={hasUpload(state()) && !uploadShown()}>
              <Uploads />
            </Show>
            <Show when={state().upload.code}>{code => <p role="status">{companionText(code())}</p>}</Show>
            <Show when={state().manualUploadPending}>
              <Button
                variant="secondary"
                disabled={companionBusy() || ['selecting', 'preparing', 'uploading'].includes(state().upload.state)}
                onClick={() => void companion.resumeFinishedGame()}
              >
                {t('recording_resume_finished')}
              </Button>
            </Show>
            <Show when={state().upload.externalGameId && props.externalGameHref?.(state().upload.externalGameId!)}>
              {href => <A href={href()}>{t('recording_open_game')}</A>}
            </Show>
            <Show when={state().exportId}>
              {id => (
                <Button variant="quiet" onClick={() => void companion.cancelExport(id())}>
                  {t('recording_cancel_export')}
                </Button>
              )}
            </Show>
            <For each={looseRequests()}>
              {request => (
                <Button variant="secondary" disabled={companionBusy()} onClick={() => send(request)}>
                  {t('recording_send_turn', { turn: String(request.turn), match: request.matchId })}
                </Button>
              )}
            </For>
            <UploadRecovery />
            <Show when={!(full() && companionError() === 'storage_full')}>
              <CompanionFeedback />
            </Show>
          </div>
        )}
      </Show>
      <Show when={saved.failed()}>
        <div class="client-saves-error" role="alert">
          <span>{t('saves_failed')}</span>
          <Button variant="secondary" size="sm" onClick={saved.retry}>
            {t('retry')}
          </Button>
        </div>
      </Show>
      <Show
        when={saved.list()}
        fallback={
          <Show when={!saved.failed() && (companionState() || !companionError())}>
            <SkeletonRows count={7} height={86} />
          </Show>
        }
      >
        {list => (
          <>
            <Show when={companionState()?.adding}>
              <SkeletonRows count={1} height={88} />
            </Show>
            <div class="cu-match-list client-saves-list">
              <For
                each={list().games}
                keyed={game => game.id}
                fallback={
                  <Show when={!list().reading} fallback={<SkeletonRows count={7} height={86} />}>
                    <p class="client-saves-empty">{t('saves_empty')}</p>
                  </Show>
                }
              >
                {game => (
                  <SaveRow
                    game={game()}
                    match={matchFor(game())}
                    playerId={playerId()}
                    actions={rowActions(game())}
                    onExport={() => void companion.exportGame(game().id)}
                    onExportTurn={() => exportTurns(game().id)}
                    onDelete={() => setDeleting({ id: game().id, tried: false })}
                  />
                )}
              </For>
            </div>
            <Show when={list().total > list().games.length}>
              <div class="client-saves-more">
                <Button variant="secondary" onClick={saved.more}>
                  {t('stats_show_more')}
                </Button>
              </div>
            </Show>
          </>
        )}
      </Show>
      <Habits />
      <Dialog
        open={!!deleting()}
        title={t('saves_delete_title')}
        closeLabel={t('close')}
        onClose={() => setDeleting(null)}
      >
        <p>{t('saves_delete_notice')}</p>
        <Show when={deleting()?.tried && companionError()}>{code => <p role="alert">{companionText(code())}</p>}</Show>
        <div class="client-actions">
          <Button variant="quiet" onClick={() => setDeleting(null)}>
            {t('cancel')}
          </Button>
          <Button variant="danger" disabled={companionBusy()} onClick={() => void remove()}>
            {t('saves_delete')}
          </Button>
        </div>
      </Dialog>
      <Dialog open={!!turns()} title={t('saves_export_turn')} closeLabel={t('close')} onClose={() => setTurns(null)}>
        <Show when={turns()?.failed}>
          <p role="alert">{t('saves_turns_failed')}</p>
        </Show>
        <Show when={turns() && !turns()!.rows && !turns()!.failed}>
          <SkeletonRows count={6} height={28} />
        </Show>
        <Show when={turns()?.tried && companionError()}>{code => <p role="alert">{companionText(code())}</p>}</Show>
        <ul class="client-saves-turns">
          <For each={turns()?.rows ?? []}>
            {save => (
              <li>
                <span class="cu-num">{save.turn == null ? '?' : `${t('stats_turn')} ${save.turn}`}</span>
                <span class="client-muted">
                  {new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(save.at)}
                </span>
                <Button variant="quiet" size="sm" disabled={companionBusy()} onClick={() => exportTurn(save.id)}>
                  {t('recording_export')}
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Dialog>
    </div>
  )
}

function StatusFailed() {
  return (
    <div class="client-saves-error" role="alert">
      <span>{t('recording_status_failed')}</span>
      <Button variant="secondary" size="sm" onClick={() => void retryCompanion()}>
        {t('retry')}
      </Button>
    </div>
  )
}

function hasUpload(state: CompanionState) {
  return !!(
    state.status.pending_uploads ||
    state.canonicalUploadPending ||
    state.upload.totalBytes ||
    ['preparing', 'uploading', 'completed'].includes(state.upload.state)
  )
}

function Uploads() {
  const megabytes = (bytes: number) =>
    new Intl.NumberFormat(locale(), { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 }).format(
      bytes / 1_000_000,
    )
  return (
    <Show when={companionState()}>
      {state => (
        <div class="client-saves-upload">
          <Show when={state().status.pending_uploads || state().canonicalUploadPending}>
            <Button variant="secondary" size="sm" disabled={companionBusy()} onClick={() => void companion.upload()}>
              {t(state().canonicalUploadPending ? 'recording_resume_upload' : 'recording_upload_match')}
            </Button>
          </Show>
          <Show when={state().upload.state === 'preparing' || state().upload.state === 'uploading'}>
            <Button variant="quiet" size="sm" onClick={() => void companion.cancelUpload()}>
              {t('recording_pause_upload')}
            </Button>
          </Show>
          <Show when={state().upload.totalBytes}>
            <progress
              max={state().upload.totalBytes}
              value={state().upload.sentBytes}
              aria-label={t('recording_uploads')}
            />
            <span class="client-muted">
              {megabytes(state().upload.sentBytes)} / {megabytes(state().upload.totalBytes)}
            </span>
          </Show>
          <Show when={state().upload.state === 'completed'}>
            <p role="status">{t('recording_upload_completed')}</p>
          </Show>
        </div>
      )}
    </Show>
  )
}
export default LocalSavesPage
