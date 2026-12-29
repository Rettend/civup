import type { SocialDatabase } from './common.ts'
import type { PlayerPresence, PresenceState, PresenceVisibility, SocialPlayer } from '@civup/session'
import { socialSessionPhasesSql, SocialError } from './common.ts'

export async function syncSocialProfile(db: SocialDatabase, profile: SocialPlayer, now = Date.now()) {
  await db.batch([
    db
      .prepare(`INSERT INTO social_profiles(player_id,username,display_name,avatar_url,profile_checked_at) VALUES (?,?,?,?,?)
    ON CONFLICT(player_id) DO UPDATE SET username=excluded.username,display_name=excluded.display_name,avatar_url=excluded.avatar_url,profile_checked_at=excluded.profile_checked_at`)
      .bind(profile.playerId, profile.username, profile.displayName, profile.avatarUrl, now),
    db
      .prepare('UPDATE players SET display_name=?,avatar_url=? WHERE id=?')
      .bind(profile.displayName, profile.avatarUrl, profile.playerId),
  ])
}

export async function registerSocialActor(
  db: SocialDatabase,
  actor: { userId: string; displayName: string | null; avatarUrl: string | null },
  discordToken?: string,
) {
  const row = await db
    .prepare(
      'SELECT player_id AS playerId,username,display_name AS displayName,avatar_url AS avatarUrl,profile_checked_at AS checkedAt FROM social_profiles WHERE player_id=?',
    )
    .bind(actor.userId)
    .first<SocialPlayer & { checkedAt: number }>()
  let profile: SocialPlayer | null = row
    ? { playerId: row.playerId, username: row.username, displayName: row.displayName, avatarUrl: row.avatarUrl }
    : null
  const interval = profile?.username ? 86400000 : 3600000
  if (profile && (!discordToken || row!.checkedAt > Date.now() - interval)) return profile
  if (!profile) {
    await db.batch([
      db
        .prepare(
          'INSERT INTO players(id,display_name,avatar_url,created_at) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING',
        )
        .bind(actor.userId, actor.displayName ?? actor.userId, actor.avatarUrl, Date.now()),
      db
        .prepare(
          'INSERT INTO social_profiles(player_id,display_name,avatar_url) VALUES (?,?,?) ON CONFLICT(player_id) DO NOTHING',
        )
        .bind(actor.userId, actor.displayName ?? actor.userId, actor.avatarUrl),
    ])
  }
  // Embedded sign-in has no authoritative username. Refresh it sparsely from Discord, never a nickname/body.
  if (discordToken) {
    const now = Date.now()
    const claim = await db
      .prepare(
        'UPDATE social_profiles SET profile_checked_at=? WHERE player_id=? AND profile_checked_at<? RETURNING player_id',
      )
      .bind(now, actor.userId, now - interval)
      .first()
    if (claim) {
      try {
        const response = await fetch(`https://discord.com/api/v10/users/${actor.userId}`, {
          headers: { Authorization: `Bot ${discordToken}` },
          signal: AbortSignal.timeout(5000),
        })
        if (response.ok) {
          const data = await response.json<{
            id?: string
            username?: string
            global_name?: string | null
            avatar?: string | null
          }>()
          if (data.id === actor.userId && typeof data.username === 'string' && data.username.length <= 80) {
            await syncSocialProfile(db, {
              playerId: actor.userId,
              username: data.username,
              displayName: data.global_name || data.username,
              avatarUrl:
                data.avatar && /^[\w]+$/.test(data.avatar)
                  ? `https://cdn.discordapp.com/avatars/${data.id}/${data.avatar}.png`
                  : null,
            })
          }
        }
      } catch {
        console.error('[social:profile] Discord profile refresh unavailable')
      }
    }
  }
  profile = await getSocialPlayer(db, actor.userId)
  return profile!
}

export function getSocialPlayer(db: SocialDatabase, id: string): Promise<SocialPlayer | null> {
  return db
    .prepare(
      'SELECT player_id AS playerId,username,display_name AS displayName,avatar_url AS avatarUrl FROM social_profiles WHERE player_id=?',
    )
    .bind(id)
    .first<SocialPlayer>()
}

export async function searchPlayers(db: SocialDatabase, actorId: string, raw: string, limit = 20) {
  const query = raw.trim().toLowerCase()
  if (!/^[a-z0-9_.]{2,32}$/.test(query)) throw new SocialError('Enter at least two characters of a Discord username.')
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new SocialError('Choose between 1 and 20 players.')
  return (
    await db
      .prepare(`SELECT player_id AS playerId,username,display_name AS displayName,avatar_url AS avatarUrl FROM social_profiles p
    WHERE username COLLATE NOCASE>=? AND username COLLATE NOCASE<? AND player_id!=?
    AND NOT EXISTS(SELECT 1 FROM social_controls WHERE blocked=1 AND ((owner_id=? AND target_id=p.player_id) OR (target_id=? AND owner_id=p.player_id)))
    ORDER BY username COLLATE NOCASE,player_id LIMIT ?`)
      .bind(query, `${query}\uffff`, actorId, actorId, actorId, limit)
      .all<SocialPlayer>()
  ).results
}

export async function setPresenceVisibility(db: SocialDatabase, id: string, visibility: unknown) {
  if (!['friends', 'everyone', 'nobody'].includes(visibility as string))
    throw new SocialError('Choose who can see your activity.')
  await db.prepare('UPDATE social_profiles SET presence_visibility=? WHERE player_id=?').bind(visibility, id).run()
  return visibility as PresenceVisibility
}

/** Foreground heartbeat/activity is sparse; state and session are derived by the server. */
export async function touchSocialPresence(
  db: SocialDatabase,
  id: string,
  state: PresenceState,
  sessionId: string | null,
  foreground = true,
  now = Date.now(),
  publicSession = false,
) {
  if (!foreground) {
    await db
      .prepare(
        'UPDATE social_profiles SET last_seen_at=0,presence_session_id=NULL WHERE player_id=? AND last_seen_at!=0',
      )
      .bind(id)
      .run()
    return
  }
  await db
    .prepare(
      'UPDATE social_profiles SET last_seen_at=?,presence_state=?,presence_session_id=?,presence_session_public=? WHERE player_id=? AND (last_seen_at<=? OR presence_state!=? OR presence_session_id IS NOT ? OR presence_session_public!=?)',
    )
    .bind(now, state, sessionId, Number(publicSession), id, now - 60000, state, sessionId, Number(publicSession))
    .run()
}

export async function readPresence(
  db: SocialDatabase,
  viewerId: string,
  ids: readonly string[],
  now = Date.now(),
): Promise<PlayerPresence[]> {
  if (!ids.length) return []
  if (ids.length > 50) throw new SocialError('Choose no more than 50 players.')
  return (
    await db
      .prepare(`SELECT p.player_id AS playerId,CASE WHEN p.presence_session_id IS NULL THEN p.presence_state WHEN d.session_id IS NULL THEN 'online'
      WHEN d.phase='open' THEN 'in_lobby' WHEN d.phase='active' THEN 'in_game' ELSE 'drafting' END AS state,
    CASE WHEN d.session_id IS NOT NULL AND (p.player_id=? OR p.presence_session_public=1) THEN d.session_id ELSE NULL END AS sessionId
    FROM social_profiles p LEFT JOIN session_directory d ON d.session_id=p.presence_session_id AND d.phase IN ${socialSessionPhasesSql}
      AND EXISTS(SELECT 1 FROM json_each(d.roster_json,'$.participants') member WHERE json_extract(member.value,'$.playerId')=p.player_id)
    WHERE p.player_id IN (${ids.map(() => '?').join(',')}) AND p.last_seen_at>? AND
    (p.player_id=? OR p.presence_visibility='everyone' OR (p.presence_visibility='friends' AND EXISTS(
      SELECT 1 FROM social_friends f WHERE f.state='accepted' AND ((f.low_id=p.player_id AND f.high_id=?) OR (f.high_id=p.player_id AND f.low_id=?)))))
    AND NOT EXISTS(SELECT 1 FROM social_controls WHERE blocked=1 AND ((owner_id=? AND target_id=p.player_id) OR (owner_id=p.player_id AND target_id=?)))`)
      .bind(viewerId, ...ids, now - 180000, viewerId, viewerId, viewerId, viewerId, viewerId)
      .all<PlayerPresence>()
  ).results
}
