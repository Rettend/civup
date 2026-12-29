import type { PublicPlayTypeFilter } from '@civup/session/public-statistics'
import type { SQL } from 'drizzle-orm'
import { eq, sql } from 'drizzle-orm'
import { matches, matchParticipants, tournamentMatches } from '@civup/db'
import { GAME_MODES, redDeathLeaderMap, toLeaderboardMode } from '@civup/game'

const draftValue = (path: string) =>
  `(case when json_valid("matches"."draft_data") then json_extract("matches"."draft_data", '$.${path}') end)`
const draftFlag = (key: string): SQL<number> => sql.raw(`coalesce(${draftValue(key)}, 0)`) as SQL<number>

/** The choice saved with the lobby. Null for matches from before lobbies saved it, which were all rated. */
export const storedPlayType = sql.raw(draftValue('gameSettings.playType')) as SQL<'normal' | 'ranked' | null>
export const storedCivBlitz = draftFlag('civBlitz')
export const storedRedDeath = draftFlag('redDeath')

/** Matches `getStoredGameModeContext`. */
export const storedLeaderboardMode = sql<string | null>`case
  when ${storedPlayType} = 'normal' or ${storedCivBlitz} then null
  when ${matches.gameMode} not in (${sql.join(
    GAME_MODES.map(mode => sql`${mode}`),
    sql`,`,
  )}) then null
  when ${storedRedDeath} then 'red-death'
  else case ${matches.gameMode} ${sql.join(
    GAME_MODES.map(mode => sql`when ${mode} then ${toLeaderboardMode(mode)}`),
    sql` `,
  )} end
end`

export function playTypeCondition(playType: PublicPlayTypeFilter | undefined) {
  return playType && playType !== 'all' ? eq(storedPlayType, playType) : undefined
}

export const ordinaryLeaderMatch = sql`${matches.status} = 'completed'
  and ${matchParticipants.civId} != ''
  and ${matchParticipants.civId} not in (select value from json_each(${JSON.stringify([...redDeathLeaderMap.keys()])}))
  and not ${storedCivBlitz}
  and not ${storedRedDeath}
  and not exists(select 1 from ${tournamentMatches} where ${tournamentMatches.matchId} = ${matches.id} or ${tournamentMatches.sessionId} = ${matches.id})`
