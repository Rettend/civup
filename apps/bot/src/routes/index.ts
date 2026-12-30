import type { Env } from '../env.ts'
import type { Hono } from 'hono'
import { registerAccountRoutes } from './account.ts'
import { registerActivityAdminRoutes } from './activity-admin.ts'
import { registerActivityRoutes } from './activity.ts'
import { registerAutomaticResultRoutes } from './automatic-results.ts'
import { registerDivisionRoleRoutes } from './division-roles.ts'
import { registerExternalGameArchiveRoutes } from './external-game-archive.ts'
import { registerGameArchivePublicCors, registerGameArchiveRoutes } from './game-archive.ts'
import { registerLobbyRoutes } from './lobby/index.ts'
import { registerMatchChangeRoutes } from './match-changes.ts'
import { registerMatchVoiceAdminRoutes } from './match-voice-admin.ts'
import { registerMatchVoteRoutes } from './match-votes.ts'
import { registerMatchRoutes } from './match.ts'
import { registerPublicStatisticsRoutes } from './public-statistics.ts'
import { registerSessionRoutes } from './sessions.ts'
import { registerSocialRoutes } from './social.ts'
import { registerTrophyRoutes } from './trophies.ts'
import { registerUploadRoutes } from './uploads.ts'
import { registerVoiceRoutes } from './voice.ts'

export function registerApiRoutes(app: Hono<Env>) {
  registerGameArchivePublicCors(app)
  registerAccountRoutes(app)
  registerVoiceRoutes(app)
  registerSocialRoutes(app)
  registerGameArchiveRoutes(app)
  registerExternalGameArchiveRoutes(app)
  registerPublicStatisticsRoutes(app)
  registerActivityAdminRoutes(app)
  registerActivityRoutes(app)
  registerLobbyRoutes(app)
  registerSessionRoutes(app)
  registerMatchRoutes(app)
  registerMatchVoteRoutes(app)
  registerMatchChangeRoutes(app)
  registerTrophyRoutes(app)
  registerAutomaticResultRoutes(app)
  registerUploadRoutes(app)
  registerDivisionRoleRoutes(app)
  registerMatchVoiceAdminRoutes(app)
}
