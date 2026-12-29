import type { LeaderboardDirtyState, LeaderboardMessageState, SystemChannelType } from '../system/channels.ts'
import type {
  CivLeaderboardDisplayConfig,
  CivLeaderboardModeScope,
  CivLeaderboardSnapshot,
  CivLeaderboardSource,
} from './civ-snapshot.ts'
import type { PlayerLeaderboardKind } from './image.ts'
import type { Database } from '@civup/db'
import type { LeaderboardMode } from '@civup/game'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { leaderboardDirtyStates, leaderboardMessageStates } from '@civup/db'
import { hasBetaLeaderData, LEADERBOARD_MODES } from '@civup/game'
import { COMBINED_RATING_MODES } from '@civup/rating'
import { civLeaderboardEmbedGroups } from '../../embeds/civ-leaderboard.ts'
import {
  createChannelMessage,
  createChannelMessageWithFile,
  deleteChannelMessage,
  editChannelMessage,
  editChannelMessageWithFile,
  isDiscordApiError,
  isDiscordApiErrorCode,
  unarchiveThread,
} from '../discord/index.ts'
import { loadAvatarDataUris } from '../image/avatar.ts'
import { latestSeasonUsesCombinedRating } from '../season/combined.ts'
import { getDisplaySeason } from '../season/index.ts'
import { getSystemChannel } from '../system/channels.ts'
import { advanceCivReleaseProjection } from './civ-release.ts'
import {
  CIV_LEADERBOARD_MODE_SCOPES,
  getStoredCivLeaderboardDisplayConfig,
  getStoredCivLeaderboardSnapshots,
  isCivLeaderboardStatsInitialized,
  rebuildCivLeaderboardSnapshots,
} from './civ-snapshot.ts'
import {
  buildOverallLeaderboardImageData,
  buildPlayerLeaderboardImageDataBatch,
  PLAYER_LEADERBOARD_RENDERER_REVISION,
  renderPlayerLeaderboardPng,
} from './image.ts'
import { ensureOverallLeaderboardSnapshot, getStoredOverallLeaderboardSnapshot } from './overall.ts'
import {
  clearAllLeaderboardModeSnapshots,
  ensureLeaderboardModeSnapshots,
  getStoredLeaderboardModeSnapshots,
  rebuildLeaderboardModeSnapshots,
} from './snapshot.ts'

const LEGACY_PLAYER_LEADERBOARD_SCOPE = 'global'
const CIV_LEADERBOARD_SCOPE = 'civ'
const LEGACY_LEADERBOARD_DIRTY_SCOPE = 'global'
const LEGACY_CIV_LEADERBOARD_DIRTY_SCOPE = 'civ'
const CIV_LEADERBOARD_DIRTY_SCOPE_PREFIX = 'civ:'
const PLAYER_LEADERBOARD_DIRTY_SCOPE_PREFIX = 'player:'
const MESSAGE_RECONCILIATION_INTERVAL_MS = 60 * 60 * 1000
const CIV_EMBED_REVISION = 1
const CIV_SOURCES: readonly CivLeaderboardSource[] = hasBetaLeaderData ? ['live', 'beta'] : ['live']

interface CivLeaderboardMessageOptions {
  forceCreate?: boolean
  forceRefresh?: boolean
  modeScope?: CivLeaderboardModeScope
  /** Delete the current messages in this channel and post them again at the bottom. */
  repost?: boolean
}
export const PLAYER_LEADERBOARD_MESSAGE_MODES = [
  'duel',
  'duo',
  'squad',
  'ffa',
] as const satisfies readonly LeaderboardMode[]

interface ScopedLeaderboardDirtyState extends LeaderboardDirtyState {
  scope: string
}

interface DirtyPlayerMode {
  mode: LeaderboardMode
  dirtyAt: number
}

interface DirtyCivModeScope {
  modeScope: CivLeaderboardModeScope
  dirtyAt: number
}

interface MarkLeaderboardsDirtyOptions {
  civ?: boolean
  modes?: readonly LeaderboardMode[]
  now?: number
}

/**
 * Mode leaderboards a result in one mode can change. Under the combined rank, every game moves the overall skill saved
 * with each mode's standings for lobby win chance.
 */
export async function ratedLeaderboardModes(
  db: Database,
  mode: LeaderboardMode | null | undefined,
): Promise<LeaderboardMode[]> {
  if (!mode) return []
  if (mode === 'red-death' || !(await latestSeasonUsesCombinedRating(db))) return [mode]
  return [...COMBINED_RATING_MODES]
}

interface ResultLeaderboardContext {
  leaderboardMode: LeaderboardMode | null
  redDeath: boolean
  civBlitz: boolean
}

/**
 * After a result was saved, changed or removed: refreshes the leaderboards it can move. Red Death has no Discord
 * leaderboard, so its stored standings are rebuilt here. With `rebuild: false` the others wait for the leaderboard run.
 */
export async function markResultLeaderboardsChanged(
  db: Database,
  kv: KVNamespace,
  reason: string,
  context: ResultLeaderboardContext,
  options: { civ?: boolean; rebuild?: boolean } = {},
): Promise<void> {
  if (context.civBlitz) return
  const modes = await ratedLeaderboardModes(db, context.leaderboardMode)
  if (context.redDeath) {
    if (modes.length === 0) return
    await rebuildLeaderboardModeSnapshots(db, kv, modes).catch(error => {
      console.error(`[leaderboard] Could not rebuild Red Death standings after ${reason}:`, error)
    })
    return
  }
  const dirty = { civ: options.civ ?? true, modes }
  if (options.rebuild === false) await markLeaderboardsDirty(db, reason, dirty)
  else await markLeaderboardsChanged(db, kv, reason, dirty)
}

export async function markLeaderboardsDirty(
  db: Database,
  reason: string,
  options?: MarkLeaderboardsDirtyOptions,
): Promise<LeaderboardDirtyState> {
  const normalizedReason = reason.trim().length > 0 ? reason.trim() : null
  const dirtyAt = options?.now ?? Date.now()
  const scopes = getDirtyScopes(options)
  if (scopes.length === 0) return { dirtyAt, reason: normalizedReason }

  await db
    .insert(leaderboardDirtyStates)
    .values(
      scopes.map(scope => ({
        scope,
        dirtyAt,
        reason: normalizedReason,
      })),
    )
    .onConflictDoUpdate({
      target: leaderboardDirtyStates.scope,
      set: {
        dirtyAt: sql`max(${leaderboardDirtyStates.dirtyAt}, excluded.dirty_at)`,
        reason: sql`case when excluded.dirty_at >= ${leaderboardDirtyStates.dirtyAt} then excluded.reason else ${leaderboardDirtyStates.reason} end`,
      },
    })

  const [state] = await listLeaderboardDirtyStates(db, scopes)
  return (
    state ?? {
      dirtyAt,
      reason: normalizedReason,
    }
  )
}

/**
 * Marks leaderboards out of date after a result changed and rebuilds the stored standings of the changed modes now,
 * so ladders, profiles and lobby odds show the new ratings right away. Discord leaderboard messages follow at the
 * next leaderboard run. A failed rebuild is left to that run.
 */
export async function markLeaderboardsChanged(
  db: Database,
  kv: KVNamespace,
  reason: string,
  options: MarkLeaderboardsDirtyOptions = {},
): Promise<LeaderboardDirtyState> {
  const state = await markLeaderboardsDirty(db, reason, options)
  const modes = (options.modes ?? []).filter(mode => LEADERBOARD_MODES.includes(mode))
  if (modes.length > 0) {
    await rebuildLeaderboardModeSnapshots(db, kv, modes).catch(error => {
      console.error(`[leaderboard] Could not rebuild ${modes.join(', ')} standings after ${reason}:`, error)
    })
  }
  return state
}

/**
 * After a season starts, ends or is finalized: rebuilds every stored leaderboard for the new view now and marks the
 * Discord messages out of date. If the rebuild fails, the old standings are removed rather than left visible.
 */
export async function resetLeaderboards(db: Database, kv: KVNamespace, reason: string): Promise<void> {
  await markLeaderboardsDirty(db, reason, { civ: true, modes: [...PLAYER_LEADERBOARD_MESSAGE_MODES] })
  try {
    await rebuildLeaderboardModeSnapshots(db, kv)
  } catch (error) {
    console.error(`[leaderboard] Could not rebuild the standings after ${reason}:`, error)
    await clearAllLeaderboardModeSnapshots(kv)
  }
}

export async function refreshConfiguredLeaderboards(
  db: Database,
  kv: KVNamespace,
  token: string,
  options: {
    modes?: readonly LeaderboardMode[]
  } = {},
): Promise<boolean> {
  const leaderboardChannelId = await getSystemChannel(kv, 'leaderboard')
  if (!leaderboardChannelId) return false

  const modes = getPlayerLeaderboardMessageModes(options.modes)
  if (modes.length === 0) return false

  await upsertLeaderboardMessagesForChannel(db, kv, token, leaderboardChannelId, { modes, forceRefresh: true })
  return true
}

export async function refreshConfiguredCivLeaderboards(db: Database, kv: KVNamespace, token: string): Promise<boolean> {
  const configuredChannels = await getConfiguredCivLeaderboardChannels(kv)
  if (configuredChannels.size === 0) return false

  return Boolean(await publishCivLeaderboards(db, kv, token, configuredChannels, { forceRefresh: true }))
}

export async function refreshDirtyLeaderboards(
  db: Database,
  kv: KVNamespace,
  token: string,
  options: {
    modes?: readonly LeaderboardMode[]
    minDirtyAgeMs?: number
    now?: number
    playerModeLimit?: number
  } = {},
): Promise<boolean> {
  const now = options.now ?? Date.now()
  await db.run(sql`insert into leaderboard_dirty_states(scope, dirty_at, reason)
    select 'player:' || mode, ${now}, 'inactivity-decay' from leaderboard_decay_schedules
    where next_decay_at <= ${now} and mode in ('duel', 'duo', 'squad', 'ffa')
    on conflict(scope) do nothing`)
  const dirtyStates = await listLeaderboardDirtyStates(db)
  const dueDirtyStates = dirtyStates.filter(
    state => options.minDirtyAgeMs == null || now - state.dirtyAt >= options.minDirtyAgeMs,
  )
  if (dueDirtyStates.length === 0) return false

  const modes = getPlayerLeaderboardMessageModes(options.modes)
  const legacyDirtyState = dueDirtyStates.find(state => state.scope === LEGACY_LEADERBOARD_DIRTY_SCOPE) ?? null
  const allDirtyPlayerModeEntries = getDirtyPlayerModeEntries(dueDirtyStates, modes, legacyDirtyState)
  const playerModeLimit = normalizePlayerModeLimit(options.playerModeLimit)
  const dirtyPlayerModeEntries =
    playerModeLimit == null ? allDirtyPlayerModeEntries : allDirtyPlayerModeEntries.slice(0, playerModeLimit)
  const dirtyPlayerModes = dirtyPlayerModeEntries.map(entry => entry.mode)
  const legacyCivDirtyState = dueDirtyStates.find(state => state.scope === LEGACY_CIV_LEADERBOARD_DIRTY_SCOPE) ?? null
  const dirtyCivModeEntries = getDirtyCivModeEntries(dueDirtyStates, legacyDirtyState, legacyCivDirtyState)
  const dirtyCivModeScopes = dirtyCivModeEntries.map(entry => entry.modeScope)
  const [leaderboardChannelId, civLeaderboardChannels] = await Promise.all([
    getSystemChannel(kv, 'leaderboard'),
    getConfiguredCivLeaderboardChannels(kv),
  ])

  const scopesToClear = new Set<string>()
  let leaderboardStates: LeaderboardMessageState[] = []
  let civLeaderboardsProcessed = false
  let playerLeaderboardsProcessed = false

  if (dirtyPlayerModes.length > 0) {
    const snapshots = await getStoredLeaderboardModeSnapshots(kv, dirtyPlayerModes)
    const staleModes = dirtyPlayerModeEntries.filter(entry => {
      const snapshot = snapshots.get(entry.mode)
      return !snapshot || snapshot.updatedAt < entry.dirtyAt
    })

    if (staleModes.length > 0)
      await rebuildLeaderboardModeSnapshots(
        db,
        kv,
        staleModes.map(entry => entry.mode),
        now,
      )
    playerLeaderboardsProcessed = true

    if (leaderboardChannelId) {
      leaderboardStates = await upsertLeaderboardMessagesForChannel(db, kv, token, leaderboardChannelId, {
        modes: dirtyPlayerModes,
        useCachedSnapshots: true,
      })
    }
  }

  if (dirtyCivModeScopes.length && (await isCivLeaderboardStatsInitialized(db))) {
    const config = await getStoredCivLeaderboardDisplayConfig(kv)
    const liveReady = await advanceCivReleaseProjection(db, config)
    await publishCivLeaderboards(
      db,
      kv,
      token,
      civLeaderboardChannels,
      {
        dirty: dirtyCivModeEntries,
        now,
        sources: liveReady ? CIV_SOURCES : CIV_SOURCES.filter(source => source === 'beta'),
      },
      config,
    )
    civLeaderboardsProcessed = liveReady
  }

  if (playerLeaderboardsProcessed) {
    for (const mode of dirtyPlayerModes) scopesToClear.add(playerDirtyScope(mode))
  }
  if (civLeaderboardsProcessed) {
    for (const modeScope of dirtyCivModeScopes) scopesToClear.add(civLeaderboardDirtyScope(modeScope))
    if (legacyCivDirtyState) scopesToClear.add(LEGACY_CIV_LEADERBOARD_DIRTY_SCOPE)
  }
  if (legacyDirtyState) {
    const processedModes = new Set(dirtyPlayerModes)
    const remainingModes = allDirtyPlayerModeEntries.map(entry => entry.mode).filter(mode => !processedModes.has(mode))
    if (remainingModes.length > 0) {
      await markLeaderboardsDirty(db, legacyDirtyState.reason ?? 'legacy-player-dirty', {
        modes: remainingModes,
        now: legacyDirtyState.dirtyAt,
      })
    }
    scopesToClear.add(LEGACY_LEADERBOARD_DIRTY_SCOPE)
  }
  if (legacyDirtyState && dirtyCivModeScopes.length > 0 && !civLeaderboardsProcessed) {
    await markLeaderboardsDirty(db, legacyDirtyState.reason ?? 'legacy-civ-dirty', {
      civ: true,
      now: legacyDirtyState.dirtyAt,
    })
  }

  await clearLeaderboardDirtyStates(
    db,
    dirtyStates.filter(state => scopesToClear.has(state.scope)),
  )
  return Boolean(leaderboardStates.length > 0 || civLeaderboardsProcessed || playerLeaderboardsProcessed)
}

export async function upsertLeaderboardMessagesForChannel(
  db: Database,
  kv: KVNamespace,
  token: string,
  channelId: string,
  options: {
    forceCreate?: boolean
    forceRefresh?: boolean
    modes?: readonly LeaderboardMode[]
    useCachedSnapshots?: boolean
  } = {},
): Promise<LeaderboardMessageState[]> {
  const images = await preparePlayerLeaderboardImages(db, kv, {
    modes: options.modes,
    useCachedSnapshots: options.useCachedSnapshots,
  })
  const overall = images.find(image => image.data.mode === 'overall')
  if (overall && !options.forceCreate) {
    // The Overall board is the first board. If this season's boards are already posted here, post them again below it.
    const suffix = overall.scope.slice(playerLeaderboardMessageScope('overall').length)
    const posted = await getLeaderboardMessageStates(db, [
      overall.scope,
      ...PLAYER_LEADERBOARD_MESSAGE_MODES.map(mode => playerLeaderboardMessageScope(mode) + suffix),
    ])
    const here = [...posted].filter(([, state]) => state.channelId === channelId)
    if (here.length && !here.some(([scope]) => scope === overall.scope))
      return repostLeaderboardChannel(db, kv, token, channelId, new Map(here))
  }
  const existingStates = await getLeaderboardMessageStates(db, [
    ...images.map(image => image.scope),
    LEGACY_PLAYER_LEADERBOARD_SCOPE,
  ])
  const prepared = await Promise.all(
    images.map(async image => {
      const existing = existingStates.get(image.scope) ?? null
      const contentHash = await hashContent({
        revision: PLAYER_LEADERBOARD_RENDERER_REVISION,
        seasonId: image.seasonId,
        data: image.data,
      })
      const unchanged = await isUnchangedMessage(existing, channelId, contentHash, options)
      return { ...image, existing, contentHash, unchanged }
    }),
  )
  const avatarData = await loadAvatarDataUris(
    prepared.filter(image => !image.unchanged).flatMap(image => image.data.rows),
  )
  const states: LeaderboardMessageState[] = []
  for (const image of prepared) {
    if (image.unchanged && image.existing) {
      states.push(image.existing)
      continue
    }
    states.push(
      await upsertScopedLeaderboardImageMessage(
        db,
        token,
        channelId,
        image.scope,
        image.filename,
        await renderPlayerLeaderboardPng(image.data, { avatarData }),
        {
          forceCreate: options.forceCreate,
          existing: image.existing,
          contentHash: image.contentHash,
        },
      ),
    )
  }

  if (!images.some(image => image.scope.includes(':season:'))) {
    await deleteLeaderboardMessage(
      db,
      token,
      channelId,
      LEGACY_PLAYER_LEADERBOARD_SCOPE,
      existingStates.get(LEGACY_PLAYER_LEADERBOARD_SCOPE) ?? null,
    )
  }
  return states
}

export async function upsertCivLeaderboardMessageForChannel(
  db: Database,
  kv: KVNamespace,
  token: string,
  channelId: string,
  options: CivLeaderboardMessageOptions = {},
): Promise<LeaderboardMessageState | null> {
  return upsertCivLeaderboardMessagesForChannel(db, kv, token, channelId, { ...options, sources: ['live'] })
}

export async function upsertCivLeaderboardMessagesForChannel(
  db: Database,
  kv: KVNamespace,
  token: string,
  channelId: string,
  options: CivLeaderboardMessageOptions & { sources?: readonly CivLeaderboardSource[] } = {},
): Promise<LeaderboardMessageState | null> {
  return publishCivLeaderboards(db, kv, token, new Map([[options.modeScope ?? 'all', channelId]]), options)
}

async function publishCivLeaderboards(
  db: Database,
  kv: KVNamespace,
  token: string,
  channels: ReadonlyMap<CivLeaderboardModeScope, string>,
  options: CivLeaderboardMessageOptions & {
    dirty?: readonly DirtyCivModeScope[]
    now?: number
    sources?: readonly CivLeaderboardSource[]
  },
  config?: CivLeaderboardDisplayConfig,
): Promise<LeaderboardMessageState | null> {
  const display = config ?? (await getStoredCivLeaderboardDisplayConfig(kv))
  const modes = options.dirty?.map(entry => entry.modeScope) ?? [...channels.keys()]
  let first: LeaderboardMessageState | null = null
  for (const source of options.sources ?? CIV_SOURCES) {
    if (source === 'beta' && !hasBetaLeaderData) continue
    const snapshots = await getStoredCivLeaderboardSnapshots(kv, modes, source)
    const stale = modes.filter(mode => {
      const snapshot = snapshots.get(mode)
      const dirty = options.dirty?.find(entry => entry.modeScope === mode)
      if (!snapshot?.historyInitialized || snapshot.modeScope !== mode) return true
      if (dirty && snapshot.updatedAt <= dirty.dirtyAt) return true
      if (source === 'beta') return !snapshot.periodId
      return display.betaReplacement === 'one-for-one' && snapshot.periodId !== `${display.label}:${display.liveFrom}`
    })
    if (stale.length) {
      if (!options.dirty && !(await isCivLeaderboardStatsInitialized(db))) {
        for (const mode of stale) snapshots.delete(mode)
      } else {
        const rebuilt = await rebuildCivLeaderboardSnapshots(db, kv, stale, options.now, source)
        for (const [mode, snapshot] of rebuilt) snapshots.set(mode, snapshot)
      }
    }
    for (const mode of modes) {
      const channelId = channels.get(mode)
      const snapshot = snapshots.get(mode)
      if (!channelId || !snapshot?.historyInitialized || snapshot.modeScope !== mode) continue
      const state = await publishCivSnapshot(db, token, channelId, snapshot, source, options)
      first ??= state
    }
  }
  return first
}

async function publishCivSnapshot(
  db: Database,
  token: string,
  channelId: string,
  snapshot: CivLeaderboardSnapshot,
  source: CivLeaderboardSource,
  options: CivLeaderboardMessageOptions,
): Promise<LeaderboardMessageState | null> {
  const modeScope = snapshot.modeScope
  const emptyBeta = source === 'beta' && snapshot.completedMatchCount === 0
  const embedGroups = emptyBeta ? [] : civLeaderboardEmbedGroups(snapshot, { source })
  // Reuse beta posts across patches; live releases keep their archived posts.
  const suffix = source === 'beta' ? ':beta' : snapshot.periodId ? `:release:${snapshot.periodId}` : ''
  const scopes = civLeaderboardMessageScopes(modeScope)
  const current = scopes.map(scope => scope + suffix)
  const existingStates = await getLeaderboardMessageStates(
    db,
    hasBetaLeaderData ? current : [...current, ...scopes.map(scope => `${scope}:beta`)],
  )
  if (options.repost) {
    for (const [scope, state] of existingStates)
      if (state.channelId === channelId) await deleteLeaderboardMessage(db, token, channelId, scope, state)
    existingStates.clear()
  }

  const states: LeaderboardMessageState[] = []

  for (const [index, embeds] of embedGroups.entries()) {
    const scope = civLeaderboardMessageScope(modeScope, index) + suffix

    const state = await upsertScopedLeaderboardMessage(db, token, channelId, scope, embeds, {
      forceCreate: options.forceCreate,
      forceRefresh: options.forceRefresh,
      existing: existingStates.get(scope) ?? null,
    })
    states.push(state)
  }

  const used = current.slice(0, embedGroups.length)
  for (const [scope, state] of existingStates) {
    if (!used.includes(scope)) await deleteLeaderboardMessage(db, token, channelId, scope, state)
  }
  return states[0] ?? null
}

/**
 * Posts this season's player boards again in order, Overall first, after deleting their current messages here. Civ
 * boards in the same channel follow them again. Boards of earlier seasons stay where they are.
 */
async function repostLeaderboardChannel(
  db: Database,
  kv: KVNamespace,
  token: string,
  channelId: string,
  posted: ReadonlyMap<string, LeaderboardMessageState>,
): Promise<LeaderboardMessageState[]> {
  const images = await preparePlayerLeaderboardImages(db, kv)
  for (const [scope, state] of posted) await deleteLeaderboardMessage(db, token, channelId, scope, state)
  const avatarData = await loadAvatarDataUris(images.flatMap(image => image.data.rows))
  const states: LeaderboardMessageState[] = []
  for (const image of images) {
    const contentHash = await hashContent({
      revision: PLAYER_LEADERBOARD_RENDERER_REVISION,
      seasonId: image.seasonId,
      data: image.data,
    })
    states.push(
      await upsertScopedLeaderboardImageMessage(
        db,
        token,
        channelId,
        image.scope,
        image.filename,
        await renderPlayerLeaderboardPng(image.data, { avatarData }),
        { existing: null, contentHash },
      ),
    )
  }
  const civChannels = [...(await getConfiguredCivLeaderboardChannels(kv))].filter(([, id]) => id === channelId)
  if (civChannels.length) await publishCivLeaderboards(db, kv, token, new Map(civChannels), { repost: true })
  return states
}

/** The season name, with a note once the season has ended and its standings are no longer live. */
function seasonTitle(season: { name: string; active: boolean; finalizedAt: number | null } | null): string | undefined {
  if (!season) return undefined
  if (season.active) return season.name
  return season.finalizedAt != null ? `${season.name} final standings` : `${season.name} standings, not final`
}

async function preparePlayerLeaderboardImages(
  db: Database,
  kv: KVNamespace,
  options: {
    titlePrefix?: string
    modes?: readonly LeaderboardMode[]
    useCachedSnapshots?: boolean
  } = {},
) {
  const modes = getPlayerLeaderboardMessageModes(options.modes)
  const season = await getDisplaySeason(db)
  const publicSeason = season?.publicReadsEnabled ? season : null
  const snapshots = options.useCachedSnapshots
    ? await getStoredLeaderboardModeSnapshots(kv, modes)
    : await ensureLeaderboardModeSnapshots(db, kv, modes)
  const titlePrefix = options.titlePrefix ?? seasonTitle(publicSeason)
  const imageData = await buildPlayerLeaderboardImageDataBatch(
    db,
    modes.flatMap(mode => {
      const snapshot = snapshots.get(mode)
      if (!snapshot && options.useCachedSnapshots) return []
      return [
        {
          mode,
          rows: snapshot?.rows ?? [],
          options: { titlePrefix },
        },
      ]
    }),
    { displaySeason: season },
  )
  // The overall leaderboard follows the results of every mode it combines.
  if (publicSeason && modes.some(mode => (COMBINED_RATING_MODES as readonly string[]).includes(mode))) {
    const overall = options.useCachedSnapshots
      ? await getStoredOverallLeaderboardSnapshot(kv)
      : await ensureOverallLeaderboardSnapshot(db, kv)
    if (overall?.seasonId === publicSeason.id)
      imageData.unshift(await buildOverallLeaderboardImageData(db, overall, { titlePrefix }))
  }
  return imageData.map(data => ({
    scope: playerLeaderboardMessageScope(data.mode) + (publicSeason ? `:season:${publicSeason.id}` : ''),
    seasonId: season?.id ?? null,
    filename: `leaderboard-${data.mode}.png`,
    data,
  }))
}

async function upsertScopedLeaderboardMessage(
  db: Database,
  token: string,
  channelId: string,
  scope: string,
  embeds: unknown[],
  options: {
    forceCreate?: boolean
    forceRefresh?: boolean
    existing: LeaderboardMessageState | null
  },
): Promise<LeaderboardMessageState> {
  const existing = options.existing
  const contentHash = await hashContent({ revision: CIV_EMBED_REVISION, content: null, embeds })
  if (existing && (await isUnchangedMessage(existing, channelId, contentHash, options))) return existing
  await invalidateLeaderboardMessageHash(db, scope, existing)
  const previousMessageId = !options.forceCreate && existing?.channelId === channelId ? existing.messageId : null

  if (previousMessageId) {
    try {
      await withArchivedThreadRecovery(token, channelId, () =>
        editChannelMessage(token, channelId, previousMessageId, {
          content: null,
          embeds,
        }),
      )

      const state: LeaderboardMessageState = {
        channelId,
        messageId: previousMessageId,
        contentHash: await hashMessageContent(contentHash, channelId, previousMessageId),
        updatedAt: Date.now(),
      }
      await setLeaderboardMessageState(db, scope, state)
      return state
    } catch (error) {
      if (!isDiscordApiError(error, 404)) throw error
    }
  }

  const created = await withArchivedThreadRecovery(token, channelId, () =>
    createChannelMessage(token, channelId, { embeds }),
  )
  const state: LeaderboardMessageState = {
    channelId,
    messageId: created.id,
    contentHash: await hashMessageContent(contentHash, channelId, created.id),
    updatedAt: Date.now(),
  }
  await setLeaderboardMessageState(db, scope, state)
  return state
}

async function upsertScopedLeaderboardImageMessage(
  db: Database,
  token: string,
  channelId: string,
  scope: string,
  filename: string,
  data: Uint8Array,
  options: {
    forceCreate?: boolean
    existing: LeaderboardMessageState | null
    contentHash: string
  },
): Promise<LeaderboardMessageState> {
  const existing = options.existing
  await invalidateLeaderboardMessageHash(db, scope, existing)
  const previousMessageId = !options.forceCreate && existing?.channelId === channelId ? existing.messageId : null

  if (previousMessageId) {
    try {
      await withArchivedThreadRecovery(token, channelId, () =>
        editChannelMessageWithFile({
          token,
          channelId,
          messageId: previousMessageId,
          filename,
          contentType: 'image/png',
          data,
        }),
      )

      const state: LeaderboardMessageState = {
        channelId,
        messageId: previousMessageId,
        contentHash: await hashMessageContent(options.contentHash, channelId, previousMessageId),
        updatedAt: Date.now(),
      }
      await setLeaderboardMessageState(db, scope, state)
      return state
    } catch (error) {
      if (!isDiscordApiError(error, 404)) throw error
    }
  }

  const created = await withArchivedThreadRecovery(token, channelId, () =>
    createChannelMessageWithFile({
      token,
      channelId,
      filename,
      contentType: 'image/png',
      data,
    }),
  )
  const state: LeaderboardMessageState = {
    channelId,
    messageId: created.id,
    contentHash: await hashMessageContent(options.contentHash, channelId, created.id),
    updatedAt: Date.now(),
  }
  await setLeaderboardMessageState(db, scope, state)
  return state
}

async function deleteLeaderboardMessage(
  db: Database,
  token: string,
  channelId: string,
  scope: string,
  existing: LeaderboardMessageState | null,
): Promise<void> {
  if (!existing) return
  if (existing?.channelId === channelId) {
    try {
      await withArchivedThreadRecovery(token, channelId, () =>
        deleteChannelMessage(token, channelId, existing.messageId),
      )
    } catch (error) {
      if (!isDiscordApiError(error, 404)) throw error
    }
  }
  await deleteLeaderboardMessageState(db, scope)
}

async function withArchivedThreadRecovery<T>(token: string, channelId: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    if (!isDiscordApiErrorCode(error, 50083)) throw error
    await unarchiveThread(token, channelId)
    return action()
  }
}

function getDirtyScopes(options: MarkLeaderboardsDirtyOptions | undefined): string[] {
  if (!options) return [LEGACY_LEADERBOARD_DIRTY_SCOPE]

  const scopes = new Set<string>()
  for (const mode of options.modes ?? []) {
    if (LEADERBOARD_MODES.includes(mode)) scopes.add(playerDirtyScope(mode))
  }
  if (options.civ) {
    for (const modeScope of getCivDirtyModeScopes(options.modes)) scopes.add(civLeaderboardDirtyScope(modeScope))
  }
  return [...scopes]
}

function getCivDirtyModeScopes(modes: readonly LeaderboardMode[] | undefined): CivLeaderboardModeScope[] {
  if (!modes || modes.length === 0) return [...CIV_LEADERBOARD_MODE_SCOPES]

  const scopes = new Set<CivLeaderboardModeScope>()
  for (const mode of modes) {
    if (mode === 'ffa') {
      scopes.add('all')
      continue
    }
    if (mode === 'duel' || mode === 'duo' || mode === 'squad') {
      scopes.add('all')
      scopes.add(mode)
    }
  }
  return scopes.size > 0 ? [...scopes] : [...CIV_LEADERBOARD_MODE_SCOPES]
}

function getDirtyPlayerModeEntries(
  dirtyStates: readonly ScopedLeaderboardDirtyState[],
  modes: readonly LeaderboardMode[],
  legacyDirtyState: ScopedLeaderboardDirtyState | null,
): DirtyPlayerMode[] {
  const modeOrder = new Map(modes.map((mode, index) => [mode, index]))
  if (legacyDirtyState) return modes.map(mode => ({ mode, dirtyAt: legacyDirtyState.dirtyAt }))

  return dirtyStates
    .flatMap(state => {
      const mode = parsePlayerDirtyScope(state.scope)
      if (!mode || !modeOrder.has(mode)) return []
      return [{ mode, dirtyAt: state.dirtyAt }]
    })
    .sort((a, b) => {
      const dirtyDiff = a.dirtyAt - b.dirtyAt
      if (dirtyDiff !== 0) return dirtyDiff
      return (modeOrder.get(a.mode) ?? 0) - (modeOrder.get(b.mode) ?? 0)
    })
}

function getDirtyCivModeEntries(
  dirtyStates: readonly ScopedLeaderboardDirtyState[],
  legacyDirtyState: ScopedLeaderboardDirtyState | null,
  legacyCivDirtyState: ScopedLeaderboardDirtyState | null,
): DirtyCivModeScope[] {
  const legacyState = legacyDirtyState ?? legacyCivDirtyState
  if (legacyState) return CIV_LEADERBOARD_MODE_SCOPES.map(modeScope => ({ modeScope, dirtyAt: legacyState.dirtyAt }))

  const dirtyByModeScope = new Map<CivLeaderboardModeScope, DirtyCivModeScope>()
  for (const state of dirtyStates) {
    const modeScope = parseCivDirtyScope(state.scope)
    if (!modeScope) continue
    const existing = dirtyByModeScope.get(modeScope)
    if (!existing || state.dirtyAt < existing.dirtyAt)
      dirtyByModeScope.set(modeScope, { modeScope, dirtyAt: state.dirtyAt })
  }

  return CIV_LEADERBOARD_MODE_SCOPES.flatMap(modeScope => dirtyByModeScope.get(modeScope) ?? [])
}

function normalizePlayerModeLimit(value: number | undefined): number | null {
  if (value == null) return null
  if (!Number.isFinite(value)) return null
  return Math.max(0, Math.floor(value))
}

function playerDirtyScope(mode: LeaderboardMode): string {
  return `${PLAYER_LEADERBOARD_DIRTY_SCOPE_PREFIX}${mode}`
}

function playerLeaderboardMessageScope(mode: PlayerLeaderboardKind): string {
  return `${PLAYER_LEADERBOARD_DIRTY_SCOPE_PREFIX}${mode}`
}

function civLeaderboardDirtyScope(modeScope: CivLeaderboardModeScope): string {
  return `${CIV_LEADERBOARD_DIRTY_SCOPE_PREFIX}${modeScope}`
}

function parseCivDirtyScope(scope: string): CivLeaderboardModeScope | null {
  if (!scope.startsWith(CIV_LEADERBOARD_DIRTY_SCOPE_PREFIX)) return null
  const modeScope = scope.slice(CIV_LEADERBOARD_DIRTY_SCOPE_PREFIX.length)
  return CIV_LEADERBOARD_MODE_SCOPES.includes(modeScope as CivLeaderboardModeScope)
    ? (modeScope as CivLeaderboardModeScope)
    : null
}

function civLeaderboardMessageScope(modeScope: CivLeaderboardModeScope, groupIndex = 0): string {
  if (modeScope === 'all')
    return groupIndex === 0 ? CIV_LEADERBOARD_SCOPE : `${CIV_LEADERBOARD_SCOPE}:${groupIndex + 1}`
  return groupIndex === 0
    ? `${CIV_LEADERBOARD_SCOPE}:${modeScope}`
    : `${CIV_LEADERBOARD_SCOPE}:${modeScope}:${groupIndex + 1}`
}

function civLeaderboardMessageScopes(modeScope: CivLeaderboardModeScope): string[] {
  return [0, 1, 2].map(groupIndex => civLeaderboardMessageScope(modeScope, groupIndex))
}

function civLeaderboardSystemChannelType(modeScope: CivLeaderboardModeScope): SystemChannelType {
  if (modeScope === 'all') return 'civ-leaderboard-all'
  return `civ-leaderboard-${modeScope}` as SystemChannelType
}

async function getConfiguredCivLeaderboardChannels(kv: KVNamespace): Promise<Map<CivLeaderboardModeScope, string>> {
  const [legacyAllChannelId, ...scopedChannelIds] = await Promise.all([
    getSystemChannel(kv, 'civ-leaderboard'),
    ...CIV_LEADERBOARD_MODE_SCOPES.map(modeScope => getSystemChannel(kv, civLeaderboardSystemChannelType(modeScope))),
  ])
  const channelByModeScope = new Map<CivLeaderboardModeScope, string>()
  for (let index = 0; index < CIV_LEADERBOARD_MODE_SCOPES.length; index++) {
    const modeScope = CIV_LEADERBOARD_MODE_SCOPES[index]!
    const channelId = scopedChannelIds[index] ?? (modeScope === 'all' ? legacyAllChannelId : null)
    if (channelId) channelByModeScope.set(modeScope, channelId)
  }
  return channelByModeScope
}

function getPlayerLeaderboardMessageModes(modes?: readonly LeaderboardMode[]): LeaderboardMode[] {
  const requested = modes ?? PLAYER_LEADERBOARD_MESSAGE_MODES
  const allowed = new Set<LeaderboardMode>(PLAYER_LEADERBOARD_MESSAGE_MODES)
  return [...new Set(requested.filter(mode => allowed.has(mode)))]
}

function parsePlayerDirtyScope(scope: string): LeaderboardMode | null {
  if (!scope.startsWith(PLAYER_LEADERBOARD_DIRTY_SCOPE_PREFIX)) return null
  const mode = scope.slice(PLAYER_LEADERBOARD_DIRTY_SCOPE_PREFIX.length)
  return LEADERBOARD_MODES.includes(mode as LeaderboardMode) ? (mode as LeaderboardMode) : null
}

async function getLeaderboardMessageStates(
  db: Database,
  scopes: readonly string[],
): Promise<Map<string, LeaderboardMessageState>> {
  if (scopes.length === 0) return new Map()
  const rows = await db
    .select({
      scope: leaderboardMessageStates.scope,
      channelId: leaderboardMessageStates.channelId,
      messageId: leaderboardMessageStates.messageId,
      contentHash: leaderboardMessageStates.contentHash,
      updatedAt: leaderboardMessageStates.updatedAt,
    })
    .from(leaderboardMessageStates)
    .where(inArray(leaderboardMessageStates.scope, [...scopes]))

  return new Map(rows.map(({ scope, ...state }) => [scope, state]))
}

async function hashContent(value: unknown): Promise<string> {
  const canonical = JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map(key => [key, item[key]]),
        )
      : item,
  )
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function hashMessageContent(contentHash: string, channelId: string, messageId: string): Promise<string> {
  return hashContent({ contentHash, channelId, messageId })
}

async function isUnchangedMessage(
  existing: LeaderboardMessageState | null,
  channelId: string,
  contentHash: string,
  options: { forceCreate?: boolean; forceRefresh?: boolean },
): Promise<boolean> {
  if (options.forceCreate || options.forceRefresh || !existing?.contentHash || existing.channelId !== channelId)
    return false
  const age = Date.now() - existing.updatedAt
  // Skips must not renew this timestamp: periodically edit to repair deleted messages
  // and retry transient avatar/font fallbacks even when their source URLs are unchanged.
  if (age < 0 || age >= MESSAGE_RECONCILIATION_INTERVAL_MS) return false
  return existing.contentHash === (await hashMessageContent(contentHash, channelId, existing.messageId))
}

async function invalidateLeaderboardMessageHash(
  db: Database,
  scope: string,
  existing: LeaderboardMessageState | null,
): Promise<void> {
  if (!existing?.contentHash) return
  // Delivery can succeed while saving its state fails. Invalidate first so the old
  // fingerprint cannot falsely skip a later A -> B -> A publication on retry.
  await db
    .update(leaderboardMessageStates)
    .set({ contentHash: null })
    .where(
      and(
        eq(leaderboardMessageStates.scope, scope),
        eq(leaderboardMessageStates.channelId, existing.channelId),
        eq(leaderboardMessageStates.messageId, existing.messageId),
      ),
    )
}

async function setLeaderboardMessageState(db: Database, scope: string, state: LeaderboardMessageState): Promise<void> {
  await db
    .insert(leaderboardMessageStates)
    .values({
      scope,
      channelId: state.channelId,
      messageId: state.messageId,
      contentHash: state.contentHash ?? null,
      updatedAt: state.updatedAt,
    })
    .onConflictDoUpdate({
      target: leaderboardMessageStates.scope,
      set: {
        channelId: state.channelId,
        messageId: state.messageId,
        contentHash: state.contentHash ?? null,
        updatedAt: state.updatedAt,
      },
    })
}

async function deleteLeaderboardMessageState(db: Database, scope: string): Promise<void> {
  await db.delete(leaderboardMessageStates).where(eq(leaderboardMessageStates.scope, scope))
}

async function listLeaderboardDirtyStates(
  db: Database,
  scopes?: readonly string[],
): Promise<ScopedLeaderboardDirtyState[]> {
  const query = db
    .select({
      scope: leaderboardDirtyStates.scope,
      dirtyAt: leaderboardDirtyStates.dirtyAt,
      reason: leaderboardDirtyStates.reason,
    })
    .from(leaderboardDirtyStates)
  const rows =
    scopes && scopes.length > 0 ? await query.where(inArray(leaderboardDirtyStates.scope, [...scopes])) : await query

  return rows.map(row => ({
    scope: row.scope,
    dirtyAt: row.dirtyAt,
    reason: typeof row.reason === 'string' && row.reason.length > 0 ? row.reason : null,
  }))
}

async function clearLeaderboardDirtyStates(
  db: Database,
  states: readonly ScopedLeaderboardDirtyState[],
): Promise<void> {
  if (states.length === 0) return
  await db
    .delete(leaderboardDirtyStates)
    .where(
      or(
        ...states.map(state =>
          and(eq(leaderboardDirtyStates.scope, state.scope), eq(leaderboardDirtyStates.dirtyAt, state.dirtyAt)),
        ),
      ),
    )
}
