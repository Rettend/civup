import type { MessageKey } from '../../client/i18n'
import type { InstalledMod, ModCheckItem, ModCheckReport, RequiredModKey, RequiredModResult } from '@civup/game'
import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { compareMods, formatModVersion, isModCheckProblem, isRequiredMod, requiredMods } from '@civup/game'
import { t } from '../../client/i18n'
import { companion, companionState, componentOperationBusy } from '../../platform/companion'
import { bgeState, localCheck, modCheckRunning, runModCheck } from '../../platform/mod-check'
import { SkeletonRows } from '../stats/Figures'
import { Button } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import { IconButton } from '../ui/IconButton'
import { Tooltip } from '../ui/Tooltip'
import './mod-check.css'

type Tone = 'ok' | 'warning' | 'problem' | 'off'

const ITEM_KEYS: Record<ModCheckItem, MessageKey> = {
  'bbg-missing': 'mod_check_bbg_missing',
  'bbg-off': 'mod_check_bbg_off',
  'bbg-version': 'mod_check_bbg_version',
  'mph-missing': 'mod_check_mph_missing',
  'mph-off': 'mod_check_mph_off',
  'bbm-missing': 'mod_check_bbm_missing',
  'bbm-off': 'mod_check_bbm_off',
  'huts-missing': 'mod_check_huts_missing',
  'huts-off': 'mod_check_huts_off',
  'extra-mods': 'mod_check_extra_mods',
  'mods-unreadable': 'mod_check_mods_unreadable',
  'bge-missing': 'mod_check_bge_missing',
  'bge-update': 'mod_check_bge_update',
  'logging-off': 'mod_check_logging_off',
}

export function modCheckItemLabel(item: ModCheckItem): string {
  return t(ITEM_KEYS[item])
}

export function StatusIcon(props: { tone: Tone; label?: string }) {
  return (
    <span
      class={[
        'cu-modcheck-status',
        `cu-modcheck-${props.tone}`,
        props.tone === 'ok'
          ? 'i-ph-check-circle-fill'
          : props.tone === 'warning'
            ? 'i-ph-warning-circle-fill'
            : props.tone === 'problem'
              ? 'i-ph-x-circle-fill'
              : 'i-ph-minus-circle',
      ]}
      role={props.label ? 'img' : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : 'true'}
    />
  )
}

/** A seat's mod check: one icon, with what is wrong in the tooltip. Nothing for players without the desktop app. */
export function ModCheckMark(props: { report: ModCheckReport | undefined }) {
  return (
    <Show when={props.report}>
      {report => {
        const tone = (): Tone => report().status
        const label = () =>
          report().items.length ? report().items.map(modCheckItemLabel).join(', ') : t('mod_check_ok')
        return (
          <Tooltip
            content={
              <Show when={report().items.length} fallback={t('mod_check_ok')}>
                <ul class="cu-modcheck-tip">
                  <For each={report().items}>
                    {item => (
                      <li>
                        <StatusIcon tone={isModCheckProblem(item) ? 'problem' : 'warning'} />
                        {modCheckItemLabel(item)}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            }
          >
            {trigger => (
              <span
                {...trigger}
                tabindex={0}
                role="img"
                aria-label={`${t('mod_check_title')}: ${label()}`}
                data-mod-check={tone()}
                class={['cu-modcheck-mark', `cu-modcheck-${tone()}`, 'i-ph-puzzle-piece-fill']}
              />
            )}
          </Tooltip>
        )
      }}
    </Show>
  )
}

function Row(props: {
  icon: string
  label: string
  value?: JSX.Element
  tone: Tone
  tip?: JSX.Element
  action?: JSX.Element
}) {
  return (
    <li class="cu-modcheck-row" data-tone={props.tone}>
      <span class={['cu-modcheck-icon', props.icon]} aria-hidden="true" />
      <span class="cu-modcheck-label">{props.label}</span>
      <span class="cu-modcheck-value">
        <Show when={props.tip} fallback={props.value}>
          <Tooltip content={props.tip}>
            {trigger => (
              <span {...trigger} tabindex={0} class="cu-modcheck-more">
                {props.value}
              </span>
            )}
          </Tooltip>
        </Show>
      </span>
      <span class="cu-modcheck-action">{props.action}</span>
      <StatusIcon tone={props.tone} />
    </li>
  )
}

const MOD_ICONS: Record<RequiredModKey, string> = {
  bbg: 'i-ph-scales',
  mph: 'i-ph-users-three',
  bbm: 'i-ph-map-trifold',
  huts: 'i-ph-tipi',
}
const MOD_NAMES: Record<RequiredModKey, string> = {
  bbg: 'BBG',
  mph: 'MPH',
  bbm: 'BBM',
  huts: 'Goody Huts',
}

function modRow(result: RequiredModResult) {
  const tone: Tone =
    result.state === 'ok' ? 'ok' : result.key === 'bbm' || result.key === 'huts' ? 'warning' : 'problem'
  const value =
    result.state === 'missing'
      ? t('mod_check_missing')
      : result.state === 'off'
        ? t('mod_check_off')
        : result.state === 'version' && result.expected != null
          ? t('mod_check_needs', { version: formatModVersion(result.key, result.expected) })
          : result.found != null
            ? formatModVersion(result.key, result.found)
            : t('mod_check_on')
  return { tone, value }
}

function ModList(props: { mods: readonly InstalledMod[] }) {
  return (
    <ul class="cu-modcheck-tip">
      <For each={props.mods}>{mod => <li>{mod.name}</li>}</For>
    </ul>
  )
}

/** The local check: Civ install, BGE, game connection, logs and mods, each with a fix when the app can do it. */
export function ModCheckPanel() {
  onSettled(() => {
    void runModCheck({ latest: true })
  })
  const check = localCheck
  const busy = () => modCheckRunning() || componentOperationBusy()
  const running = () => companionState()?.game.gameRunning === true
  const logging = () => {
    const options = companionState()?.captureOptions
    return options ? options.logging : (check()?.logging ?? null)
  }
  const version = () => {
    const installation = check()?.installation
    const game = companionState()?.game
    if (installation?.installedVersion) return installation.installedVersion
    if (installation?.installedByHand) return game?.connected ? (game.dllVersion ?? null) : null
    return null
  }
  const bge = () => {
    const value = check()
    return value ? bgeState(value) : null
  }
  const comparison = createMemo(() => {
    const mods = check()?.mods
    return mods ? compareMods(mods, requiredMods()) : null
  })
  const uiMods = () => check()?.mods?.filter(mod => mod.enabled && !mod.gameplay && !isRequiredMod(mod)) ?? []
  const refresh = () => void runModCheck()
  const custom = () => check()?.installation?.customBuild === true
  const [confirmBuild, setConfirmBuild] = createSignal<string | null>(null)
  const replaceBuild = async () => {
    const folder = confirmBuild()
    setConfirmBuild(null)
    const result = await companion.component({ kind: 'check' })
    if (result?.release && result.installation?.customBuild && result.installation.gameDir === folder) {
      await companion.component({
        kind: 'replace',
        release_id: result.release.id,
        game_dir: result.installation.gameDir,
      })
    }
    refresh()
  }
  const fixBge = async () => {
    let release = (await companion.component({ kind: 'check' }))?.release
    if (!release) return refresh()
    if (!release.downloaded)
      release = (await companion.component({ kind: 'download', release_id: release.id }))?.release
    if (!release?.downloaded) return refresh()
    if (bge()?.installed || check()?.installation?.state === 'repair_required')
      await companion.component({ kind: 'update', release_id: release.id })
    else await companion.component({ kind: 'install', release_id: release.id, acknowledge_unverified_originals: false })
    refresh()
  }
  return (
    <section class="cu-modcheck" aria-busy={modCheckRunning() ? 'true' : 'false'}>
      <header class="cu-modcheck-head">
        <h2>{t('mod_check_title')}</h2>
        <IconButton
          label={t('refresh')}
          variant="plain"
          size="sm"
          disabled={busy()}
          onClick={() => void runModCheck({ latest: true, force: true })}
        >
          <span class={['i-ph-arrows-clockwise-bold', modCheckRunning() && 'cu-modcheck-spin']} aria-hidden="true" />
        </IconButton>
      </header>
      <Show when={check()} fallback={<SkeletonRows count={9} height={34} />}>
        <ul class="cu-modcheck-list">
          <Row
            icon="i-ph-game-controller"
            label={t('mod_check_game')}
            tone={check()?.installation ? 'ok' : 'warning'}
            value={check()?.installation ? undefined : t('mod_check_game_missing')}
            action={
              <Show when={!check()?.installation}>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy()}
                  onClick={() => void companion.chooseGame().then(refresh)}
                >
                  {t('component_choose_game')}
                </Button>
              </Show>
            }
          />
          <Show when={check()?.installation}>
            <Row
              icon="i-ph-cpu"
              label={t('mod_check_bge')}
              tone={!bge()?.installed ? 'warning' : bge()?.update ? 'warning' : 'ok'}
              value={
                <>
                  {version() ?? (bge()?.installed ? undefined : t('mod_check_missing'))}
                  <Show when={custom()}>
                    <span class="cu-modcheck-sub">{t('component_custom')}</span>
                  </Show>
                  <Show
                    when={
                      !custom() &&
                      check()?.release &&
                      (version() || !bge()?.installed) &&
                      check()?.release?.version !== version()
                    }
                  >
                    <span class="cu-modcheck-sub">
                      {t('mod_check_latest', { version: check()?.release?.version ?? '' })}
                    </span>
                  </Show>
                </>
              }
              action={
                <Show when={custom() || !bge()?.installed || bge()?.update}>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy() || running()}
                    onClick={() => (custom() ? setConfirmBuild(check()?.installation?.gameDir ?? null) : void fixBge())}
                  >
                    {t(custom() ? 'component_replace' : bge()?.installed ? 'component_update' : 'component_install')}
                  </Button>
                </Show>
              }
            />
          </Show>
          <Row
            icon="i-ph-file-text"
            label={t('mod_check_logging')}
            tone={logging() === false ? 'warning' : logging() ? 'ok' : 'off'}
            value={logging() ? t('mod_check_on') : logging() === false ? t('mod_check_off') : undefined}
            action={
              <Show when={logging() === false}>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy() || running()}
                  onClick={() => void companion.enableCapture().then(refresh)}
                >
                  {t('mod_check_turn_on')}
                </Button>
              </Show>
            }
          />
          <Show
            when={comparison()}
            fallback={
              <Show when={check()}>
                <Row icon="i-ph-puzzle-piece" label={t('mod_check_unreadable')} tone="warning" />
              </Show>
            }
          >
            {result => (
              <>
                <For each={result().required}>
                  {mod => {
                    const row = () => modRow(mod)
                    return (
                      <Row icon={MOD_ICONS[mod.key]} label={MOD_NAMES[mod.key]} tone={row().tone} value={row().value} />
                    )
                  }}
                </For>
                <Row
                  icon="i-ph-puzzle-piece"
                  label={t('mod_check_other')}
                  tone={result().extra.length ? 'problem' : 'ok'}
                  value={result().extra.length ? String(result().extra.length) : t('mod_check_none')}
                  tip={result().extra.length ? <ModList mods={result().extra} /> : undefined}
                />
                <Row
                  icon="i-ph-layout"
                  label={t('mod_check_ui_mods')}
                  tone="off"
                  value={uiMods().length ? String(uiMods().length) : t('mod_check_none')}
                  tip={uiMods().length ? <ModList mods={uiMods()} /> : undefined}
                />
              </>
            )}
          </Show>
        </ul>
      </Show>
      <Dialog
        open={!!confirmBuild() && custom() && confirmBuild() === check()?.installation?.gameDir}
        title={t('component_replace_confirmation')}
        closeLabel={t('close')}
        onClose={() => setConfirmBuild(null)}
      >
        <div class="client-actions">
          <Button variant="quiet" onClick={() => setConfirmBuild(null)}>
            {t('cancel')}
          </Button>
          <Button variant="primary" disabled={busy() || running()} onClick={() => void replaceBuild()}>
            {t('component_replace')}
          </Button>
        </div>
      </Dialog>
    </section>
  )
}
