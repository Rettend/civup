// @unocss-include
import {
  lobby_open,
  lobby_state_closed,
  social_drafting,
  lobby_completed,
  host,
  lobby_joined,
} from '@civup/i18n/messages/en'

export type OverviewStatus = 'open' | 'closed' | 'drafting' | 'completed'

const english = { lobby_open, lobby_state_closed, social_drafting, lobby_completed, host, lobby_joined }

export function overviewLabel(key: keyof typeof english) {
  return english[key]({})
}

export const membership = {
  host: { key: 'host', icon: 'i-ph:crown-simple-bold' },
  joined: { key: 'lobby_joined', icon: 'i-ph:user-check-bold' },
} as const

export function getStatusMeta(status: OverviewStatus) {
  switch (status) {
    case 'open':
      return {
        key: 'lobby_open' as const,
        icon: 'i-ph:circle-duotone',
        iconColorClass: 'text-note',
        surfaceClass: 'bg-note/12 border-note/30 hover:bg-note/18',
        selectedRingClass: 'ring-note/80',
      }
    case 'closed':
      return {
        key: 'lobby_state_closed' as const,
        icon: 'i-ph:minus-circle-duotone',
        iconColorClass: 'text-[#a78bfa]',
        surfaceClass: 'bg-[#a78bfa]/12 border-[#a78bfa]/30 hover:bg-[#a78bfa]/18',
        selectedRingClass: 'ring-[#a78bfa]/80',
      }
    case 'drafting':
      return {
        key: 'social_drafting' as const,
        icon: 'i-ph:play-circle-duotone',
        iconColorClass: 'text-info',
        surfaceClass: 'bg-info/12 border-info/30 hover:bg-info/18',
        selectedRingClass: 'ring-info/80',
      }
    case 'completed':
      return {
        key: 'lobby_completed' as const,
        icon: 'i-ph:check-circle-duotone',
        iconColorClass: 'text-accent',
        surfaceClass: 'bg-accent/10 border-accent/25 hover:bg-accent/16',
        selectedRingClass: 'ring-accent/80',
      }
  }
}

export const statusClass = 'text-sm text-fg tracking-[0.08em] font-bold truncate uppercase'
export const modeClass = 'text-xs text-accent tracking-[0.14em] font-bold shrink-0'
export const roleClass =
  'text-xs text-accent tracking-[0.12em] font-semibold uppercase inline-flex gap-1.5 items-center'
