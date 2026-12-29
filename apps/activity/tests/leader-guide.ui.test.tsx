import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { describe, expect, test } from 'vite-plus/test'
import { LeaderGuidePanel } from '../src/client/components/leader-guide'
import {
  LEADER_GUIDE_FIXTURE,
  leaderGuideBenchmarks,
  leaderGuideFigures,
} from '../src/client/gallery/fixtures-leader-guide'

const LEADERS = [
  { leaderId: 'indonesia-gitarja', relation: 'you', rankBand: 'gladiator' },
  { leaderId: 'greece-pericles', relation: 'teammate' },
  { leaderId: 'aztec-montezuma', relation: 'opponent' },
] as const

function renderGuide() {
  render(() => (
    <LeaderGuidePanel
      leaders={[...LEADERS]}
      mode="squad"
      guide={LEADER_GUIDE_FIXTURE}
      figures={leaderGuideFigures}
      benchmarks={leaderGuideBenchmarks}
    />
  ))
}

describe('leader guide panel', () => {
  test('opens on your leader with openers, strength, targets for your rank and timings', async () => {
    renderGuide()
    expect(await screen.findByRole('heading', { name: 'Gitarja' })).toBeTruthy()
    expect(screen.getByText('56.3%')).toBeTruthy()
    const harbor = within(await screen.findByRole('group', { name: 'Harbor' }))
    expect(harbor.getByText('90%')).toBeTruthy()
    expect(harbor.getByText('58%').getAttribute('data-tone')).toBe('good')
    expect(harbor.getByText('T22')).toBeTruthy()
    const order = within(screen.getByRole('group', { name: 'Harbor, Government Plaza, Campus' }))
    expect(order.getByText('27%')).toBeTruthy()
    expect(order.getByText('T33')).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Early 61%' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Gitarja, Squad, Gladiator, 48 games' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Timings' })).toBeTruthy()
  })

  test('changes the targets with the turn', async () => {
    renderGuide()
    const turns = within(await screen.findByRole('group', { name: 'Turn' }))
    expect(turns.getByRole('button', { name: 'T60' }).getAttribute('aria-pressed')).toBe('true')
    expect(turns.getByRole('button', { name: 'T10' })).toBeTruthy()
    expect(screen.getByText('9.4')).toBeTruthy()
    fireEvent.click(turns.getByRole('button', { name: 'T30' }))
    await waitFor(() => expect(screen.getByText('5.2')).toBeTruthy())
  })

  test('leaves small samples uncoloured', async () => {
    renderGuide()
    const holySite = within(await screen.findByRole('group', { name: 'Holy Site' }))
    expect(holySite.getByText('60%').getAttribute('data-tone')).toBe('even')
  })

  test('falls back to every leader for a leader without games and leaves the openers out', async () => {
    renderGuide()
    fireEvent.click(await screen.findByRole('button', { name: 'Montezuma, Opponent' }))
    expect(await screen.findByRole('heading', { name: 'Montezuma' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Montezuma, Opponent' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByRole('heading', { name: 'Openers' })).toBeNull()
    expect(screen.queryByText('Win rate')).toBeNull()
    expect(screen.getByRole('img', { name: 'All leaders · Squad · 640 games' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'All leaders, Squad, 640 games' })).toBeTruthy()
  })

  test("prefers the leader's own games over every leader from another source", async () => {
    const benchmarks = leaderGuideBenchmarks('LEADER_GITARJA').filter(
      entry => entry.cohort.leader === '*' || entry.cohort.rankBand !== null,
    )
    const source = (leader: boolean, name: 'archive' | 'civgg') =>
      benchmarks
        .filter(entry => (entry.cohort.leader !== '*') === leader)
        .map(entry => ({ ...entry, cohort: { ...entry.cohort, rankBand: null, source: name } }))
    render(() => (
      <LeaderGuidePanel
        leaders={[LEADERS[0]]}
        mode="squad"
        guide={LEADER_GUIDE_FIXTURE}
        figures={leaderGuideFigures}
        benchmarks={() => [...source(false, 'archive'), ...source(true, 'civgg')]}
      />
    ))
    expect(await screen.findByRole('img', { name: 'Gitarja · Squad · 48 games' })).toBeTruthy()
    expect(await screen.findByRole('img', { name: 'Gitarja, Squad, 48 games' })).toBeTruthy()
  })

  test('says when there are no games at all', async () => {
    render(() => (
      <LeaderGuidePanel
        leaders={[{ leaderId: 'greece-pericles' }]}
        mode={null}
        guide={{ speed: 'GAMESPEED_ONLINE', entries: [] }}
        figures={() => null}
        benchmarks={() => []}
      />
    ))
    expect(await screen.findByText('No games with this leader yet.')).toBeTruthy()
  })
})
