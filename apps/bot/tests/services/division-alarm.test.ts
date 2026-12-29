import type { DivisionAlarmRun } from '../../src/maintenance/division-alarm.ts'
import { describe, expect, spyOn, test } from 'bun:test'
import {
  armDivisionAlarm,
  disarmDivisionAlarm,
  divisionAlarmStatus,
  runDivisionAlarm,
} from '../../src/maintenance/division-alarm.ts'

function fixture(alarmAt: number | null = null) {
  const data = new Map<string, unknown>()
  const alarms: number[] = []
  const writes: string[] = []
  const store = {
    async get<T>(key: string) {
      return structuredClone(data.get(key)) as T | undefined
    },
    async put<T>(key: string, value: T) {
      writes.push(`put:${key}`)
      data.set(key, structuredClone(value))
    },
    async list<T>({ prefix }: { prefix: string }) {
      return new Map([...data].filter(([key]) => key.startsWith(prefix))) as Map<string, T>
    },
    async delete(key: string) {
      writes.push(`delete:${key}`)
      return data.delete(key)
    },
    async getAlarm() {
      return alarmAt
    },
    async setAlarm(at: number) {
      writes.push('setAlarm')
      alarms.push(at)
      alarmAt = at
    },
    async deleteAlarm() {
      writes.push('deleteAlarm')
      alarmAt = null
    },
  }
  return {
    store,
    data,
    alarms,
    writes,
    consumeAlarm() {
      // Cloudflare reports no scheduled alarm inside a running handler until it calls setAlarm.
      const at = alarmAt
      alarmAt = null
      return at
    },
  }
}

describe('division alarm scheduling', () => {
  test.each([
    { name: 'missing', current: null, expected: 11_000 },
    { name: 'overdue', current: 9000, expected: 11_000 },
    { name: 'due now', current: 10_000, expected: 11_000 },
    { name: 'later future', current: 12_000, expected: 11_000 },
    { name: 'earlier future', current: 10_500, expected: 10_500 },
    { name: 'same future', current: 11_000, expected: 11_000 },
  ])('arms a guild with a $name alarm', async ({ current, expected }) => {
    const f = fixture(current)
    await armDivisionAlarm(f.store, 'guild-a', 11_000, 10_000)
    expect(await f.store.getAlarm()).toBe(expected)
    expect(f.data.get('division-alarm:guild-a')).toBe(11_000)
    expect(f.alarms).toHaveLength(current === expected ? 0 : 1)
  })

  test('clamps an already elapsed next-work timestamp into the future', async () => {
    const f = fixture(8000)
    await armDivisionAlarm(f.store, 'guild-a', 9000, 10_000)
    expect(f.alarms).toEqual([11_000])
  })

  test('an elapsed next-work timestamp does not postpone an earlier future alarm', async () => {
    const f = fixture(10_500)
    await armDivisionAlarm(f.store, 'guild-a', 9000, 10_000)
    expect(await f.store.getAlarm()).toBe(10_500)
    expect(f.alarms).toEqual([])
  })

  test('status reads an overdue alarm and persisted summary without writing or rearming', async () => {
    const f = fixture(9000)
    const summary: DivisionAlarmRun = {
      startedAt: 7000,
      finishedAt: null,
      retryCount: 2,
      outcome: 'running',
      processedGuilds: 0,
      failedGuilds: 0,
      nextAlarmAt: null,
      lastError: null,
    }
    f.data.set('division-alarm:guild-a', true)
    f.data.set('division-alarm-last-run', summary)
    const before = structuredClone(f.data)
    expect(await divisionAlarmStatus(f.store, 'guild-a')).toEqual({
      alarmAt: 9000,
      guildArmed: true,
      lastRun: summary,
    })
    expect(await divisionAlarmStatus(f.store, 'guild-b')).toEqual({
      alarmAt: 9000,
      guildArmed: false,
      lastRun: summary,
    })
    expect(f.writes).toEqual([])
    expect(f.data).toEqual(before)
    expect(await divisionAlarmStatus(fixture().store, 'guild-a')).toEqual({
      alarmAt: null,
      guildArmed: false,
      lastRun: null,
    })
  })

  test('an alarm failure retains work and bounded later passes resume and drain it', async () => {
    const f = fixture()
    const log = spyOn(console, 'error').mockImplementation(() => {})
    let now = 10_000
    let remaining = 5
    let attempts = 0
    const observed: number[] = []
    const maintain = async (guildId: string) => {
      expect(guildId).toBe('guild-a')
      const running = (await divisionAlarmStatus(f.store, guildId)).lastRun
      expect(running?.outcome).toBe('running')
      expect(running?.finishedAt).toBeNull()
      attempts++
      if (attempts === 1) throw new Error('Temporary policy read failure')
      remaining -= Math.min(2, remaining)
      observed.push(remaining)
      return remaining ? now + 1000 : null
    }
    try {
      await armDivisionAlarm(f.store, 'guild-a', now + 1000, now)
      now = f.consumeAlarm()!
      await runDivisionAlarm(f.store, maintain, { now: () => now, retryCount: 3 })
      const failed = await divisionAlarmStatus(f.store, 'guild-a')
      expect(failed).toMatchObject({
        alarmAt: now + 30_000,
        guildArmed: true,
        lastRun: {
          startedAt: now,
          finishedAt: now,
          retryCount: 3,
          outcome: 'retry',
          failedGuilds: 1,
          lastError: 'Temporary policy read failure',
        },
      })
      expect(remaining).toBe(5)
      // Fire only the alarms actually scheduled by production code, not an independent test loop condition.
      for (let pass = 0; pass < 3; pass++) {
        const at = f.consumeAlarm()
        expect(at).not.toBeNull()
        now = at!
        await runDivisionAlarm(f.store, maintain, { now: () => now })
        expect(f.data.size).toBeLessThanOrEqual(2)
      }
      expect(observed).toEqual([3, 1, 0])
      expect(await divisionAlarmStatus(f.store, 'guild-a')).toMatchObject({
        alarmAt: null,
        guildArmed: false,
        lastRun: { outcome: 'completed', lastError: null, processedGuilds: 1, failedGuilds: 0 },
      })
      expect(f.data.size).toBe(1)
      expect(log).toHaveBeenCalledTimes(1)
    } finally {
      log.mockRestore()
    }
  })

  test('one failed guild does not stop another guild; the earliest next pass wins', async () => {
    const f = fixture()
    const log = spyOn(console, 'error').mockImplementation(() => {})
    f.data.set('division-alarm:guild-a', true)
    f.data.set('division-alarm:guild-b', true)
    f.data.set('division-alarm:guild-c', true)
    const visited: string[] = []
    try {
      await runDivisionAlarm(
        f.store,
        async guildId => {
          visited.push(guildId)
          if (guildId === 'guild-a') throw new Error('x'.repeat(2000))
          return guildId === 'guild-b' ? 12_000 : null
        },
        { now: () => 10_000 },
      )
      expect(visited).toEqual(['guild-a', 'guild-b', 'guild-c'])
      expect(f.alarms).toEqual([12_000])
      expect(f.data.has('division-alarm:guild-a')).toBe(true)
      expect(f.data.has('division-alarm:guild-b')).toBe(true)
      expect(f.data.has('division-alarm:guild-c')).toBe(false)
      const { lastRun } = await divisionAlarmStatus(f.store, 'guild-a')
      expect(lastRun).toMatchObject({ failedGuilds: 1, processedGuilds: 2, outcome: 'retry' })
      expect(lastRun?.lastError).toHaveLength(512)
    } finally {
      log.mockRestore()
    }
  })

  test('a next-work lookup failure after a successful batch still schedules continuation', async () => {
    const f = fixture()
    const log = spyOn(console, 'error').mockImplementation(() => {})
    f.data.set('division-alarm:guild-a', true)
    let completedBatches = 0
    try {
      await runDivisionAlarm(
        f.store,
        async () => {
          completedBatches++
          throw new Error('Next-work lookup failed')
        },
        { now: () => 10_000 },
      )
      expect(completedBatches).toBe(1)
      expect(f.alarms).toEqual([40_000])
      expect((await divisionAlarmStatus(f.store, 'guild-a')).guildArmed).toBe(true)
    } finally {
      log.mockRestore()
    }
  })

  test('a guild-list failure also rearms and does not erase the guild marker', async () => {
    const f = fixture()
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const list = spyOn(f.store, 'list').mockRejectedValueOnce(new Error('Storage temporarily unavailable'))
    f.data.set('division-alarm:guild-a', true)
    try {
      await runDivisionAlarm(f.store, async () => null, { now: () => 10_000 })
      expect(f.alarms).toEqual([40_000])
      expect((await divisionAlarmStatus(f.store, 'guild-a')).guildArmed).toBe(true)
      expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun?.outcome).toBe('retry')
    } finally {
      list.mockRestore()
      log.mockRestore()
    }
  })

  test('an empty alarm completes without creating another alarm or guild marker', async () => {
    const f = fixture()
    await runDivisionAlarm(
      f.store,
      async () => {
        throw new Error('No guild should be visited')
      },
      { now: () => 10_000 },
    )
    expect(f.alarms).toEqual([])
    expect(f.data.size).toBe(1)
    expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun).toMatchObject({
      outcome: 'completed',
      processedGuilds: 0,
      nextAlarmAt: null,
    })
  })

  test('broken alarm storage is not swallowed; platform retries remain available', async () => {
    const f = fixture()
    f.data.set('division-alarm:guild-a', true)
    const alarm = spyOn(f.store, 'setAlarm').mockRejectedValueOnce(new Error('Alarm storage unavailable'))
    try {
      await expect(runDivisionAlarm(f.store, async () => 11_000, { now: () => 10_000 })).rejects.toThrow(
        'Alarm storage unavailable',
      )
      expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun?.outcome).toBe('running')
      expect(f.data.get('division-alarm:guild-a')).toBe(11_000)
    } finally {
      alarm.mockRestore()
    }
  })

  test('finishing the last hourly drain cancels its leftover alarm', async () => {
    const f = fixture()
    await armDivisionAlarm(f.store, 'guild-a', 11_000, 10_000)
    await armDivisionAlarm(f.store, 'guild-b', 12_000, 10_000)
    await disarmDivisionAlarm(f.store, 'guild-a')
    expect(await f.store.getAlarm()).toBe(11_000)
    expect((await divisionAlarmStatus(f.store, 'guild-a')).guildArmed).toBe(false)
    expect((await divisionAlarmStatus(f.store, 'guild-b')).guildArmed).toBe(true)
    await disarmDivisionAlarm(f.store, 'guild-b')
    expect(await f.store.getAlarm()).toBeNull()
  })

  test('status retains aggregate work counts for the completed continuation', async () => {
    const f = fixture()
    f.data.set('division-alarm:guild-a', true)
    f.data.set('division-alarm:guild-b', true)
    await runDivisionAlarm(
      f.store,
      async () => ({
        calculated: 2,
        attempted: 3,
        applied: 2,
        published: 4,
        scanned: 0,
        queued: 0,
        passes: 1,
        nextAlarmAt: null,
      }),
      { now: () => 10_000 },
    )
    expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun).toMatchObject({
      processedGuilds: 2,
      work: { calculated: 4, attempted: 6, applied: 4, published: 8, scanned: 0, queued: 0, passes: 2 },
    })
  })

  test('one guild continuation does not run another guild before its deadline', async () => {
    const f = fixture()
    await armDivisionAlarm(f.store, 'guild-a', 11_000, 10_000)
    await armDivisionAlarm(f.store, 'guild-b', 70_000, 10_000)
    const at = f.consumeAlarm()!
    const visited: string[] = []
    await runDivisionAlarm(
      f.store,
      async guildId => {
        visited.push(guildId)
        return null
      },
      { now: () => at },
    )
    expect(visited).toEqual(['guild-a'])
    expect(await f.store.getAlarm()).toBe(70_000)
    expect((await divisionAlarmStatus(f.store, 'guild-a')).guildArmed).toBe(false)
    expect((await divisionAlarmStatus(f.store, 'guild-b')).guildArmed).toBe(true)
  })

  test('shares the invocation deadline and rotates past guilds served before the budget ran out', async () => {
    const f = fixture()
    for (const guild of ['guild-a', 'guild-b', 'guild-c']) f.data.set(`division-alarm:${guild}`, true)
    let now = 10_000
    const served: string[] = []
    for (let invocation = 0; invocation < 3; invocation++) {
      const budgets: unknown[] = []
      const shares: number[] = []
      await runDivisionAlarm(
        f.store,
        async (guildId, { budget, maxWork }) => {
          budgets.push(budget)
          shares.push(maxWork)
          const canRun = budget.remainingWork > 0 && budget.now() < budget.deadlineAt
          if (canRun) {
            served.push(guildId)
            budget.remainingWork -= 2
            // This slow bounded pass consumes the invocation's entire elapsed budget.
            now += 20_000
          }
          return {
            calculated: 0,
            attempted: canRun ? 1 : 0,
            applied: canRun ? 1 : 0,
            published: canRun ? 1 : 0,
            scanned: 0,
            queued: 0,
            passes: canRun ? 1 : 0,
            nextAlarmAt: now + 60_000,
          }
        },
        { now: () => now },
      )
      expect(budgets).toHaveLength(3)
      expect(budgets[1]).toBe(budgets[0])
      expect(budgets[2]).toBe(budgets[0])
      expect(shares).toEqual([22, 31, 62])
      expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun?.work?.passes).toBe(1)
      now = f.consumeAlarm()!
    }
    expect(served).toEqual(['guild-a', 'guild-b', 'guild-c'])
  })

  test('a shared exhausted work allowance preserves untouched guild continuations', async () => {
    const f = fixture()
    f.data.set('division-alarm:guild-a', true)
    f.data.set('division-alarm:guild-b', true)
    const shares: number[] = []
    await runDivisionAlarm(
      f.store,
      async (_guildId, { budget, maxWork }) => {
        shares.push(maxWork)
        const passes = budget.remainingWork > 0 ? 1 : 0
        // Account for one bounded pass that consumes the remaining allowance.
        budget.remainingWork = 0
        return {
          calculated: 0,
          attempted: passes,
          applied: passes,
          published: passes,
          scanned: 0,
          queued: 0,
          passes,
          nextAlarmAt: 70_000,
        }
      },
      { now: () => 10_000, maxWork: 2 },
    )
    expect(shares).toEqual([1, 0])
    expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun?.lastServedGuildId).toBe('guild-a')
    expect((await divisionAlarmStatus(f.store, 'guild-b')).guildArmed).toBe(true)
    expect(await f.store.getAlarm()).toBe(70_000)
  })

  test('failed policy lookups and their intervening retries do not move the served-guild cursor', async () => {
    const f = fixture()
    for (const guild of ['guild-a', 'guild-b', 'guild-c']) f.data.set(`division-alarm:${guild}`, true)
    const log = spyOn(console, 'error').mockImplementation(() => {})
    let now = 10_000
    const served: string[] = []
    const maintain = async (guildId: string, { budget }: { budget: { now(): number; deadlineAt: number } }) => {
      if (guildId === 'guild-c') throw new Error('Policy lookup failed')
      const passes = budget.now() < budget.deadlineAt ? 1 : 0
      if (passes) {
        served.push(guildId)
        now += 20_000
      }
      return {
        calculated: 0,
        attempted: passes,
        applied: passes,
        published: passes,
        scanned: 0,
        queued: 0,
        passes,
        nextAlarmAt: now + 60_000,
      }
    }
    try {
      await runDivisionAlarm(f.store, maintain, { now: () => now })
      expect(served).toEqual(['guild-a'])
      expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun?.lastServedGuildId).toBe('guild-a')
      now = f.consumeAlarm()!
      expect(now).toBe(60_000)
      // Only the failed guild is due at this alarm; its retry must preserve the cursor.
      await runDivisionAlarm(f.store, maintain, { now: () => now })
      expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun?.lastServedGuildId).toBe('guild-a')
      now = f.consumeAlarm()!
      expect(now).toBe(90_000)
      await runDivisionAlarm(f.store, maintain, { now: () => now })
      expect(served).toEqual(['guild-a', 'guild-b'])
    } finally {
      log.mockRestore()
    }
  })

  test('repeated failed continuations back off instead of polling every thirty seconds forever', async () => {
    const f = fixture()
    const log = spyOn(console, 'error').mockImplementation(() => {})
    let now = 10_000
    f.data.set('division-alarm:guild-a', true)
    try {
      for (const delay of [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000]) {
        await runDivisionAlarm(
          f.store,
          async () => {
            throw new Error('Unavailable')
          },
          { now: () => now },
        )
        expect(await f.store.getAlarm()).toBe(now + delay)
        now = f.consumeAlarm()!
      }
      await runDivisionAlarm(f.store, async () => null, { now: () => now })
      expect((await divisionAlarmStatus(f.store, 'guild-a')).lastRun?.consecutiveFailures).toBe(0)
      expect((await divisionAlarmStatus(f.store, 'guild-a')).guildArmed).toBe(false)
    } finally {
      log.mockRestore()
    }
  })
})
