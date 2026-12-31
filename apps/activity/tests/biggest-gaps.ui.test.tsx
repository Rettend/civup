import type { AnalysisSubject, AnalysisView } from '../src/client/client/analysis-view'
import { fireEvent, render, screen } from '@solidjs/testing-library'
import { expect, test, vi } from 'vite-plus/test'
import { Differences } from '../src/client/client/Differences'

const TURNS = Array.from({ length: 60 }, (_, index) => index + 1)
type Values = Record<string, (turn: number) => number>
const subject = (key: string, team: number | null, values: Values) =>
  ({
    key,
    label: key,
    team,
    turns: TURNS.map(turn => ({
      turn,
      coverage: 'complete',
      values: Object.fromEntries(Object.entries(values).map(([metric, at]) => [metric, at(turn)])),
    })),
  }) as unknown as AnalysisSubject
const page = (subjects: AnalysisSubject[]) => {
  const update = vi.fn()
  const view = { coverage: { turns: TURNS }, subjects } as unknown as AnalysisView
  const { container } = render(() => <Differences view={view} you={subjects[0]!} update={update} />)
  return { container, update }
}
const flat = { production: () => 100, science: () => 100 }

test('the gaps name the leading side and open their stat at that turn', () => {
  const { container, update } = page([
    subject('Ana', 0, { production: turn => 100 + turn, science: () => 60 }),
    subject('Bo', 1, flat),
  ])
  const gaps = [...container.querySelectorAll('.df-gap')]
  expect(gaps.map(gap => [gap.querySelector('.df-label')!.textContent, gap.getAttribute('data-team')])).toEqual([
    ['Production', '1'],
    ['Science', '2'],
  ])
  fireEvent.click(screen.getByRole('button', { name: /^Science/ }))
  expect(update).toHaveBeenCalledWith({ metric: 'science', compareTurn: expect.stringMatching(/^\d+$/) })
})

test('a larger gap in a later stat still comes after production', () => {
  const { container } = page([subject('Ana', 0, { production: () => 125, science: () => 300 }), subject('Bo', 1, flat)])
  expect([...container.querySelectorAll('.df-label')].map(node => node.textContent)).toEqual(['Production', 'Science'])
})

test('a gap that does not last, an even game and a free-for-all show nothing', () => {
  const spike = subject('Ana', 0, { ...flat, production: turn => (turn > 58 ? 300 : 100) })
  expect(page([spike, subject('Bo', 1, flat)]).container.innerHTML).toBe('')
  const far = { production: () => 300 }
  const ffa = [subject('Ana', null, far), subject('Bo', null, flat), subject('Cy', null, flat)]
  expect(page(ffa).container.innerHTML).toBe('')
})
