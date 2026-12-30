import type { ComponentAction, ComponentResult } from '../platform/companion'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { SkeletonRows } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { Switch } from '../components/ui/Switch'
import { companion, companionError, componentOperationBusy, companionState } from '../platform/companion'
import { installAdoptsExistingFiles } from '../platform/component-install'
import { isDesktop } from '../platform/desktop-platform'
import { localCheck, runModCheck } from '../platform/mod-check'
import { shownPath } from '../platform/shown-path'
import { GameFeedback } from './CompanionFeedback'
import { GameConnectionSettings } from './GameConnectionSettings'
import { t } from './i18n'

export function ComponentSettings() {
  const [value, setValue] = createSignal<ComponentResult>({})
  const [confirming, setConfirming] = createSignal<'install' | 'remove' | null>(null)
  const [acknowledged, setAcknowledged] = createSignal(false)
  const accept = (result: ComponentResult | null | undefined, selected = false) => {
    if (!result) return
    if (result.installation?.update === 'available' && result.release) void runModCheck({ latest: true })
    else if (result.completed || result.detection) void runModCheck()
    setValue(previous => ({
      ...(selected ? {} : previous),
      ...result,
      completed: result.completed ?? false,
      inspectionError: result.inspectionError ?? null,
    }))
    setConfirming(null)
    setAcknowledged(false)
  }
  const run = (action: ComponentAction) => void companion.component(action).then(result => accept(result))
  // A clean game needs no confirmation; ask for it if the folder changed since it was inspected.
  const install = (release_id: string) =>
    void companion.component({ kind: 'install', release_id, acknowledge_unverified_originals: false }).then(result => {
      if (result) accept(result)
      else if (companionError() === 'component_consent_required') setConfirming('install')
    })
  const busy = () => componentOperationBusy()
  const byHand = () => !!value().installation?.installedByHand
  const version = () => {
    const game = companionState()?.game
    return value().installation?.installedVersion ?? (byHand() && game?.connected ? (game.dllVersion ?? null) : null)
  }
  const repair = () => value().installation?.state === 'repair_required'
  const managed = () => value().installation?.state === 'installed' || repair()
  const recovery = () => value().installation?.state === 'recovery_required' || !!value().installation?.recoveryPending
  const releaseAction = () =>
    repair() ||
    (!managed() && !(version() && version() === value().release?.version)) ||
    !['current', 'older_release'].includes(value().installation?.update ?? '')
  const running = () => companionState()?.game.gameRunning === true
  const mutable = () => !!value().installation && !busy() && !recovery() && !running()
  const folder = createMemo(() => (isDesktop() ? (companionState()?.preferences.gameFolder ?? null) : null))
  createEffect(
    () => localCheck()?.installation,
    installation => {
      if (!installation || installation.gameDir !== untrack(folder)) return
      const previous = untrack(value).installation
      if (
        previous &&
        (previous.installedVersion !== installation.installedVersion ||
          previous.state !== installation.state ||
          previous.customBuild !== installation.customBuild)
      )
        accept({ installation }, true)
    },
  )
  const [checked, setChecked] = createSignal<string | null>(null)
  const waiting = () =>
    !value().installation && ((!companionState() && !companionError()) || (folder() && checked() !== folder()))
  createEffect(folder, path => {
    setChecked(null)
    if (!path) return
    let current = true
    void runModCheck().then(check => {
      if (!current) return
      setChecked(path)
      if (check?.installation) accept({ installation: check.installation })
    })
    return () => {
      current = false
    }
  })
  return (
    <Show when={isDesktop()}>
      <h2>{t('component_title')}</h2>
      <Show when={!waiting()} fallback={<SkeletonRows count={4} height={32} />}>
        <Show when={value().installation} fallback={<p>{t('component_choose_first')}</p>}>
          {installation => <p class="client-path">{shownPath(installation().gameDir)}</p>}
        </Show>
        <div class="client-actions">
          <Show when={!value().installation}>
            <Button variant="secondary" disabled={busy()} onClick={() => run({ kind: 'detect' })}>
              {t('component_detect')}
            </Button>
          </Show>
          <Button
            variant="quiet"
            disabled={busy()}
            onClick={() =>
              void companion.chooseGame().then(result => {
                accept(result, true)
                if (result) void runModCheck()
              })
            }
          >
            {t('component_choose_game')}
          </Button>
        </div>
        <Show when={value().detection?.candidates.length && !value().installation}>
          <p>{t('component_found')}</p>
          <ul class="client-path">
            <For each={value().detection?.candidates ?? []}>{candidate => <li>{shownPath(candidate.gameDir)}</li>}</For>
          </ul>
        </Show>
        <Show when={value().installation && !value().installation?.customBuild}>
          <Show when={version() || byHand()}>
            <p>
              {t('component_installed')}
              <Show when={version()}>{shown => <> {shown()}</>}</Show>
            </p>
          </Show>
          <Show when={repair()}>
            <p role="status">{t('component_repair_required')}</p>
          </Show>
          <Show
            when={recovery()}
            fallback={
              <>
                <p class="client-muted">{t(running() ? 'component_running' : 'component_loaded_notice')}</p>
                <Button variant="secondary" disabled={busy()} onClick={() => run({ kind: 'check' })}>
                  {t('component_check')}
                </Button>
                <Show when={value().release && !releaseAction()}>
                  <p role="status">{t('updates_current')}</p>
                </Show>
                <Show when={value().release && releaseAction() ? value().release : undefined}>
                  {release => (
                    <>
                      <p>
                        {t('component_available')} {release().version}
                      </p>
                      <div class="client-actions">
                        <Show
                          when={!release().downloaded}
                          fallback={
                            <Show when={confirming() !== 'install'}>
                              <Button
                                variant="primary"
                                disabled={!mutable()}
                                onClick={() => {
                                  if (managed() || (byHand() && value().installation?.update === 'available'))
                                    run({ kind: 'update', release_id: release().id })
                                  else if (installAdoptsExistingFiles(value().installation)) setConfirming('install')
                                  else install(release().id)
                                }}
                              >
                                {t(managed() || byHand() ? 'component_update' : 'component_install')}
                              </Button>
                            </Show>
                          }
                        >
                          <Button
                            variant="primary"
                            disabled={busy()}
                            onClick={() => run({ kind: 'download', release_id: release().id })}
                          >
                            {t('component_download')}
                          </Button>
                        </Show>
                      </div>
                      <Show when={confirming() === 'install' && !managed()}>
                        <div class="client-component-confirm">
                          <Switch
                            label={t('component_originals_notice')}
                            checked={acknowledged()}
                            disabled={busy()}
                            onChange={setAcknowledged}
                          />
                          <div class="client-actions">
                            <Button
                              variant="primary"
                              disabled={!mutable() || !acknowledged()}
                              onClick={() =>
                                run({
                                  kind: 'install',
                                  release_id: release().id,
                                  acknowledge_unverified_originals: acknowledged(),
                                })
                              }
                            >
                              {t('component_install')}
                            </Button>
                            <Button variant="quiet" disabled={busy()} onClick={() => setConfirming(null)}>
                              {t('cancel')}
                            </Button>
                          </div>
                        </div>
                      </Show>
                    </>
                  )}
                </Show>
                <Show when={managed()}>
                  <Show
                    when={confirming() === 'remove'}
                    fallback={
                      <Button variant="danger" disabled={!mutable()} onClick={() => setConfirming('remove')}>
                        {t('component_remove')}
                      </Button>
                    }
                  >
                    <div class="client-component-confirm">
                      <p>{t('component_remove_confirmation')}</p>
                      <div class="client-actions">
                        <Button variant="danger" disabled={!mutable()} onClick={() => run({ kind: 'remove' })}>
                          {t('component_remove')}
                        </Button>
                        <Button variant="quiet" disabled={busy()} onClick={() => setConfirming(null)}>
                          {t('cancel')}
                        </Button>
                      </div>
                    </div>
                  </Show>
                </Show>
              </>
            }
          >
            <p role="alert">{t('component_recovery_required')}</p>
            <Button variant="primary" disabled={busy() || running()} onClick={() => run({ kind: 'recover' })}>
              {t('component_recover')}
            </Button>
            <Show when={running()}>
              <p>{t('component_running')}</p>
            </Show>
          </Show>
        </Show>
        <Show when={value().completed}>
          <p role="status">
            {t(value().inspectionError ? 'component_completed_inspection_failed' : 'component_completed')}
          </p>
        </Show>
      </Show>
      <GameFeedback />
      <GameConnectionSettings />
    </Show>
  )
}
