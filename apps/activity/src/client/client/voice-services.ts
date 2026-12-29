import type { VoiceVenueServices } from './voice-venue-state'
import { activityApiGet, activityApiPost } from '../lib/activity-request'

const path = (id: string) => `/api/sessions/${encodeURIComponent(id)}/voice`
export const voiceVenueServices: VoiceVenueServices = {
  get: (id, signal) => activityApiGet(path(id), { signal, cache: 'no-store' }),
  save: (id, input) => activityApiPost(`${path(id)}/venue`, input),
  moderate: (id, targetPlayerId, requestId, reason) =>
    activityApiPost(`${path(id)}/moderation`, {
      requestId,
      targetPlayerId,
      reason,
    }),
}
