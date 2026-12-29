import type { LobbyState } from '../../src/services/lobby/types.ts'
import { describe, expect, test } from 'bun:test'
import { getMinimumLeaderPoolSize } from '@civup/game'
import {
  DEFAULT_DRAFT_CONFIG,
  normalizeDraftConfigForMode,
  normalizeLobby,
} from '../../src/services/lobby/normalize.ts'
import { parseSessionLobbyProjection } from '../../src/services/session/lobby-projection.ts'
import {
  buildLobbyDraftConfigFromSessionConfig,
  buildSessionRecordFromLobby,
} from '../../src/session-runtime/session-record.ts'

const FFA_SLOTS = ['host', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']
const PRIOR_FFA_MINIMUM_POOL = FFA_SLOTS.length * 3

function legacyFfaLobby(): LobbyState {
  const { banCount: _banCount, ...draftConfig } = DEFAULT_DRAFT_CONFIG
  return {
    id: 'legacy-ffa',
    mode: 'ffa',
    status: 'open',
    guildId: null,
    hostId: 'host',
    channelId: null,
    messageId: null,
    matchId: null,
    steamLobbyLink: null,
    minRole: null,
    maxRole: null,
    lastActivityAt: 1,
    memberPlayerIds: [...FFA_SLOTS],
    slots: [...FFA_SLOTS],
    draftConfig: { ...draftConfig, leaderPoolSize: PRIOR_FFA_MINIMUM_POOL },
    createdAt: 1,
    updatedAt: 1,
    revision: 4,
  }
}

describe('lobby ban counts', () => {
  test('new lobbies default to two bans in FFA and three in 1v1 and team modes', () => {
    expect(DEFAULT_DRAFT_CONFIG.banCount).toBeUndefined()
    expect(normalizeDraftConfigForMode('ffa', DEFAULT_DRAFT_CONFIG).banCount).toBe(2)
    expect(normalizeDraftConfigForMode('ffa', { ...DEFAULT_DRAFT_CONFIG, blindBans: false }).banCount).toBe(2)
    expect(normalizeDraftConfigForMode('ffa', { ...DEFAULT_DRAFT_CONFIG, simultaneousPick: true }).banCount).toBe(2)
    expect(normalizeDraftConfigForMode('ffa', { ...DEFAULT_DRAFT_CONFIG, blindPicks: true }).banCount).toBe(2)
    expect(normalizeDraftConfigForMode('1v1', DEFAULT_DRAFT_CONFIG).banCount).toBe(3)
    expect(normalizeDraftConfigForMode('3v3', DEFAULT_DRAFT_CONFIG, 6).banCount).toBe(3)
  })

  test('keeps explicit counts from 0 to 6 and replaces invalid counts with the mode default', () => {
    for (const mode of ['ffa', '1v1', '2v2'] as const) {
      for (const banCount of [0, 1, 2, 3, 4, 5, 6]) {
        expect(normalizeDraftConfigForMode(mode, { ...DEFAULT_DRAFT_CONFIG, banCount }).banCount).toBe(banCount)
      }
    }
    expect(normalizeDraftConfigForMode('ffa', { ...DEFAULT_DRAFT_CONFIG, banCount: 7 }).banCount).toBe(2)
    expect(normalizeDraftConfigForMode('1v1', { ...DEFAULT_DRAFT_CONFIG, banCount: 1.5 }).banCount).toBe(3)
  })

  test('an open FFA lobby saved without a ban count gets two bans and keeps its leader pool', () => {
    const lobby = normalizeLobby(legacyFfaLobby())
    expect(lobby.draftConfig.banCount).toBe(2)
    expect(lobby.draftConfig.leaderPoolSize).toBe(PRIOR_FFA_MINIMUM_POOL)
    expect(getMinimumLeaderPoolSize('ffa', FFA_SLOTS.length, lobby.draftConfig.banCount)).toBe(PRIOR_FFA_MINIMUM_POOL)

    const record = buildSessionRecordFromLobby(lobby)
    expect(record.config.banCount).toBe(2)
    expect(record.config.leaderPoolSize).toBe(PRIOR_FFA_MINIMUM_POOL)
  })

  test('session records saved without a ban count read as the mode default', () => {
    const lobby = legacyFfaLobby()
    const config = { ...lobby.draftConfig, minRole: null, maxRole: null }
    expect(buildLobbyDraftConfigFromSessionConfig(config, 'ffa').banCount).toBe(2)
    expect(buildLobbyDraftConfigFromSessionConfig(config, '1v1').banCount).toBe(3)
    expect(buildLobbyDraftConfigFromSessionConfig({ ...config, banCount: 0 }, 'ffa').banCount).toBe(0)

    const row = {
      sessionId: lobby.id,
      phase: 'open',
      mode: 'ffa',
      guildId: null,
      hostId: 'host',
      channelId: null,
      messageId: null,
      matchId: null,
      steamLobbyLink: null,
      rosterJson: JSON.stringify({ participants: [], slots: FFA_SLOTS }),
      configJson: JSON.stringify(config),
      lastActivityAt: 1,
      createdAt: 1,
      updatedAt: 1,
      version: 4,
      closedAt: null,
    }
    const projected = parseSessionLobbyProjection(row)
    expect(projected?.draftConfig.banCount).toBe(2)
    expect(projected?.draftConfig.leaderPoolSize).toBe(PRIOR_FFA_MINIMUM_POOL)
    expect(
      parseSessionLobbyProjection({ ...row, configJson: JSON.stringify({ ...config, banCount: 5 }) })?.draftConfig
        .banCount,
    ).toBe(5)
  })
})
