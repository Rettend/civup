import type { t } from './i18n'
import type { NotificationEvent } from '@civup/session'

export const notificationLabels: Record<NotificationEvent, Parameters<typeof t>[0]> = {
  friend_request: 'social_friend_request',
  friend_accepted: 'social_friend_accepted',
  invite: 'social_match_invite',
  result_reported: 'social_result_reported',
  result_revised: 'social_result_revised',
  ready_check: 'social_ready_check',
  rank_increase: 'social_rank_increase',
  division_change: 'social_division_change',
  voice_join: 'social_voice_join',
  opponent_join: 'social_opponent_join',
  reminder: 'social_reminder',
  friend_live: 'social_friend_live',
}
