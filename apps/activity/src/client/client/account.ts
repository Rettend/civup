import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createSignal } from 'solid-js'
import { relayDevLog } from '../lib/dev-log'
import { isDesktop } from '../platform/desktop-platform'

export interface AccountUser {
  accountId: string
  playerId: string
  discordId: string
  displayName: string
  avatarUrl: string | null
  steamId: string | null
  isModerator: boolean
}
interface AccountSession {
  user: AccountUser | null
  configured?: boolean
}
const [account, setAccount] = createSignal<AccountUser | null>(null)
const [accountConfigured, setAccountConfigured] = createSignal<boolean | null>(null)
const [accountBusy, setAccountBusy] = createSignal(false)
const [accountHandoff, setAccountHandoff] = createSignal(false)
const [accountFailed, setAccountFailed] = createSignal(false)
export { account, accountConfigured, accountBusy, accountHandoff, accountFailed }
let refreshVersion = 0
let actionVersion = 0
let activeUnlinkRequestId: string | null = null

export async function refreshAccount() {
  const version = ++refreshVersion
  try {
    let value: AccountSession
    if (isDesktop()) {
      value = await invoke<AccountSession>('account_session')
    } else {
      const response = await fetch('/api/account/session', {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json'))
        throw new Error('Account check unavailable')
      value = (await response.json()) as AccountSession
    }
    if (version !== refreshVersion) return
    setAccount(value.user)
    setAccountConfigured(value.configured !== false)
    setAccountFailed(false)
    if (isDesktop()) {
      relayDevLog('info', 'Desktop account checked', {
        signedIn: value.user !== null,
        configured: value.configured !== false,
      })
    }
  } catch (error) {
    console.error('Account session unavailable', error)
    if (version === refreshVersion) setAccountFailed(true)
  }
}

export async function initializeAccount() {
  const cleanups: (() => void)[] = []
  if (isDesktop()) {
    cleanups.push(
      await listen('account-changed', () => {
        relayDevLog('info', 'Desktop account change received')
        setAccountBusy(false)
        setAccountHandoff(false)
        void refreshAccount()
      }),
    )
    cleanups.push(
      await listen('account-error', () => {
        relayDevLog('info', 'Desktop sign-in error received')
        setAccountBusy(false)
        setAccountHandoff(false)
        setAccountFailed(true)
      }),
    )
    relayDevLog('info', 'Desktop account listeners ready')
  }
  await refreshAccount()
  return () => cleanups.forEach(cleanup => cleanup())
}

export async function beginAccount(linkSteam = false) {
  if (accountBusy()) return
  setAccountBusy(true)
  setAccountHandoff(true)
  setAccountFailed(false)
  const version = ++actionVersion
  try {
    if (isDesktop()) {
      relayDevLog('info', linkSteam ? 'Desktop Steam linking started' : 'Desktop sign-in started')
      const generation = await invoke<number>('account_prepare')
      if (version !== actionVersion) return
      await invoke('account_begin', { linkSteam, generation })
      if (version === actionVersion) relayDevLog('info', 'Desktop browser handoff opened')
      return
    }
    const params = new URLSearchParams({ redirectTo: '/settings/account' })
    const path = `/api/account/${linkSteam ? 'link/steam' : 'discord'}`
    if (!linkSteam) {
      window.location.assign(`${path}?${params}`)
      return
    }
    params.set('redirect', 'false')
    const response = await fetch(`${path}?${params}`, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) throw new Error('Account linking unavailable')
    const value = (await response.json()) as { url?: string }
    const target = new URL(value.url ?? '')
    if (
      target.origin !== 'https://steamcommunity.com' ||
      target.pathname !== '/openid/login' ||
      target.username ||
      target.password ||
      target.searchParams.has('token')
    )
      throw new Error('Invalid account linking destination')
    window.location.assign(target.href)
  } catch (error) {
    if (version !== actionVersion) return
    console.error('Account handoff failed', error)
    setAccountBusy(false)
    setAccountHandoff(false)
    setAccountFailed(true)
  }
}

export async function endAccount(unlinkSteam = false) {
  if (unlinkSteam && accountBusy()) return
  const version = ++actionVersion
  ++refreshVersion
  setAccountBusy(true)
  setAccountHandoff(false)
  setAccountFailed(false)
  try {
    if (isDesktop()) {
      if (unlinkSteam) {
        const id = crypto.randomUUID()
        activeUnlinkRequestId = id
        try {
          await invoke('client_prepare', { id })
          if (version !== actionVersion) return
          await invoke('account_unlink_steam', { id })
        } finally {
          if (activeUnlinkRequestId === id) activeUnlinkRequestId = null
          void invoke('client_cancel', { id }).catch(() => {})
        }
      } else {
        await invoke('account_sign_out')
      }
    } else {
      const response = await fetch(`/api/account/${unlinkSteam ? 'unlink/steam' : 'signout'}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      if (!response.ok) throw new Error('Account action failed')
    }
    if (version !== actionVersion) return
    if (!unlinkSteam) setAccount(null)
    await refreshAccount()
  } catch (error) {
    if (version !== actionVersion) return
    console.error('Account action failed', error)
    setAccountFailed(true)
  } finally {
    if (version === actionVersion) setAccountBusy(false)
  }
}

export async function cancelAccount() {
  const version = ++actionVersion
  ++refreshVersion
  setAccountBusy(false)
  setAccountHandoff(false)
  try {
    if (isDesktop()) {
      // Do not wait for the unlink RPC to settle before cancelling its native
      // reservation. This cannot undo a request the server already accepted.
      const unlink = activeUnlinkRequestId ? invoke('client_cancel', { id: activeUnlinkRequestId }) : Promise.resolve()
      const handoff = invoke('account_cancel')
      await Promise.all([unlink, handoff])
    }
    if (version === actionVersion) setAccountFailed(false)
  } catch (error) {
    if (version !== actionVersion) return
    console.error('Could not cancel account handoff', error)
    setAccountFailed(true)
  }
}
