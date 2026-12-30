import type { AdminCommandContext, AdminComponentContext } from './types.ts'
import { Button, Components } from 'discord-hono'
import { createDb } from '@civup/db'
import { requestSeasonStartAlarm } from '../../maintenance/maintenance-client.ts'
import { getKvStore } from '../../services/kv/batch.ts'
import { refreshConfiguredLeaderboards } from '../../services/leaderboard/message.ts'
import { hasAdminPermission } from '../../services/permissions/index.ts'
import {
  clearSeasonConfirmation,
  createSeasonConfirmation,
  getSeasonConfirmation,
} from '../../services/season/confirmation.ts'
import { formatSeasonName, getActiveSeason } from '../../services/season/index.ts'
import { endRankedSeason, runSeasonEndFollowUp } from '../../services/season/lifecycle.ts'
import {
  cancelScheduledSeasonStart,
  checkSeasonStart,
  DEFAULT_NEW_SEASON_RESET_FACTOR,
  getScheduledSeasonStart,
  scheduleRankedSeasonStart,
  SeasonStartRefused,
  startRankedSeason,
} from '../../services/season/start.ts'
import { factory } from '../../setup.ts'
import {
  getInteractionUserId,
  sendEphemeralResponse,
  sendTransientEphemeralResponse,
  updateSeasonActionPrompt,
} from './shared.ts'

export function handleSeasonStart(c: AdminCommandContext) {
  const guildId = c.interaction.guild_id
  const actorId = getInteractionUserId(c)

  if (!guildId || !actorId) {
    return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
      await sendTransientEphemeralResponse(c, 'This command can only be used in a server.', 'error')
    })
  }

  return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
    const db = createDb(c.env.DB)
    const parsedSeasonNumber = parseSeasonNumberOption(c.var.season_number)
    if (parsedSeasonNumber.error) {
      await sendTransientEphemeralResponse(c, parsedSeasonNumber.error, 'error')
      return
    }
    await promptRankedSeasonStart(c, db, { guildId, actorId, seasonNumber: parsedSeasonNumber.value })
  })
}

export function handleSeasonEnd(c: AdminCommandContext) {
  const guildId = c.interaction.guild_id
  const actorId = getInteractionUserId(c)

  if (!guildId || !actorId) {
    return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
      await sendTransientEphemeralResponse(c, 'This command can only be used in a server.', 'error')
    })
  }

  return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
    const db = createDb(c.env.DB)
    const activeSeason = await getActiveSeason(db)
    if (!activeSeason) {
      await sendTransientEphemeralResponse(c, 'There is no active season to end.', 'error')
      return
    }

    const token = await createSeasonConfirmation(c.env.KV, {
      guildId,
      actorId,
      action: 'end',
      seasonName: activeSeason.name,
    })

    const components = new Components().row(
      new Button('admin-season-confirm', 'Confirm', 'Danger').custom_id(token),
      new Button('admin-season-cancel', 'Cancel', 'Secondary').custom_id(token),
    )

    await sendEphemeralResponse(
      c,
      `End **${activeSeason.name}** now? New ranked games stop right away. Results of games that already started can still be reported for 2 days.`,
      'info',
      { components, autoDeleteMs: null },
    )
  })
}

export const component_admin_season_confirm = factory.component(
  new Button('admin-season-confirm', 'Confirm', 'Primary'),
  async c => {
    const token = c.var.custom_id
    if (!token) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(c, 'Season confirmation token was missing.', 'error')
      })
    }

    if (!hasAdminPermission({ permissions: c.interaction.member?.permissions })) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(
          c,
          'You need Administrator or Manage Server permission for this action.',
          'error',
        )
      })
    }

    const actorId = getInteractionUserId(c)
    const guildId = c.interaction.guild_id
    if (!actorId || !guildId) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(c, 'This action can only be used in a server.', 'error')
      })
    }

    const pending = await getSeasonConfirmation(c.env.KV, token)
    if (!pending) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(c, 'This confirmation expired. Run the command again.', 'error')
      })
    }

    if (pending.actorId !== actorId || pending.guildId !== guildId) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(c, 'Only the original command author can confirm this action.', 'error')
      })
    }

    return c.update().resDefer(async (c: AdminComponentContext) => {
      await clearSeasonConfirmation(c.env.KV, token)
      const kv = getKvStore(c.env)

      if (pending.action === 'start') {
        await confirmRankedSeasonStart(c, kv, pending)
        return
      }
      await confirmRankedSeasonEnd(c, createDb(c.env.DB), kv, guildId)
    })
  },
)

function parseSeasonNumberOption(raw?: string): { value: number | null; error: string | null } {
  if (!raw) return { value: null, error: null }

  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return { value: null, error: 'Season number must be a positive integer.' }

  const value = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(value) || value < 1)
    return { value: null, error: 'Season number must be a positive integer.' }
  return { value, error: null }
}

export const component_admin_season_cancel = factory.component(
  new Button('admin-season-cancel', 'Cancel', 'Secondary'),
  async c => {
    const token = c.var.custom_id
    if (!token) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(c, 'Season confirmation token was missing.', 'error')
      })
    }

    const actorId = getInteractionUserId(c)
    const guildId = c.interaction.guild_id
    if (!actorId || !guildId) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(c, 'This action can only be used in a server.', 'error')
      })
    }

    const pending = await getSeasonConfirmation(c.env.KV, token)
    if (!pending) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(c, 'This confirmation already expired or was already handled.', 'info')
      })
    }

    if (pending.actorId !== actorId || pending.guildId !== guildId) {
      return c.flags('EPHEMERAL').resDefer(async (c: AdminComponentContext) => {
        await sendTransientEphemeralResponse(
          c,
          'Only the original command author can cancel this confirmation.',
          'error',
        )
      })
    }

    return c.update().resDefer(async (c: AdminComponentContext) => {
      await clearSeasonConfirmation(c.env.KV, token)
      await updateSeasonActionPrompt(c, 'Cancelled season action.', 'info')
    })
  },
)

const SEASON_START_PARSE_ERROR = 'Start time must look like 2026-12-20 18:00 (UTC), or be left empty to start now.'

/** Reads a UTC start time. Empty or "now" means right away. */
function parseStartsAtOption(raw?: string): { value: number | null; error: string | null } {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed || trimmed.toLowerCase() === 'now') return { value: null, error: null }
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(trimmed)
  if (!match) return { value: null, error: SEASON_START_PARSE_ERROR }
  const [, year, month, day, hour = '0', minute = '0'] = match
  const value = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute))
  if (!Number.isFinite(value) || new Date(value).getUTCMonth() !== Number(month) - 1)
    return { value: null, error: SEASON_START_PARSE_ERROR }
  return { value, error: null }
}

function parseResetFactorOption(raw?: string): { value: number | null; error: string | null } {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return { value: null, error: null }
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value < 0 || value > 1)
    return { value: null, error: 'Reset factor must be a number from 0 to 1, like 0.5.' }
  return { value, error: null }
}

function discordTime(at: number): string {
  return `<t:${Math.floor(at / 1000)}:f>`
}

async function promptRankedSeasonStart(
  c: AdminCommandContext,
  db: ReturnType<typeof createDb>,
  input: { guildId: string; actorId: string; seasonNumber: number | null },
) {
  const parsedStart = parseStartsAtOption(c.var.starts_at)
  if (parsedStart.error) {
    await sendTransientEphemeralResponse(c, parsedStart.error, 'error')
    return
  }
  const parsedReset = parseResetFactorOption(c.var.reset_factor)
  if (parsedReset.error) {
    await sendTransientEphemeralResponse(c, parsedReset.error, 'error')
    return
  }
  const now = Date.now()
  const later = parsedStart.value != null && parsedStart.value > now + 60_000
  const resetFactor = parsedReset.value ?? DEFAULT_NEW_SEASON_RESET_FACTOR
  let checked
  try {
    checked = await checkSeasonStart(db, {
      seasonNumber: input.seasonNumber,
      startsAt: later ? parsedStart.value : null,
      resetFactor,
      scheduling: later,
      now,
    })
  } catch (error) {
    if (error instanceof SeasonStartRefused) {
      await sendTransientEphemeralResponse(c, error.message, 'error')
      return
    }
    console.error('[admin] Could not check the season start:', error)
    await sendTransientEphemeralResponse(c, 'Could not check the season start. Try again in a moment.', 'error')
    return
  }
  const seasonName = formatSeasonName(checked.seasonNumber)
  const token = await createSeasonConfirmation(c.env.KV, {
    guildId: input.guildId,
    actorId: input.actorId,
    action: 'start',
    seasonName,
    seasonNumber: checked.seasonNumber,
    startsAt: later ? parsedStart.value : now,
    resetFactor,
  })
  const components = new Components().row(
    new Button('admin-season-confirm', 'Confirm', 'Primary').custom_id(token),
    new Button('admin-season-cancel', 'Cancel', 'Secondary').custom_id(token),
  )
  const carried = checked.previous
    ? ` Ratings carry over from ${checked.previous.name}.`
    : ' Ratings carry over from the current standings.'
  await sendEphemeralResponse(
    c,
    `${later ? `Schedule **${seasonName}** to start on ${discordTime(parsedStart.value!)}?` : `Start **${seasonName}** now?`}${carried} Rating uncertainty moves ${Math.round(resetFactor * 100)}% back toward the starting value.`,
    'info',
    { components, autoDeleteMs: null },
  )
}

async function confirmRankedSeasonStart(
  c: AdminComponentContext,
  kv: ReturnType<typeof getKvStore>,
  pending: NonNullable<Awaited<ReturnType<typeof getSeasonConfirmation>>>,
) {
  try {
    const db = createDb(c.env.DB)
    const now = Date.now()
    const request = {
      seasonNumber: pending.seasonNumber,
      startsAt: pending.startsAt,
      resetFactor: pending.resetFactor,
      now,
    }
    if (pending.startsAt != null && pending.startsAt > now + 60_000) {
      const scheduled = await scheduleRankedSeasonStart(db, kv, { ...request, createdBy: pending.actorId })
      await requestSeasonStartAlarm(c.env.MaintenanceDO, scheduled.startsAt).catch(error => {
        console.error('[admin] Could not set the exact season start time; the hourly check will start it:', error)
      })
      await updateSeasonActionPrompt(
        c,
        `**${formatSeasonName(scheduled.seasonNumber)}** will start on ${discordTime(scheduled.startsAt)}.`,
        'success',
      )
      return
    }
    const { season, notes } = await startRankedSeason(db, kv, { ...request, startsAt: null })
    await refreshConfiguredLeaderboards(db, kv, c.env.DISCORD_TOKEN).catch(error => {
      console.error('[admin] Could not refresh leaderboards after the season started:', error)
    })
    await updateSeasonActionPrompt(
      c,
      [`Started **${season.name}**. Ranked games count toward it now.`, ...notes].join(' '),
      'success',
    )
  } catch (error) {
    if (error instanceof SeasonStartRefused) {
      await updateSeasonActionPrompt(c, error.message, 'error')
      return
    }
    console.error('[admin] Could not start the season:', error)
    await updateSeasonActionPrompt(c, 'Could not start the season. Try again in a few minutes.', 'error')
  }
}

async function confirmRankedSeasonEnd(
  c: AdminComponentContext,
  db: ReturnType<typeof createDb>,
  kv: ReturnType<typeof getKvStore>,
  guildId: string,
) {
  try {
    const season = await endRankedSeason(db)
    await runSeasonEndFollowUp(
      db,
      { kv, token: c.env.DISCORD_TOKEN, guildId, sessionNamespace: c.env.SessionDO },
      season,
    ).catch(error => {
      // The hourly check repeats this step.
      console.error('[admin] Could not finish tidying up after the season ended:', error)
    })
    await refreshConfiguredLeaderboards(db, kv, c.env.DISCORD_TOKEN).catch(error => {
      console.error('[admin] Could not refresh leaderboards after the season ended:', error)
    })
    await updateSeasonActionPrompt(
      c,
      `Ended **${season.name}**. Results can still be reported until ${discordTime(season.reportingDeadline!)}.`,
      'success',
    )
  } catch (error) {
    console.error('[admin] Could not end the season:', error)
    const known =
      error instanceof Error &&
      /^(There is no active season|Results are still being saved|This season is still being set up|A season cannot end)/.test(
        error.message,
      )
    await updateSeasonActionPrompt(
      c,
      known ? (error as Error).message : 'Could not end the season. Try again in a few minutes.',
      'error',
    )
  }
}

export function handleSeasonCancelStart(c: AdminCommandContext) {
  return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
    const kv = getKvStore(c.env)
    const scheduled = await getScheduledSeasonStart(kv)
    if (!scheduled) {
      await sendTransientEphemeralResponse(c, 'No season start is scheduled.', 'info')
      return
    }
    await cancelScheduledSeasonStart(kv)
    await requestSeasonStartAlarm(c.env.MaintenanceDO, null).catch(error => {
      console.error('[admin] Could not clear the season start alarm:', error)
    })
    await sendTransientEphemeralResponse(
      c,
      `Cancelled the start of **${formatSeasonName(scheduled.seasonNumber)}**.`,
      'success',
    )
  })
}
