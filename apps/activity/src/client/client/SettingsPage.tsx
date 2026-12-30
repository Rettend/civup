import type { AiToolsState } from '../platform/ai-tools'
import type { LanguagePreference, MotionPreference } from './preferences'
import { useParams } from '@solidjs/router'
import { invoke } from '@tauri-apps/api/core'
import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch } from 'solid-js'
import { ModCheckPanel } from '../components/mod-check/ModCheck'
import { SkeletonRows } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { Dropdown } from '../components/ui/Dropdown'
import { Slider } from '../components/ui/Slider'
import { Switch as Toggle } from '../components/ui/Switch'
import { aiTools } from '../platform/ai-tools'
import { isDesktop } from '../platform/desktop-platform'
import { nativeUpdates } from '../platform/native-updates'
import { setUiScale, UI_SCALE_MAX, UI_SCALE_MIN, UI_SCALE_STEP, uiScale } from '../stores/ui-store'
import { AccountPanel } from './AccountPanel'
import { ComponentSettings } from './ComponentSettings'
import { t } from './i18n'
import { A } from './Link'
import { NotificationSettings } from './NotificationSettings'
import { OverlaySettings } from './OverlaySettings'
import { chooseLanguage, chooseMotion, languagePreference, languages, motionPreference } from './preferences'
import { RecordingSettings } from './RecordingSettings'
import { SocialPrivacySettings } from './SocialPanel'
import { UpdatesPanel } from './UpdatesPanel'
import { VoiceSettings } from './VoiceSettings'
import '../components/stats/stats.css'
import './settings.css'

const languageNames = {
  en: 'English',
  de: 'Deutsch',
  fr: 'Français',
  ja: '日本語',
  ko: '한국어',
  zh: '简体中文',
  ru: 'Русский',
}

function StartupSetting() {
  const [enabled, setEnabled] = createSignal<boolean | null>()
  const [saving, setSaving] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  onSettled(() => {
    if (!isDesktop()) return
    void invoke<boolean>('start_with_windows').then(setEnabled, error => {
      console.error('Could not read Windows startup setting', error)
      setEnabled(null)
    })
  })
  const change = async (value: boolean) => {
    const previous = enabled()
    setFailed(false)
    setSaving(true)
    setEnabled(value)
    try {
      setEnabled(await invoke<boolean>('set_start_with_windows', { enabled: value }))
    } catch (error) {
      setEnabled(previous)
      setFailed(true)
      console.error('Could not change Windows startup setting', error)
    } finally {
      setSaving(false)
    }
  }
  return (
    <Show
      when={typeof enabled() === 'boolean'}
      fallback={
        <Show when={isDesktop() && enabled() === undefined}>
          <SkeletonRows count={1} height={38} />
        </Show>
      }
    >
      <Toggle
        label={t('start_with_windows')}
        checked={enabled() === true}
        disabled={saving()}
        onChange={value => void change(value)}
      />
      <Show when={failed()}>
        <p role="alert">{t('start_with_windows_failed')}</p>
      </Show>
    </Show>
  )
}

export default function SettingsPage() {
  const params = useParams<{ section?: string }>()
  // A failed status read is not evidence that this build lacks an updater.
  const [updater, setUpdater] = createSignal<boolean | null>(null)
  onSettled(() => {
    if (!isDesktop()) return
    let disposed = false
    void nativeUpdates.status().then(
      status => {
        if (!disposed) setUpdater(status.configured)
      },
      error => {
        console.error('Could not read application update capability', error)
        if (!disposed) setUpdater(true)
      },
    )
    return () => {
      disposed = true
    }
  })
  const sections = createMemo(() => [
    { id: 'appearance', label: t('appearance') },
    { id: 'language', label: t('language') },
    { id: 'account', label: t('account') },
    { id: 'privacy', label: t('settings_privacy') },
    { id: 'voice', label: t('voice') },
    { id: 'notifications', label: t('social_notifications') },
    ...(isDesktop()
      ? [
          { id: 'recording', label: t('recording') },
          { id: 'game', label: t('settings_game') },
          ...(updater() === true ? [{ id: 'updates', label: t('updates_title') }] : []),
        ]
      : []),
  ])
  const active = () =>
    isDesktop() && params.section === 'updates' && updater() === null
      ? 'updates'
      : (sections().find(section => section.id === params.section)?.id ?? 'appearance')
  const [ai, setAi] = createSignal<AiToolsState>({ on: false, running: false, port: 0, error: null, apps: [] })
  const [confirm, setConfirm] = createSignal(false)
  const [actionFailed, setActionFailed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let request = 0
  const run = async (action: 'state' | 'enable' | 'disable' | 'copySetup') => {
    const id = ++request
    if (action !== 'state') {
      setConfirm(false)
      clearTimeout(timer)
      setCopied(false)
    }
    setBusy(true)
    try {
      if (action === 'copySetup') {
        await aiTools.copySetup()
        if (id !== request) return
        setActionFailed(false)
        setCopied(true)
        timer = setTimeout(() => setCopied(false), 2000)
      } else {
        const state = await (action === 'state' ? aiTools.state() : aiTools.enable(action === 'enable'))
        if (id !== request) return
        setAi(state)
        setActionFailed(false)
      }
    } catch {
      if (id === request) setActionFailed(true)
    } finally {
      if (id === request) setBusy(false)
    }
  }
  const privacyOpen = createMemo(() => isDesktop() && active() === 'privacy')
  createEffect(privacyOpen, visible => {
    if (!visible) return
    const refresh = () => {
      if (!busy()) void run('state')
    }
    void run('state')
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      setCopied(false)
      request++
      clearTimeout(timer)
      setConfirm(false)
    }
  })
  return (
    <div class="cu-page client-settings">
      <h1>{t('settings')}</h1>
      <div class="client-settings-layout">
        <nav class="client-settings-nav" aria-label={t('settings_sections')}>
          <For each={sections()} keyed={section => section.id}>
            {section => (
              <A href={`/settings/${section().id}`} aria-current={active() === section().id ? 'page' : undefined}>
                {section().label}
              </A>
            )}
          </For>
        </nav>
        <div class="client-settings-content">
          <Switch>
            <Match when={active() === 'appearance'}>
              <section>
                <h2>{t('appearance')}</h2>
                <Dropdown
                  label={t('animations')}
                  value={motionPreference()}
                  tone="neutral"
                  options={[
                    { value: 'system', label: t('system') },
                    { value: 'full', label: t('animations_on') },
                    { value: 'reduced', label: t('animations_off') },
                  ]}
                  onChange={value => chooseMotion(value as MotionPreference)}
                />
                <div class="client-setting-row">
                  <span>{t('settings_ui_scale')}</span>
                  <div class="client-settings-scale">
                    <Slider
                      ariaLabel={t('settings_ui_scale')}
                      min={UI_SCALE_MIN}
                      max={UI_SCALE_MAX}
                      step={UI_SCALE_STEP}
                      value={uiScale()}
                      onInput={setUiScale}
                    />
                    <output>{uiScale()}%</output>
                  </div>
                </div>
                <StartupSetting />
              </section>
            </Match>
            <Match when={active() === 'language'}>
              <section>
                <h2>{t('language')}</h2>
                <Dropdown
                  label={t('language')}
                  value={languagePreference()}
                  tone="neutral"
                  options={[
                    { value: 'automatic', label: t('automatic') },
                    ...languages.map(value => ({ value, label: languageNames[value] })),
                  ]}
                  onChange={value => chooseLanguage(value as LanguagePreference)}
                />
              </section>
            </Match>
            <Match when={active() === 'account'}>
              <section>
                <h2>{t('account')}</h2>
                <AccountPanel />
              </section>
            </Match>
            <Match when={active() === 'privacy'}>
              <SocialPrivacySettings />
              <Show when={isDesktop()}>
                <section class="mt-4">
                  <Toggle
                    label={t('ai_apps_allow')}
                    checked={ai().on}
                    disabled={busy()}
                    onChange={on => (on ? setConfirm(true) : void run('disable'))}
                  />
                  <For each={ai().on ? ai().apps : ai().apps.filter(app => app.leftover)}>
                    {app => (
                      <div class="client-setting-row text-xs font-medium min-h-5.5 !py-0 !border-b-0">
                        <span class="text-fg-muted">{app.name}</span>
                        <span>
                          {t(
                            !ai().on
                              ? 'ai_apps_disconnect_failed'
                              : !app.connected
                                ? 'not_connected'
                                : app.restart
                                  ? 'ai_apps_restart'
                                  : 'ai_apps_connected',
                          )}
                        </span>
                      </div>
                    )}
                  </For>
                  <Show when={ai().on}>
                    <div class="client-actions">
                      <Button
                        class="-ml-[15px]"
                        variant="quiet"
                        disabled={busy() || !ai().running}
                        onClick={() => void run('copySetup')}
                      >
                        {t(copied() ? 'ai_apps_copied' : 'ai_apps_copy')}
                      </Button>
                    </div>
                  </Show>
                  <Show when={ai().error || actionFailed()}>
                    <p class="social-error" role="alert">
                      {t(ai().error === 'port_taken' ? 'ai_apps_blocked' : 'recording_action_failed')}
                    </p>
                  </Show>
                  <Dialog
                    open={confirm()}
                    title={t('ai_apps_allow')}
                    closeLabel={t('close')}
                    onClose={() => setConfirm(false)}
                  >
                    <p>{t('ai_apps_notice')}</p>
                    <div class="client-actions">
                      <Button variant="quiet" onClick={() => setConfirm(false)}>
                        {t('cancel')}
                      </Button>
                      <Button variant="primary" disabled={busy()} onClick={() => void run('enable')}>
                        {t('mod_check_turn_on')}
                      </Button>
                    </div>
                  </Dialog>
                </section>
              </Show>
            </Match>
            <Match when={active() === 'voice'}>
              <VoiceSettings />
            </Match>
            <Match when={active() === 'notifications'}>
              <NotificationSettings />
            </Match>
            <Match when={active() === 'recording'}>
              <section>
                <RecordingSettings />
              </section>
            </Match>
            <Match when={active() === 'game'}>
              <ModCheckPanel />
              <section>
                <ComponentSettings />
              </section>
              <OverlaySettings />
            </Match>
            <Match when={active() === 'updates'}>
              <section>
                <UpdatesPanel onConfigured={setUpdater} />
              </section>
            </Match>
          </Switch>
        </div>
      </div>
    </div>
  )
}
