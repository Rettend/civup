import type { Env } from '../../env.ts'
import type { MatchVoiceEvent } from './coordinator.ts'
import { DurableObject } from 'cloudflare:workers'
import { getKvStore } from '../kv/batch.ts'
import { matchVoiceCoordinatorName } from './client.ts'
import { MatchVoiceCoordinatorCore } from './coordinator.ts'
import { isSnowflake } from './index.ts'

const GUILD_KEY = 'guild-id'
/** The name callers used. Coordinators created before location hints were named by the server id alone. */
const NAME_KEY = 'name'

/** One per Discord server, named by its id and location hint. See MatchVoiceCoordinatorCore. */
export class MatchVoiceCoordinator extends DurableObject<Env['Bindings']> {
  private core: MatchVoiceCoordinatorCore | undefined

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 })
    const body = await request.json<{ guildId?: unknown; name?: unknown; event?: MatchVoiceEvent }>().catch(() => null)
    if (!body?.event || !isSnowflake(body.guildId)) return Response.json({ error: 'Bad request' }, { status: 400 })
    const name = typeof body.name === 'string' ? body.name : body.guildId
    if (name !== this.currentName(body.guildId))
      return Response.json({ error: 'This voice coordinator was replaced' }, { status: 409 })
    const core = await this.load(body.guildId, name)
    if (core.guildId !== body.guildId) return Response.json({ error: 'Wrong server' }, { status: 409 })
    try {
      return Response.json(await core.handle(body.event))
    } catch (error) {
      console.error('[match-voice] voice work failed', { guildId: body.guildId, event: body.event.type }, error)
      return Response.json({ error: 'Voice work failed' }, { status: 503 })
    }
  }

  override async alarm(): Promise<void> {
    const guildId = await this.ctx.storage.get<string>(GUILD_KEY)
    if (!guildId) return
    const name = (await this.ctx.storage.get<string>(NAME_KEY)) ?? guildId
    if (name !== this.currentName(guildId)) {
      // Another coordinator does this server's voice work now; this one must never run alongside it.
      await this.ctx.storage.deleteAlarm()
      console.warn('[match-voice] a replaced voice coordinator stopped its alarm', { guildId, name })
      return
    }
    await (await this.load(guildId, name)).alarm()
  }

  private currentName(guildId: string) {
    return matchVoiceCoordinatorName(guildId, this.env.MATCH_VOICE_LOCATION_HINT)
  }

  private async load(guildId: string, name: string) {
    if (this.core) return this.core
    const stored = await this.ctx.storage.get<string>(GUILD_KEY)
    if (!stored) await this.ctx.storage.put(GUILD_KEY, guildId)
    if (!(await this.ctx.storage.get<string>(NAME_KEY))) await this.ctx.storage.put(NAME_KEY, name)
    this.core = new MatchVoiceCoordinatorCore(
      { DB: this.env.DB, KV: getKvStore(this.env), DISCORD_TOKEN: this.env.DISCORD_TOKEN },
      stored ?? guildId,
      {
        clock: Date.now,
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        setAlarm: async at => {
          if (at == null) await this.ctx.storage.deleteAlarm()
          else await this.ctx.storage.setAlarm(at)
        },
      },
    )
    return this.core
  }
}
