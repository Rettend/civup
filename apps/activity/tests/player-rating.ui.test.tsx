import type { GameRating } from '../src/client/client/PlayerRating'
import { render } from '@solidjs/testing-library'
import { expect, test } from 'vitest'
import { RatingCard, ratingShown } from '../src/client/client/PlayerRating'

const you = { key: 'a', slot: 0, label: 'Player A', turns: [] } as never
const card = (rating: GameRating, hidden = false) =>
  render(() => <RatingCard rating={rating} you={you} hidden={hidden} />).container
const parts = { economy: 10, timing: 5, fighting: 3, expansion: 2, front: 1 }

test('a locked rating gives nothing away', () => {
  const rating: GameRating = { ratings: [{ slot: 0, score: 71, parts }], labels: new Map([[0, 'MVP']]) }
  expect(card(rating).textContent).toMatch(/71.*MVP/)
  const locked = card(rating, true)
  expect(locked.querySelector('.rt-lane b')).toBeNull()
  expect(locked.textContent).not.toMatch(/71|MVP|\+/)
})

test('a game that ended too early to rate shows no card', () => {
  expect(card({ ratings: [{ slot: 0, score: null, parts: null }] }).querySelector('section')).toBeNull()
  expect(card({}).querySelector('section')).toBeNull()
})

test('only duels and games between two teams show ratings', () => {
  expect(['1v1', '2v2', '3v3', '6v6'].every(ratingShown)).toBe(true)
  expect(['2v2v2', 'Free for all', null].some(ratingShown)).toBe(false)
})
