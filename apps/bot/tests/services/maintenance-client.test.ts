import type { RankedRoleMaintenanceResult } from '../../src/maintenance/ranked-role-maintenance.ts'
import { describe, expect, test } from 'bun:test'
import { cron_leaderboards } from '../../src/cron/cleanup.ts'
import {
  requestCivBlitzModArchive,
  requestLeaderboardMaintenance,
  requestRankedRoleMaintenance,
} from '../../src/maintenance/maintenance-client.ts'

describe('maintenance client', () => {
  test('routes ranked role work through the global maintenance object', async () => {
    let objectName: string | null = null
    let capturedRequest: Request | null = null
    const result: RankedRoleMaintenanceResult = {
      action: 'apply-pending',
      guilds: 1,
      qualifiedPlayers: 0,
      attemptedDiscordChanges: 1,
      appliedDiscordChanges: 1,
      pendingDiscordChanges: 0,
      oldestPendingAt: null,
      pendingDivisionCalculations: 0,
      pendingDivisionProjections: 0,
      blockedGuilds: [],
      elapsedMs: 12,
    }
    const namespace = {
      idFromName(name: string) {
        objectName = name
        return { name }
      },
      get() {
        return {
          async fetch(input: RequestInfo | URL, init?: RequestInit) {
            capturedRequest = input instanceof Request ? input : new Request(input, init)
            return Response.json(result)
          },
        }
      },
    } as unknown as DurableObjectNamespace

    await expect(requestRankedRoleMaintenance(namespace, 'apply-pending')).resolves.toEqual(result)
    expect(objectName).toBe('global')
    expect(capturedRequest?.method).toBe('POST')
    expect(new URL(capturedRequest?.url ?? '').pathname).toBe('/ranked-roles/apply-pending')
  })

  test('requires the maintenance binding', async () => {
    await expect(requestRankedRoleMaintenance(undefined, 'sync')).rejects.toThrow('MaintenanceDO binding is required')
    await expect(requestLeaderboardMaintenance(undefined)).rejects.toThrow('MaintenanceDO binding is required')
  })

  test('routes leaderboard cron work through the global maintenance object', async () => {
    const paths: string[] = []
    // The drain is asked again while it reports more work, and stops once the queue is empty.
    const drains = [
      { processed: 25, more: true },
      { processed: 3, more: false },
    ]
    const namespace = {
      idFromName(name: string) {
        expect(name).toBe('global')
        return { name }
      },
      get() {
        return {
          async fetch(input: RequestInfo | URL) {
            const path = new URL(input instanceof Request ? input.url : input.toString()).pathname
            paths.push(path)
            return Response.json(path === '/player-summaries/drain' ? drains.shift() : { refreshed: true })
          },
        }
      },
    } as unknown as DurableObjectNamespace

    await expect(requestLeaderboardMaintenance(namespace)).resolves.toEqual({ refreshed: true })
    await cron_leaderboards.handler({ env: { MaintenanceDO: namespace } } as any)

    expect(paths).toEqual([
      '/leaderboards/refresh',
      '/leaderboards/refresh',
      '/player-summaries/drain',
      '/player-summaries/drain',
    ])
  })

  test('routes CivBlitz generation through a per-match maintenance object', async () => {
    let objectName = ''
    let capturedRequest: Request | null = null
    const namespace = {
      idFromName(name: string) {
        objectName = name
        return { name }
      },
      get() {
        return {
          async fetch(request: Request) {
            capturedRequest = request
            return new Response(new Uint8Array([0x50, 0x4b]), { headers: { 'Content-Type': 'application/zip' } })
          },
        }
      },
    } as unknown as DurableObjectNamespace
    const input = {
      matchId: 'match-1',
      leaderDataVersion: 'live' as const,
      excludeBbgExpanded: true,
      seats: [],
    }

    const response = await requestCivBlitzModArchive(namespace, input)

    expect(objectName).toBe('civblitz:match-1')
    expect(new URL(capturedRequest?.url ?? '').pathname).toBe('/civblitz/generate')
    expect(await capturedRequest?.json()).toEqual(input)
    expect(response.headers.get('Content-Type')).toBe('application/zip')
  })

  test('routes hourly work and keeps the manual maintenance actions', async () => {
    const actions: string[] = []
    const namespace = {
      idFromName() {
        return {}
      },
      get() {
        return {
          async fetch(input: RequestInfo | URL) {
            const action =
              new URL(input instanceof Request ? input.url : input.toString()).pathname.split('/').at(-1) ?? ''
            actions.push(action)
            return Response.json({
              action,
              guilds: 0,
              qualifiedPlayers: 0,
              attemptedDiscordChanges: 0,
              appliedDiscordChanges: 0,
              pendingDiscordChanges: 0,
              oldestPendingAt: null,
              pendingDivisionCalculations: 0,
              pendingDivisionProjections: 0,
              blockedGuilds: [],
              elapsedMs: 0,
            })
          },
        }
      },
    } as unknown as DurableObjectNamespace

    await requestRankedRoleMaintenance(namespace, 'hourly')
    await requestRankedRoleMaintenance(namespace, 'sync')
    await requestRankedRoleMaintenance(namespace, 'apply-pending')

    expect(actions).toEqual(['hourly', 'sync', 'apply-pending'])
  })
})
