import type { RankedRoleOptionSnapshot } from '~/client/stores'

export interface DraftSetupPageProps {
  /** Embedded Activity layout stays the default. */
  presentation?: 'workspace' | 'activity'
  /** Match chat or other roster content, kept inside the lobby layout. */
  rosterFooter?: import('@solidjs/web').JSX.Element
  gameSettingsPanel?: import('@solidjs/web').JSX.Element
  onJoinLobby?: (targetSlot: number) => Promise<boolean>
  lobby?: import('~/client/stores').LobbySnapshot
  steamLobbyLink?: string | null
  showJoinPending?: boolean
  joinEligibility?: import('~/client/stores').LobbyJoinEligibilitySnapshot
  prefetchedRankedRoleOptions?: RankedRoleOptionSnapshot[]
  prefetchedFillTestPlayersAvailable?: boolean
  onLobbyStarted?: (matchId: string, steamLobbyLink: string | null, sessionAccessToken: string | null) => void
  onSwitchTarget?: () => void
}

export interface LobbyEditableDraftConfig {
  banTimerSeconds: number | null
  pickTimerSeconds: number | null
  leaderPoolSize: number | null
  leaderDataVersion: 'live' | 'beta'
  mapVoteEnabled: boolean
  banCount: number
  blindBans: boolean
  blindPicks: boolean
  simultaneousPick: boolean
  permanentAlly: boolean
  redDeath: boolean
  dealOptionsSize: number | null
  civBlitz: boolean
  civBlitzOptionCount: number | null
  civBlitzExcludeBbgExpanded: boolean
  randomDraft: boolean
  hiddenDraft: boolean
  duplicateFactions: boolean
  closed: boolean
  matchVoice: boolean
  /** Unranked games are reported without rating changes. Lobbies without saved settings are Ranked. */
  ranked: boolean
}

export type EditableConfigField = 'ban' | 'pick' | 'leaderPool'
