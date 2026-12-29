import { describe, expect, test } from 'bun:test'
import { command_history } from '../../src/commands/history.ts'
import { command_leaders } from '../../src/commands/leaders.ts'
import { command_rank } from '../../src/commands/rank.ts'
import { command_stats } from '../../src/commands/stats.ts'
import { command_tiers } from '../../src/commands/tiers.ts'
import { factory } from '../../src/setup.ts'

interface CommandOptionJson {
  name?: string
  autocomplete?: boolean
  choices?: Array<{ name?: string; value?: string }>
  options?: CommandOptionJson[]
}

interface CommandJson {
  name?: string
  options?: CommandOptionJson[]
}

describe('command mode options', () => {
  test('all season selectors expose autocomplete while stats keeps leader suggestions', () => {
    const commands = registeredCommands()
    for (const name of ['stats', 'history', 'leaders', 'rank']) {
      expect(
        commands.find(command => command.name === name)?.options?.find(option => option.name === 'season')
          ?.autocomplete,
      ).toBe(true)
    }
    expect(
      commands.find(command => command.name === 'stats')?.options?.find(option => option.name === 'leader')
        ?.autocomplete,
    ).toBe(true)
  })
  test('stats and history offer opponent filters within the option limit', () => {
    const commands = registeredCommands()
    const stats = commands.find(command => command.name === 'stats')?.options?.map(option => option.name) ?? []
    const history = commands.find(command => command.name === 'history')?.options?.map(option => option.name) ?? []
    expect(stats).toEqual(expect.arrayContaining(['opponent1', 'opponent2', 'opponent3']))
    expect(stats.length).toBeLessThanOrEqual(25)
    expect(history).toEqual(['player', 'mode', 'teammate', 'opponent', 'season'])
  })

  test('omits explicit all choices where omitted mode is the default', () => {
    const commands = registeredCommands()

    expect(choiceValues(commands, 'stats', 'mode')).not.toContain('all')
    expect(choiceValues(commands, 'history', 'mode')).not.toContain('all')
    expect(choiceValues(commands, 'leaders', 'mode')).not.toContain('all')
    expect(choiceValues(commands, 'tiers', 'mode')).not.toContain('all')
  })

  test('rank offers All and supported graph modes', () => {
    const commands = registeredCommands()
    const mode = commands.find(command => command.name === 'rank')?.options?.find(option => option.name === 'mode')
    expect(mode?.choices?.[0]).toEqual({ name: 'All', value: 'all' })
    expect(choiceValues(commands, 'rank', 'mode')).toEqual(['all', 'duel', 'duo', 'squad', 'ffa'])
  })
})

function registeredCommands(): CommandJson[] {
  return JSON.parse(
    JSON.stringify(factory.getCommands([command_stats, command_history, command_leaders, command_tiers, command_rank])),
  ) as CommandJson[]
}

function choiceValues(commands: readonly CommandJson[], commandName: string, optionName: string): string[] {
  const command = commands.find(command => command.name === commandName)
  const option = command?.options?.find(option => option.name === optionName)
  return option?.choices?.flatMap(choice => (typeof choice.value === 'string' ? [choice.value] : [])) ?? []
}
