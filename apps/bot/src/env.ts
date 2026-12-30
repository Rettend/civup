import type { AccountIdentity } from './services/account/auth.ts'

export interface Env {
  Variables: { accountIdentity: AccountIdentity | undefined }
  Bindings: {
    DB: D1Database
    KV: KVNamespace
    AUTOSAVE_UPLOADS?: R2Bucket
    Activity?: DurableObjectNamespace
    MaintenanceDO?: DurableObjectNamespace
    MatchVoiceCoordinator?: DurableObjectNamespace
    SessionDO?: DurableObjectNamespace
    DISCORD_APPLICATION_ID: string
    DISCORD_PUBLIC_KEY: string
    DISCORD_TOKEN: string
    ALLOWED_DISCORD_GUILD_ID?: string
    ALLOWED_DISCORD_GUILD_IDS?: string
    /** Durable Object location hint for match voice coordinators, near the D1 primary, such as `eeur`. */
    MATCH_VOICE_LOCATION_HINT?: string
    /** Location hint for session objects created from now on. Unset leaves placement to Cloudflare. */
    SESSION_LOCATION_HINT?: string
    ACTIVITY_PUBLIC_ORIGIN?: string
    ENABLE_DEBUG_LOBBY_FILL?: string
    CIVUP_SECRET?: string
    GAME_ANALYSIS_SECRET?: string
    CIVUP_INTERACTION_ENDPOINT_URL?: string
    ACCOUNT_AUTH_SECRET?: string
    ACCOUNT_PUBLIC_ORIGIN?: string
    ACCOUNT_TRUSTED_ORIGINS?: string
    ACCOUNT_DESKTOP_CALLBACK?: string
    /** Only 'false' enables website sign-in. */
    ACCOUNT_APP_ONLY?: string
    /** Only 'false' enables app uploads. */
    APP_UPLOADS_DISABLED?: string
    APP_GAME_DETAILS_ENABLED?: string
    DISCORD_CLIENT_SECRET?: string
    DISCORD_CLIENT_ID?: string
  }
}
