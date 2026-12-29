import { expect, test } from 'bun:test'
import { publicArchiveEventDetails } from '../../src/services/game-archive-policy.ts'

test('public event details keep analysis facts as numbers and booleans and drop strings and unlisted keys', () => {
  expect(
    publicArchiveEventDetails({
      governorType: 200,
      currentGovernment: 2,
      currentHasGoldenAge: true,
      previousHasGoldenAge: false,
      currentHasDarkAge: false,
      previousHasDarkAge: false,
      governorId: 1,
    }),
  ).toEqual({
    governorType: 200,
    currentGovernment: 2,
    currentHasGoldenAge: true,
    previousHasGoldenAge: false,
    currentHasDarkAge: false,
    previousHasDarkAge: false,
  })
  expect(
    publicArchiveEventDetails({
      governorType: 'GOVERNOR_THE_EDUCATOR',
      currentGovernment: null,
      currentHasDarkAge: 'yes',
    }),
  ).toEqual({})
})
