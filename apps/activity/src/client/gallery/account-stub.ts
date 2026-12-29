// Replaces client/account.ts in gallery builds: a synthetic signed-in player and no network calls.
import type { AccountUser } from '../client/account'
import { createSignal } from 'solid-js'
import { GALLERY_ACCOUNT } from './fixtures'

export type { AccountUser }

const [account, setAccount] = createSignal<AccountUser | null>(GALLERY_ACCOUNT)
const accountConfigured = (): boolean | null => true
const accountBusy = () => false
const accountHandoff = () => false
const accountFailed = () => false
export { account, accountConfigured, accountBusy, accountHandoff, accountFailed }

/** Gallery routes switch between signed-in and signed-out states. */
export function setGalleryAccount(signedIn: boolean) {
  setAccount(signedIn ? GALLERY_ACCOUNT : null)
}

export async function refreshAccount() {}
export async function initializeAccount() {
  return () => {}
}
export async function beginAccount(_linkSteam = false) {}
export async function endAccount(_unlinkSteam = false) {}
export async function cancelAccount() {}
