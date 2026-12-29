import type { PublicMatch } from '../src/client/client/public-data'
import type { RankBefore, ResultsTrigger } from '../src/client/client/results'
import type { ProfileRanks } from '../src/client/client/ResultsPage'
import type { SessionStateSnapshot } from '@civup/session'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { chooseLanguage, chooseMotion } from '../src/client/client/preferences'
import { isRankUp, markShown, resultsToOpen, shownList } from '../src/client/client/results'
import { RankUpCelebration, ResultsView } from '../src/client/client/ResultsPage'

const NOW = 1_800_000_000_000

function snapshot(phase: SessionStateSnapshot['session']['phase'], version = 7): SessionStateSnapshot {
  return {
    session: {
      sessionId: 'session-1',
      matchId: 'match-1',
      phase,
      mode: '1v1',
      hostId: 'player-a',
      version,
      participantCount: 2,
      targetSize: 2,
      closed: true,
      createdAt: NOW - 3_600_000,
      updatedAt: NOW - 1_000,
    },
    roster: ['player-a', 'player-b'].map((playerId, slotIndex) => ({
      playerId,
      displayName: playerId,
      avatarUrl: null,
      slotIndex,
    })),
  }
}

function trigger(input: Partial<ResultsTrigger> = {}): ResultsTrigger {
  return {
    selected: snapshot('reported'),
    playerId: 'player-a',
    previousPhase: 'active',
    pathname: '/',
    now: NOW,
    shown: [],
    ...input,
  }
}

function match(after: number): PublicMatch {
  return {
    id: 'match-1',
    gameMode: '1v1',
    modeLabel: '1v1',
    seasonId: null,
    createdAt: NOW - 3_600_000,
    completedAt: NOW,
    legacy: false,
    tournament: false,
    playType: 'ranked',
    ruleset: 'standard',
    gameSettings: null,
    resolvedMap: null,
    draft: null,
    leaderDataVersion: 'live',
    participants: ['player-a', 'player-b'].map((playerId, team) => ({
      playerId,
      displayName: playerId === 'player-a' ? 'Ada' : 'Ben',
      avatarUrl: null,
      leaderId: null,
      team,
      placement: team + 1,
      rating: { system: 'rp', before: 1188, after: team ? 1160 : after, delta: team ? -28 : after - 1188, ready: true },
      build: null,
    })),
    analysis: { status: 'unavailable' },
  } as PublicMatch
}

function profile(rating: number, tier: string, label: string): ProfileRanks {
  return {
    ratingsReady: true,
    ratings: [
      {
        mode: 'duel',
        system: 'rp',
        rating,
        tier,
        label,
        divisionMinimum: Math.floor(rating / 100) * 100,
        rank: 20,
        champion: false,
        games: 30,
        wins: 17,
        peak: null,
        averageEnemy: null,
      },
    ],
  }
}

function renderResults(after: number, rank: ProfileRanks, before: RankBefore | null, seen = false) {
  window.history.replaceState(null, '', '/results/match-1')
  const onSeen = vi.fn()
  const Router = createRouter({
    routes: [
      {
        path: '/results/:matchId',
        component: () => (
          <ResultsView
            state={{ status: 'ready', data: match(after) }}
            viewerId="player-a"
            profile={{ status: 'ready', data: rank }}
            before={before}
            report={null}
            seen={() => seen}
            onSeen={onSeen}
            playAgain={null}
          />
        ),
      },
    ],
  })
  render(() => <Router />)
  return onSeen
}

beforeEach(() => {
  chooseLanguage('en')
  localStorage.clear()
  flush()
})
afterEach(() => {
  chooseMotion('system')
})

test('the results open when the viewer watches their match get reported, once per result revision', () => {
  const first = resultsToOpen(trigger())
  expect(first).toEqual({ matchId: 'match-1', key: 'match-1:7', open: true })
  markShown('account-1', first!.key)
  // A reconnect sees the same revision again.
  expect(resultsToOpen(trigger({ shown: shownList('account-1') }))).toBeNull()
  // A corrected result is a new revision.
  expect(resultsToOpen(trigger({ selected: snapshot('reported', 9), shown: shownList('account-1') }))?.key).toBe(
    'match-1:9',
  )
})

test('a restart opens a fresh result once, and never an old one or one already shown', () => {
  expect(resultsToOpen(trigger({ previousPhase: null }))?.open).toBe(true)
  expect(resultsToOpen(trigger({ previousPhase: null, now: NOW + 60 * 60_000 }))).toBeNull()
  expect(resultsToOpen(trigger({ previousPhase: 'reported', now: NOW + 60 * 60_000 }))).toBeNull()
  expect(
    resultsToOpen(trigger({ previousPhase: null, selected: snapshot('reported', 9), shown: ['match-1:7'] })),
  ).toBeNull()
})

test('the results wait while a result is still being saved, and never open for other players or scrapped matches', () => {
  expect(resultsToOpen(trigger({ selected: { ...snapshot('reported'), terminalPending: true } }))).toBeNull()
  expect(resultsToOpen(trigger({ previousPhase: 'saving' }))?.open).toBe(true)
  expect(resultsToOpen(trigger({ selected: snapshot('cancelled') }))).toBeNull()
  expect(resultsToOpen(trigger({ playerId: 'player-c' }))).toBeNull()
})

test('the results never pull the viewer out of another lobby, draft or game', () => {
  for (const pathname of [
    '/match/session-2',
    '/match/session-2/draft',
    '/web/session/session-2',
    '/practice',
    '/lobby/x',
  ])
    expect(resultsToOpen(trigger({ pathname }))?.open, pathname).toBe(false)
  for (const pathname of ['/', '/p/player-a', '/match/session-1/game', '/match/match-1', '/web/session/session-1'])
    expect(resultsToOpen(trigger({ pathname }))?.open, pathname).toBe(true)
})

test('only a higher rank on the same ladder is a rank-up', () => {
  const before: RankBefore = { ladder: 'duel', tier: 'tier3', label: 'Gladiator I' }
  expect(isRankUp(before, { mode: 'duel', tier: 'tier2' })).toBe(true)
  expect(isRankUp({ ...before, tier: null }, { mode: 'duel', tier: 'tier5' })).toBe(true)
  expect(isRankUp(before, { mode: 'duel', tier: 'tier3' })).toBe(false)
  expect(isRankUp(before, { mode: 'duel', tier: 'tier4' })).toBe(false)
  expect(isRankUp(before, { mode: 'duo', tier: 'tier2' })).toBe(false)
  expect(isRankUp(null, { mode: 'duel', tier: 'tier2' })).toBe(false)
})

test('the celebration shows for a new rank, not for a new division, and closes with Escape', () => {
  renderResults(1213, profile(1213, 'tier2', 'Legion III'), { ladder: 'duel', tier: 'tier3', label: 'Gladiator I' })
  expect(screen.getByRole('dialog', { name: 'Legion III' })).toBeTruthy()
  fireEvent.keyDown(window, { key: 'Escape' })
  flush()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('heading', { name: 'Victory' })).toBeTruthy()
})

test('no celebration for a division change, a stale profile or a rank-up already shown', () => {
  renderResults(1213, profile(1213, 'tier2', 'Legion III'), { ladder: 'duel', tier: 'tier2', label: 'Legion III' })
  expect(screen.queryByRole('dialog')).toBeNull()
  document.body.innerHTML = ''
  // The profile doesn't include this result yet.
  renderResults(1213, profile(1188, 'tier3', 'Gladiator I'), { ladder: 'duel', tier: 'tier3', label: 'Gladiator I' })
  expect(screen.queryByRole('dialog')).toBeNull()
  document.body.innerHTML = ''
  renderResults(
    1213,
    profile(1213, 'tier2', 'Legion III'),
    { ladder: 'duel', tier: 'tier3', label: 'Gladiator I' },
    true,
  )
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('the rank-up follows the Motion setting: a drop and sweep, or only a short fade', () => {
  const animate = vi.fn(
    (_frames: Keyframe[] | PropertyIndexedKeyframes | null, _options?: number | KeyframeAnimationOptions) =>
      ({}) as Animation,
  )
  vi.spyOn(Element.prototype, 'animate').mockImplementation(animate)
  chooseMotion('full')
  const full = render(() => <RankUpCelebration tier="tier2" label="Legion III" onClose={() => {}} />)
  const fullTargets = animate.mock.contexts.map(target => (target as Element).getAttribute('class'))
  expect(fullTargets).toEqual(['cu-rankup-emblem', 'cu-rankup-band'])
  full.unmount()

  animate.mockClear()
  chooseMotion('reduced')
  render(() => <RankUpCelebration tier="tier2" label="Legion III" onClose={() => {}} />)
  expect(animate).toHaveBeenCalledTimes(1)
  expect(animate.mock.contexts[0]).toBe(document.querySelector('.cu-rankup-emblem'))
  expect(animate.mock.calls[0]![0]).toEqual([{ opacity: 0 }, { opacity: 1 }])
})
