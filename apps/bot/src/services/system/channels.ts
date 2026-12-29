export type SystemChannelType =
  | 'draft'
  | 'archive'
  | 'leaderboard'
  | 'civ-leaderboard'
  | 'civ-leaderboard-all'
  | 'civ-leaderboard-duel'
  | 'civ-leaderboard-duo'
  | 'civ-leaderboard-squad'
  | 'commands'
  | 'tournament-draft'
  | 'tournament-archive'
  | 'tournament-leaderboard'
  | 'mod-log'

export interface LeaderboardMessageState {
  channelId: string
  messageId: string
  contentHash?: string | null
  updatedAt: number
}

export interface LeaderboardDirtyState {
  dirtyAt: number
  reason: string | null
}

const SYSTEM_CHANNEL_KEY_PREFIX = 'system:channel:'
const LEADERBOARD_MESSAGE_STATE_KEY = 'system:leaderboard:messages'
const LEADERBOARD_DIRTY_STATE_KEY = 'system:leaderboard:dirty'

function systemChannelKey(type: SystemChannelType): string {
  return `${SYSTEM_CHANNEL_KEY_PREFIX}${type}`
}

export async function getSystemChannel(kv: KVNamespace, type: SystemChannelType): Promise<string | null> {
  return kv.get(systemChannelKey(type))
}

export async function setSystemChannel(kv: KVNamespace, type: SystemChannelType, channelId: string): Promise<void> {
  await kv.put(systemChannelKey(type), channelId)
}

export async function clearSystemChannel(kv: KVNamespace, type: SystemChannelType): Promise<void> {
  await kv.delete(systemChannelKey(type))
}

export async function clearLeaderboardMessageState(kv: KVNamespace): Promise<void> {
  await kv.delete(LEADERBOARD_MESSAGE_STATE_KEY)
}

export async function clearLeaderboardDirtyState(kv: KVNamespace): Promise<void> {
  await kv.delete(LEADERBOARD_DIRTY_STATE_KEY)
}
