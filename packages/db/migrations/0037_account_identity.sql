CREATE TABLE auth_users (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT,
  image TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'moderator')),
  created_at INTEGER NOT NULL
);

CREATE TABLE auth_accounts (
  user_id TEXT NOT NULL REFERENCES auth_users(id),
  provider TEXT NOT NULL CHECK (provider IN ('discord', 'steam')),
  provider_account_id TEXT NOT NULL,
  PRIMARY KEY (provider, provider_account_id),
  UNIQUE (user_id, provider),
  UNIQUE (user_id, provider, provider_account_id)
);

CREATE TABLE account_players (
  account_id TEXT PRIMARY KEY NOT NULL REFERENCES auth_users(id),
  player_id TEXT NOT NULL UNIQUE REFERENCES players(id),
  discord_id TEXT NOT NULL UNIQUE,
  discord_provider TEXT NOT NULL DEFAULT 'discord' CHECK (discord_provider = 'discord'),
  CHECK (player_id = discord_id),
  FOREIGN KEY (account_id, discord_provider, discord_id)
    REFERENCES auth_accounts(user_id, provider, provider_account_id)
);

CREATE TRIGGER auth_discord_retained BEFORE DELETE ON auth_accounts
WHEN OLD.provider = 'discord'
BEGIN SELECT RAISE(ABORT, 'Required identity'); END;

CREATE TRIGGER auth_discord_immutable BEFORE UPDATE ON auth_accounts
WHEN OLD.provider = 'discord' AND
  (NEW.provider != OLD.provider OR NEW.provider_account_id != OLD.provider_account_id OR NEW.user_id != OLD.user_id)
BEGIN SELECT RAISE(ABORT, 'Required identity'); END;

CREATE TRIGGER auth_steam_requires_discord BEFORE INSERT ON auth_accounts
WHEN NEW.provider = 'steam' AND NOT EXISTS (SELECT 1 FROM account_players WHERE account_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'Required identity'); END;

CREATE TRIGGER auth_steam_owner_verified BEFORE UPDATE ON auth_accounts
WHEN NEW.provider = 'steam' AND NOT EXISTS (SELECT 1 FROM account_players WHERE account_id = NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'Required identity'); END;

CREATE TABLE discord_profiles (
  discord_id TEXT PRIMARY KEY NOT NULL REFERENCES account_players(discord_id),
  username TEXT NOT NULL,
  global_name TEXT,
  avatar_url TEXT,
  locale TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE auth_verifications (
  id TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  version INTEGER NOT NULL
);
CREATE INDEX auth_verifications_expiry ON auth_verifications(expires_at);
