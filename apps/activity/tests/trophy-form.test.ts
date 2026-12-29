import { expect, test } from 'vitest'
import { trophyRequest } from '../src/client/client/trophy-form'

const today = '2026-11-25'
const valid = { event: '  Winter Cup  ', placement: '3', date: '2026-02-14', url: '' }

test('a complete trophy becomes the request the service accepts', () => {
  expect(trophyRequest(valid, today)).toEqual({
    event: 'Winter Cup',
    placement: 3,
    awardedAt: Date.UTC(2026, 1, 14, 12),
  })
  expect(trophyRequest({ ...valid, url: ' https://example.com/cup ' }, today)?.url).toBe('https://example.com/cup')
  expect(trophyRequest({ ...valid, date: '2016-10-21' }, today)).not.toBeNull()
  expect(trophyRequest({ ...valid, date: today }, today)).not.toBeNull()
})

test('Save stays disabled until every field is valid', () => {
  for (const draft of [
    { ...valid, event: '   ' },
    { ...valid, event: 'x'.repeat(81) },
    { ...valid, placement: '' },
    { ...valid, placement: '0' },
    { ...valid, placement: '65' },
    { ...valid, placement: '2.5' },
    { ...valid, placement: '1e1' },
    { ...valid, date: '' },
    { ...valid, date: '2016-10-20' },
    { ...valid, date: '2026-11-26' },
    { ...valid, date: '2026-02-30' },
    { ...valid, url: 'http://example.com' },
    { ...valid, url: 'https://example.com/a b' },
    { ...valid, url: `https://example.com/${'x'.repeat(500)}` },
  ])
    expect(trophyRequest(draft, today), JSON.stringify(draft)).toBeNull()
})
