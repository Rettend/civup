CREATE TABLE social_profiles (
  player_id TEXT PRIMARY KEY NOT NULL REFERENCES players(id),
  username TEXT COLLATE NOCASE,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  profile_checked_at INTEGER NOT NULL DEFAULT 0,
  presence_visibility TEXT NOT NULL DEFAULT 'friends' CHECK(presence_visibility IN ('everyone','friends','nobody')),
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  presence_state TEXT NOT NULL DEFAULT 'online',
  presence_session_id TEXT,
  presence_session_public INTEGER NOT NULL DEFAULT 0,
  preferences_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(preferences_json))
);
CREATE INDEX social_profiles_username ON social_profiles(username COLLATE NOCASE, player_id);
INSERT INTO social_profiles(player_id,username,display_name,avatar_url,profile_checked_at)
SELECT discord_id,username,coalesce(global_name,username),avatar_url,updated_at FROM discord_profiles;

CREATE TABLE social_friends (
  id TEXT PRIMARY KEY NOT NULL,
  low_id TEXT NOT NULL REFERENCES players(id),
  high_id TEXT NOT NULL REFERENCES players(id),
  requested_by TEXT NOT NULL REFERENCES players(id),
  state TEXT NOT NULL CHECK(state IN ('pending','accepted')),
  updated_at INTEGER NOT NULL,
  UNIQUE(low_id,high_id), CHECK(low_id < high_id), CHECK(requested_by IN (low_id,high_id))
);
CREATE INDEX social_friends_low ON social_friends(low_id,updated_at DESC,id DESC);
CREATE INDEX social_friends_high ON social_friends(high_id,updated_at DESC,id DESC);

CREATE TABLE social_controls (
  owner_id TEXT NOT NULL REFERENCES players(id),
  target_id TEXT NOT NULL REFERENCES players(id),
  blocked INTEGER NOT NULL DEFAULT 0 CHECK(blocked IN (0,1)),
  muted INTEGER NOT NULL DEFAULT 0 CHECK(muted IN (0,1)),
  PRIMARY KEY(owner_id,target_id), CHECK(owner_id != target_id)
);
CREATE INDEX social_controls_target ON social_controls(target_id,owner_id);
CREATE TRIGGER social_controls_limit BEFORE INSERT ON social_controls
WHEN NOT EXISTS(SELECT 1 FROM social_controls WHERE owner_id=NEW.owner_id AND target_id=NEW.target_id)
AND (SELECT count(*) FROM social_controls WHERE owner_id=NEW.owner_id)>=200
BEGIN SELECT RAISE(ABORT,'Control list full'); END;

CREATE TABLE social_invites (
  id TEXT PRIMARY KEY NOT NULL,
  sender_id TEXT NOT NULL REFERENCES players(id),
  recipient_id TEXT NOT NULL REFERENCES players(id),
  session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','declined','withdrawn','expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  read_at INTEGER,
  UNIQUE(sender_id,request_id), CHECK(sender_id != recipient_id)
);
CREATE INDEX social_invites_recipient ON social_invites(recipient_id,state,created_at DESC);

CREATE TABLE social_inbox (
  id TEXT PRIMARY KEY NOT NULL,
  recipient_id TEXT NOT NULL REFERENCES players(id),
  event TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  action_id TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  resolved_at INTEGER,
  UNIQUE(recipient_id,dedupe_key)
);
CREATE INDEX social_inbox_page ON social_inbox(recipient_id,created_at DESC,id DESC);
CREATE INDEX social_inbox_unread ON social_inbox(recipient_id,created_at DESC,id DESC) WHERE read_at IS NULL;
CREATE INDEX social_inbox_actionable ON social_inbox(recipient_id,created_at DESC,id DESC) WHERE action_id IS NOT NULL AND resolved_at IS NULL;
CREATE INDEX social_inbox_action ON social_inbox(action_id,recipient_id);
CREATE INDEX social_inbox_expiry ON social_inbox(expires_at,id)
WHERE action_id IS NOT NULL AND resolved_at IS NULL AND expires_at IS NOT NULL;

CREATE TABLE social_limits (
  player_id TEXT NOT NULL REFERENCES players(id),
  bucket TEXT NOT NULL,
  count INTEGER NOT NULL,
  resets_at INTEGER NOT NULL,
  PRIMARY KEY(player_id,bucket)
);
