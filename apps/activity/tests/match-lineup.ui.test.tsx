import type { PlayerIdentity, PublicMatch } from '../src/client/client/public-data'
import type { SearchServices } from '../src/client/client/title-search'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { describe, expect, test } from 'vite-plus/test'
import { chooseLanguage } from '../src/client/client/preferences'
import {
  addLineupPlayer,
  hasMatchFilters,
  lineupIds,
  matchFilters,
  matchSummaryFilters,
  removeLineupPlayer,
  statisticsQuery,
} from '../src/client/client/public-data'
import { SearchServicesContext } from '../src/client/client/title-search'
import { FilterBar } from '../src/client/components/stats/FilterBar'
import { lineupHref, lineupRelation } from '../src/client/components/stats/lineup'
import { MatchRow } from '../src/client/components/stats/MatchRow'

const identity = (playerId: string, displayName: string): PlayerIdentity => ({ playerId, displayName, avatarUrl: null })

function match(mode: string, players: [string, number | null, number | null][]): PublicMatch {
  return {
    id: 'sample-match',
    gameMode: mode,
    modeLabel: mode,
    seasonId: 'sample-season',
    createdAt: 1000,
    completedAt: 2000,
    legacy: false,
    tournament: false,
    playType: null,
    ruleset: 'standard',
    gameSettings: null,
    resolvedMap: null,
    draft: null,
    leaderDataVersion: 'live',
    participants: players.map(([playerId, team, placement]) => ({
      playerId,
      displayName: `Player ${playerId}`,
      avatarUrl: null,
      leaderId: null,
      team,
      placement,
      rating: { system: null, before: null, after: null, delta: null, ready: false },
      build: null,
    })),
    analysis: { status: 'unavailable' },
  }
}

describe('teammate and opponent filters in the address', () => {
  test('read valid players once each, never the profile player, at most five, teammates first', () => {
    const search = { with: 'p-2,p-2,p-1,bad id,p-3', against: 'p-3,p-4,p-5,p-6,p-7,p-8,p-9' }
    expect(lineupIds(search, 'with', 'p-1')).toEqual(['p-2', 'p-3'])
    expect(lineupIds(search, 'against', 'p-1')).toEqual(['p-4', 'p-5', 'p-6', 'p-7', 'p-8'])
  })

  test('reach the match read only on the Matches tab, which turns them on with a player', () => {
    const search = { with: 'p-2', against: 'p-3', cursor: 'next-page' }
    expect(matchFilters(search, { playerId: 'p-1' })).toMatchObject({ with: undefined, against: undefined })
    expect(matchFilters(search, { lineup: true })).toMatchObject({ with: undefined, against: undefined })
    const query = new URLSearchParams(statisticsQuery(matchFilters(search, { playerId: 'p-1', lineup: true })))
    expect(Object.fromEntries(query)).toMatchObject({
      playerId: 'p-1',
      with: 'p-2',
      against: 'p-3',
      cursor: 'next-page',
    })
    const summary = new URLSearchParams(statisticsQuery(matchSummaryFilters(search, 'p-1')))
    expect(summary.has('cursor')).toBe(false)
    expect(summary.has('limit')).toBe(false)
    expect(summary.get('against')).toBe('p-3')
  })

  test('adding moves a player between lists and removing clears it from both', () => {
    const search = { with: 'p-2', against: 'p-3' }
    expect(addLineupPlayer(search, 'against', 'p-2', 'p-1')).toEqual({ with: undefined, against: 'p-3,p-2' })
    expect(addLineupPlayer(search, 'with', 'p-1', 'p-1')).toEqual({ with: 'p-2', against: 'p-3' })
    expect(addLineupPlayer({ with: 'p-2,p-3,p-4,p-5,p-6' }, 'with', 'p-7')).toEqual({
      with: 'p-3,p-4,p-5,p-6,p-7',
      against: undefined,
    })
    expect(removeLineupPlayer(search, 'p-3', 'p-1')).toEqual({ with: 'p-2', against: undefined })
  })

  test('count anything beyond the default filters as filtered', () => {
    expect(hasMatchFilters({}, 'p-1')).toBe(false)
    expect(hasMatchFilters({ mode: 'all', season: 'current', cursor: 'next-page' }, 'p-1')).toBe(false)
    expect(hasMatchFilters({ against: 'p-2' }, 'p-1')).toBe(true)
    expect(hasMatchFilters({ against: 'p-1' }, 'p-1')).toBe(false)
    expect(hasMatchFilters({ season: 'all' }, 'p-1')).toBe(true)
  })

  test('the row link keeps match filters, drops the page and other pages’ settings', () => {
    const href = lineupHref(
      'p-1',
      { mode: '2v2', season: '4', cursor: 'next-page', sort: 'bans', with: 'p-2' },
      'against',
      'p-3',
    )
    const url = new URL(href, 'http://localhost')
    expect(url.pathname).toBe('/p/p-1/matches')
    expect(url.search).toBe('?mode=2v2&season=4&with=p-2&against=p-3')
  })
})

describe('who counts as a teammate', () => {
  test('the same team is With, another team is Against, and the profile player has no action', () => {
    const duo = match('2v2', [
      ['p-1', 0, 1],
      ['p-2', 0, 1],
      ['p-3', 1, 2],
      ['p-4', 1, 2],
    ])
    expect(lineupRelation(duo, 'p-1', 'p-2')).toBe('with')
    expect(lineupRelation(duo, 'p-1', 'p-3')).toBe('against')
    expect(lineupRelation(duo, 'p-1', 'p-1')).toBeNull()
    expect(lineupRelation(duo, 'p-1', 'p-9')).toBeNull()
    expect(lineupRelation(duo, null, 'p-2')).toBeNull()
    expect(lineupRelation(duo, 'p-9', 'p-2')).toBeNull()
  })

  test('everyone else in an FFA, or without a team, is an opponent', () => {
    const ffa = match('ffa', [
      ['p-1', null, 2],
      ['p-2', null, 1],
      ['p-3', 0, 3],
    ])
    expect(lineupRelation(ffa, 'p-1', 'p-2')).toBe('against')
    expect(lineupRelation(ffa, 'p-1', 'p-3')).toBe('against')
    const untagged = match('2v2', [
      ['p-1', null, 1],
      ['p-2', null, 2],
    ])
    expect(lineupRelation(untagged, 'p-1', 'p-2')).toBe('against')
  })
})

function services(found: PlayerIdentity[], known: PlayerIdentity[] = found): SearchServices {
  return {
    players: async query => found.filter(player => player.displayName.toLowerCase().startsWith(query.toLowerCase())),
    socialPlayers: async () => [],
    match: async () => ({ status: 'missing' }),
    identities: async ids => known.filter(player => ids.includes(player.playerId)),
  }
}

function renderBar(path: string, search: SearchServices) {
  chooseLanguage('en')
  flush()
  window.history.replaceState(null, '', path)
  const Router = createRouter({
    routes: [
      {
        path: '/p/:playerId/matches',
        component: () => (
          <SearchServicesContext value={search}>
            <FilterBar leader more lineup="p-1" />
          </SearchServicesContext>
        ),
      },
    ],
  })
  return render(() => <Router />)
}

const query = () => new URLSearchParams(window.location.search)

describe('With and Against pickers', () => {
  test('chips name players from the address alone and removing one resets the page', async () => {
    renderBar(
      '/p/p-1/matches?with=p-2&against=p-3,p-4&cursor=next-page',
      services([], [identity('p-2', 'Sela'), identity('p-3', 'Ivo')]),
    )
    const against = screen.getByRole('group', { name: 'Against' })
    expect(await within(screen.getByRole('group', { name: 'With' })).findByText('Sela')).toBeTruthy()
    expect(await within(against).findByText('Ivo')).toBeTruthy()
    expect(await within(against).findByText('Unknown player')).toBeTruthy()
    fireEvent.click(within(against).getByRole('button', { name: 'Remove Ivo' }))
    flush()
    expect(query().get('against')).toBe('p-4')
    expect(query().get('with')).toBe('p-2')
    expect(query().has('cursor')).toBe(false)
  })

  test('search leaves out chosen players and picks with the keyboard', async () => {
    renderBar(
      '/p/p-1/matches?with=p-2&cursor=next-page',
      services([identity('p-1', 'Self'), identity('p-2', 'Sela'), identity('p-3', 'Selma'), identity('p-4', 'Sepp')]),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add an opponent' }))
    flush()
    const field = await screen.findByRole('combobox', { name: 'Add an opponent' })
    fireEvent.input(field, { target: { value: 'se' } })
    flush()
    await waitFor(() =>
      expect(
        screen.getAllByRole('option').map(option => option.querySelector('.cu-lineup-option-name')?.textContent),
      ).toEqual(['Selma', 'Sepp']),
    )
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    flush()
    expect(field.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: 'Sepp' }).id)
    fireEvent.keyDown(field, { key: 'Enter' })
    flush()
    expect(query().get('against')).toBe('p-4')
    expect(query().get('with')).toBe('p-2')
    expect(query().has('cursor')).toBe(false)
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Add an opponent' })).toBeNull())
    expect(within(screen.getByRole('group', { name: 'Against' })).getByText('Sepp')).toBeTruthy()
  })

  test('Escape closes the search', async () => {
    renderBar('/p/p-1/matches', services([]))
    fireEvent.click(screen.getByRole('button', { name: 'Add a teammate' }))
    flush()
    const field = await screen.findByRole('combobox', { name: 'Add a teammate' })
    fireEvent.keyDown(field, { key: 'Escape' })
    flush()
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Add a teammate' })).toBeNull())
  })
})

test('an expanded match row links to matches with teammates and against opponents', async () => {
  chooseLanguage('en')
  flush()
  window.history.replaceState(null, '', '/p/p-1/matches?mode=2v2')
  const duo = match('2v2', [
    ['p-1', 0, 1],
    ['p-2', 0, 1],
    ['p-3', 1, 2],
    ['p-4', 1, 2],
  ])
  const Router = createRouter({
    routes: [{ path: '/p/:playerId/matches', component: () => <MatchRow match={duo} ownerId="p-1" /> }],
  })
  render(() => <Router />)
  fireEvent.click(screen.getByRole('button', { name: 'Show scoreboard' }))
  flush()
  const teammate = await screen.findByRole('link', { name: 'Matches with Player p-2' })
  expect(teammate.getAttribute('href')).toBe('/p/p-1/matches?mode=2v2&with=p-2')
  expect(screen.getByRole('link', { name: 'Matches against Player p-3' }).getAttribute('href')).toBe(
    '/p/p-1/matches?mode=2v2&against=p-3',
  )
  expect(screen.queryByRole('link', { name: /^Matches (with|against) Player p-1$/ })).toBeNull()
})
