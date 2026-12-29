import { describe, expect, test } from 'bun:test'
import { betaLeaderDataVersionLabel, hasBetaLeaderData, liveLeaderDataVersionLabel } from '@civup/game'
import {
  lobbyCancelledEmbed,
  lobbyDraftCompleteEmbed,
  lobbyDraftingEmbed,
  lobbyOpenEmbed,
  lobbyResultEmbed,
} from '../../src/embeds/match.ts'

describe('match result embed', () => {
  test('shows Live and Beta in lobby, draft and result footers', () => {
    const live = hasBetaLeaderData ? `BBG ${liveLeaderDataVersionLabel} Live` : undefined
    const beta = betaLeaderDataVersionLabel ? `BBG ${betaLeaderDataVersionLabel} Beta` : 'BBG Beta'
    for (const version of ['live', 'beta'] as const) {
      const embeds = [
        lobbyOpenEmbed('ffa', [], 8, null, null, version),
        lobbyDraftingEmbed('ffa', [], version),
        lobbyDraftCompleteEmbed('ffa', [], null, version),
        lobbyCancelledEmbed('ffa', [], 'cancel', undefined, version),
        lobbyCancelledEmbed('ffa', [], 'scrub', undefined, version),
        lobbyResultEmbed('ffa', [], undefined, { leaderDataVersion: version }),
      ]
      for (const embed of embeds) expect(embed.toJSON().footer?.text).toBe(version === 'beta' ? beta : live)
    }
    expect(lobbyDraftingEmbed('ffa', [], 'beta', true).toJSON().footer).toBeUndefined()
    expect(lobbyDraftingEmbed('ffa', [], 'live', false, true).toJSON().footer).toBeUndefined()
    const result = lobbyResultEmbed('ffa', [], undefined, {
      leaderDataVersion: 'beta',
      bbgBetaVersion: '7.6.0',
      reporter: { userId: 'player', displayName: 'Player', avatarUrl: 'https://example.com/avatar.png' },
    }).toJSON()
    expect(result.footer).toEqual({ text: 'Player, BBG 7.6.0 Beta', icon_url: 'https://example.com/avatar.png' })
  })

  test('resolves leaders in historical beta results', () => {
    const embed = lobbyResultEmbed(
      'ffa',
      [
        {
          playerId: '100010000000000001',
          team: null,
          civId: 'taino-anacaona',
          placement: 1,
        },
      ],
      undefined,
      { leaderDataVersion: 'beta', bbgBetaVersion: null },
    ).toJSON()

    expect(embed.footer?.text).toBe('BBG Beta')
    const cancelled = lobbyCancelledEmbed('ffa', [], 'cancel', undefined, 'beta', false, undefined, false, null)
    expect(cancelled.toJSON().footer?.text).toBe('BBG Beta')
    expect(embed.description).toContain('Anacaona')
    expect(embed.description).not.toContain('taino-anacaona')
  })

  test('shows the reporter in the reported-result footer only when provided', () => {
    const embed = lobbyResultEmbed('ffa', [], undefined, {
      reporter: {
        userId: '100010000000000001',
        displayName: 'Test Reporter',
        avatarUrl: 'https://cdn.discordapp.com/avatars/1/test.png',
      },
    }).toJSON()

    expect(embed.footer).toEqual({
      text: 'Test Reporter',
      icon_url: 'https://cdn.discordapp.com/avatars/1/test.png',
    })
  })

  test('pads four-team open lobbies into a 2x2 inline field layout', () => {
    const embed = lobbyOpenEmbed(
      '2v2',
      Array.from({ length: 8 }, () => null),
      8,
    ).toJSON()

    expect(embed.title).toContain('2v2v2v2')
    expect(embed.fields?.map(field => field.name)).toEqual(['Team A', 'Team B', '\u200B', 'Team C', 'Team D', '\u200B'])
  })

  test('marks closed open lobbies with a closed title and purple highlight', () => {
    const embed = lobbyOpenEmbed(
      'ffa',
      Array.from({ length: 6 }, () => null),
      6,
      null,
      null,
      'live',
      false,
      { closed: true },
    ).toJSON()

    expect(embed.title).toBe('PRIVATE LOBBY  -  FFA')
    expect(embed.color).toBe(0x8b5cf6)
  })

  test('labels CivBlitz embeds before the game mode', () => {
    const openEmbed = lobbyOpenEmbed(
      '2v2',
      Array.from({ length: 4 }, () => null),
      4,
      null,
      null,
      'live',
      false,
      { civBlitz: true },
    ).toJSON()
    const resultEmbed = lobbyResultEmbed('2v2', [], undefined, { civBlitz: true }).toJSON()

    expect(openEmbed.title).toBe('PUBLIC LOBBY  -  CivBlitz 2v2')
    expect(resultEmbed.title).toBe('RESULT REPORTED  -  CivBlitz 2v2')
  })

  test('shows unranked result markers without rating fallbacks', () => {
    const embed = lobbyResultEmbed(
      '2v2',
      [
        { playerId: '100010000000000001', team: 0, civId: 'america-abraham-lincoln', placement: 1 },
        { playerId: '100010000000000002', team: 1, civId: 'arabia-saladin-vizier', placement: 2 },
        { playerId: '100010000000000003', team: 0, civId: 'australia-john-curtin', placement: 1 },
        { playerId: '100010000000000004', team: 1, civId: 'aztec-montezuma', placement: 2 },
      ],
      undefined,
      { civBlitz: true, unranked: true },
    ).toJSON()

    expect(embed.description).toContain('`  +` 📈 <@100010000000000001>')
    expect(embed.description).toContain('`  -` 📉 <@100010000000000002>')
    expect(embed.description).not.toContain('❔')
    expect(embed.description).not.toContain('(   ?)')
  })

  test('names Unranked games after the mode in every stage title, and leaves Ranked titles alone', () => {
    const seats = [
      { playerId: '100010000000000001', displayName: 'One', avatarUrl: null, team: 0 },
      { playerId: '100010000000000002', displayName: 'Two', avatarUrl: null, team: 1 },
    ]
    const participants = [
      { playerId: '100010000000000001', team: 0, civId: 'america-abraham-lincoln', placement: 1 },
      { playerId: '100010000000000002', team: 1, civId: 'arabia-saladin-vizier', placement: 2 },
    ]
    const titles = (unranked: boolean) => [
      lobbyOpenEmbed(
        '3v3',
        Array.from({ length: 6 }, () => null),
        6,
        null,
        null,
        'live',
        false,
        { unranked },
      ).toJSON().title,
      lobbyDraftingEmbed('1v1', seats, 'live', false, false, unranked).toJSON().title,
      lobbyDraftCompleteEmbed('1v1', participants, null, 'live', false, false, unranked).toJSON().title,
      lobbyResultEmbed('1v1', participants, undefined, { unranked }).toJSON().title,
    ]

    expect(titles(true)).toEqual([
      'PUBLIC LOBBY  -  3v3 UNRANKED',
      'DRAFTING  -  1v1 UNRANKED',
      'DRAFT COMPLETE  -  1v1 UNRANKED',
      'RESULT REPORTED  -  1v1 UNRANKED',
    ])
    expect(titles(false)).toEqual([
      'PUBLIC LOBBY  -  3v3',
      'DRAFTING  -  1v1',
      'DRAFT COMPLETE  -  1v1',
      'RESULT REPORTED  -  1v1',
    ])
    const unrankedResult = lobbyResultEmbed('1v1', participants, undefined, { unranked: true }).toJSON()
    expect(unrankedResult.description).toContain('`  +` 📈 <@100010000000000001>')
    expect(unrankedResult.description).toContain('`  -` 📉 <@100010000000000002>')
    expect(unrankedResult.description).not.toContain('RP')
    expect(lobbyResultEmbed('2v2', [], undefined, { civBlitz: true, unranked: true }).toJSON().title).toBe(
      'RESULT REPORTED  -  CivBlitz 2v2',
    )
  })

  test('does not show pick and ban visibility in open lobby embeds', () => {
    const options = {
      closed: false,
      draftConfig: { blindBans: false, blindPicks: true },
    }
    const embed = lobbyOpenEmbed(
      '2v2',
      Array.from({ length: 4 }, () => null),
      4,
      null,
      null,
      'live',
      false,
      options,
    ).toJSON()
    const fields = JSON.stringify(embed.fields ?? [])

    expect(embed.fields?.map(field => field.name)).not.toContain('Draft Settings')
    expect(fields).not.toContain('Pick:')
    expect(fields).not.toContain('Ban:')
  })

  test('pads four-team cancelled lobbies into a 2x2 inline field layout', () => {
    const participants = Array.from({ length: 8 }, (_, index) => ({
      playerId: `1000100000000000${String(index + 1).padStart(2, '0')}`,
      team: Math.floor(index / 2),
      civId: null,
    }))
    const embed = lobbyCancelledEmbed('2v2', participants, 'cancel').toJSON()

    expect(embed.fields?.map(field => field.name)).toEqual(['Team A', 'Team B', '\u200B', 'Team C', 'Team D', '\u200B'])
  })

  test('shows the chosen map above draft-complete roster fields', () => {
    const embed = lobbyDraftCompleteEmbed(
      '2v2',
      [
        { playerId: '1', team: 0, civId: null },
        { playerId: '2', team: 1, civId: null },
        { playerId: '3', team: 0, civId: null },
        { playerId: '4', team: 1, civId: null },
      ],
      {
        mapType: 'east-vs-west',
        mapScript: 'seven-seas',
        winningSeatCount: 3,
      },
    ).toJSON()

    expect(embed.fields?.[0]).toEqual({ name: 'Map', value: 'Seven Seas EvW', inline: false })
    expect(embed.fields?.[1]?.name).toBe('Team A')
  })
})
