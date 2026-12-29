export const quickMessageKeys = ['updating_mods', 'two_minutes', 'hosting_now', 'cannot_hear'] as const
export type QuickMessageKey = (typeof quickMessageKeys)[number]
export type PresenceVisibility = 'everyone' | 'friends' | 'nobody'
export type PresenceState = 'online' | 'in_lobby' | 'drafting' | 'in_game'
export interface SocialPlayer {
  playerId: string
  username: string | null
  displayName: string
  avatarUrl: string | null
}
export interface SocialControl extends SocialPlayer {
  blocked: boolean
  muted: boolean
}
export interface PlayerPresence {
  playerId: string
  state: PresenceState
  sessionId: string | null
}
export interface SocialPage<T> {
  items: T[]
  nextCursor: string | null
}
export interface Friendship {
  id: string
  player: SocialPlayer
  state: 'incoming' | 'outgoing' | 'accepted'
}
export type NotificationEvent =
  | 'friend_request'
  | 'friend_accepted'
  | 'invite'
  | 'result_reported'
  | 'result_revised'
  | 'ready_check'
  | 'rank_increase'
  | 'division_change'
  | 'voice_join'
  | 'opponent_join'
  | 'reminder'
  | 'friend_live'
export type NotificationChannel = 'sound' | 'system' | 'discord_dm' | 'celebration'
/** Essential inbox entries persist independently of optional delivery channels. */
export interface NotificationPreferences {
  channels: Partial<Record<NotificationEvent, NotificationChannel[]>>
  quietHours: { enabled: boolean; startMinute: number; endMinute: number; timeZone: string }
  deferWhilePlaying: boolean
}
export interface InboxItem {
  id: string
  event: NotificationEvent
  createdAt: number
  readAt: number | null
  actionable: boolean
  actionId: string | null
  payload: Record<string, string | number>
  channels: NotificationChannel[]
}
export interface MatchInvite {
  id: string
  senderId: string
  recipientId: string
  sessionId: string
  url: string
  state: 'pending' | 'accepted' | 'declined' | 'withdrawn' | 'expired'
  expiresAt: number
  readAt: number | null
}
/** Render text as plain text, never HTML. Localize quickKey for the reader. */
export interface ChatMessage {
  id: number
  player: SocialPlayer
  createdAt: number
  text: string | null
  quickKey: QuickMessageKey | null
  deleted: boolean
}
export interface ChatModeration {
  id: number
  actorId: string
  targetId: string
  action: 'delete_message' | 'restrict' | 'remove' | 'restore'
  messageId: number | null
  reason: string
  createdAt: number
}
/** Sequence is actor/session scoped. Read history for nextSequence on reconnect or another device. */
export type ChatClientMessage =
  | { type: 'chat-read'; before?: number; limit?: number }
  | { type: 'chat-send'; sequence: number; text?: string; quickKey?: QuickMessageKey }
  | {
      type: 'chat-moderate'
      sequence: number
      action: ChatModeration['action']
      targetId: string
      messageId?: number
      reason: string
    }
export type ChatServerMessage =
  | {
      type: 'chat-history'
      sessionId: string
      messages: ChatMessage[]
      nextBefore: number | null
      nextSequence: number
    }
  | { type: 'chat-message'; sessionId: string; message: ChatMessage }
  | {
      type: 'chat-moderated'
      sessionId: string
      action: ChatModeration['action']
      targetId: string
      messageId: number | null
    }
  | { type: 'chat-ack'; sessionId: string; sequence: number; nextSequence: number; alreadyApplied: boolean }
  | { type: 'chat-error'; message: string }
