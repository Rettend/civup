/** @jsxImportSource @solidjs/web */

import { screen } from '@solidjs/testing-library'
import { beforeEach, describe, expect, test } from 'vitest'
import { getCivBlitzRegistry } from '@civup/game'
import {
  createActiveDraftState,
  createCompleteDraftState,
  fireUiEvent as fireEvent,
  renderUi as render,
  TEST_LEADER_IDS,
} from './ui-fixtures'
import { resetUiMocks, storeSpies, uiMockState, updateUiMocks } from './ui-mocks'

const { PlayerSlot } = await import('../src/client/components/draft/PlayerSlot')
const { ScoutingContext } = await import('../src/client/client/scouting')
const { fixtureScouting } = await import('../src/client/gallery/fixtures-scouting')

function createTestCivBlitzKit() {
  return {
    civilizationAbility: 'civblitz:civilizationAbility:america',
    leaderAbility: 'civblitz:leaderAbility:america-abraham-lincoln',
    infrastructure: 'civblitz:infrastructure:oppidum',
    unit: 'civblitz:unit:gaesatae',
  }
}

function createSingleSeatCivBlitzOptions(kit: ReturnType<typeof createTestCivBlitzKit>) {
  return {
    0: {
      civilizationAbility: [kit.civilizationAbility],
      leaderAbility: [kit.leaderAbility],
      infrastructure: [kit.infrastructure],
      unit: [kit.unit],
    },
  }
}

describe('PlayerSlot UI', () => {
  beforeEach(() => {
    resetUiMocks()
  })

  test('keeps the player name visible without a placeholder while scouting loads', () => {
    uiMockState.draftState = createActiveDraftState()
    const { container } = render(() => (
      <ScoutingContext value={fixtureScouting([], 'squad', 'loading')}>
        <PlayerSlot seatIndex={0} />
      </ScoutingContext>
    ))

    expect(screen.getByText('Host Player')).toBeTruthy()
    expect(container.querySelector('.cu-skeleton')).toBeNull()
  })

  test('toggles FFA placement selection when a completed slot is clicked', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftSeatIndex = 0
    uiMockState.draftState = createCompleteDraftState({ formatId: 'ffa' })

    render(() => <PlayerSlot seatIndex={0} />)

    fireEvent.click(screen.getByText('Host Player'))

    expect(storeSpies.toggleFfaPlacement).toHaveBeenCalledWith(0)
  })

  test('shows Permanent Ally FFA placement badges as pair numbers', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftSeatIndex = 0
    uiMockState.permanentAlly = true
    uiMockState.ffaPlacementOrder = [0, 1, 2]
    uiMockState.draftState = createCompleteDraftState({ formatId: 'ffa' })

    const first = render(() => <PlayerSlot seatIndex={0} />)
    const second = render(() => <PlayerSlot seatIndex={1} />)
    const third = render(() => <PlayerSlot seatIndex={2} />)

    expect(first.container.innerHTML).toContain('i-ph:number-one-bold')
    expect(second.container.innerHTML).toContain('i-ph:number-one-bold')
    expect(third.container.innerHTML).toContain('i-ph:number-two-bold')
  })

  test('selects the winning team in completed team drafts', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftSeatIndex = 0
    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })

    render(() => <PlayerSlot seatIndex={0} />)

    fireEvent.click(screen.getByText('Host Player'))

    expect(uiMockState.selectedWinningTeam).toBe(0)
  })

  test('swaps leaders immediately for eligible teammate slots', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftSeatIndex = 0
    uiMockState.canSwapLeaderSeatIndices = [1]
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2', currentStepIndex: 1 })

    render(() => <PlayerSlot seatIndex={1} />)

    fireEvent.click(screen.getByRole('button', { name: 'Swap leaders' }))

    expect(storeSpies.sendLeaderSwap).toHaveBeenCalledWith(1)
  })

  test('only animates completed portraits for seats that just swapped', () => {
    uiMockState.draftState = createCompleteDraftState({ formatId: '2v2' })
    uiMockState.swapFlashSeatIndices = [2]

    const firstRender = render(() => <PlayerSlot seatIndex={0} />)
    const secondRender = render(() => <PlayerSlot seatIndex={2} />)

    expect(firstRender.container.querySelector('img[alt="Abraham Lincoln"]')?.className).not.toContain(
      'anim-portrait-in',
    )
    expect(secondRender.container.querySelector('img[alt="John Curtin"]')?.className).toContain('anim-portrait-in')
  })

  test('animates preview portraits when shown', async () => {
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.previewPicks[1] = TEST_LEADER_IDS.johnCurtin
    })

    render(() => <PlayerSlot seatIndex={1} />)
    const image = await screen.findByAltText('John Curtin')

    expect(image.className).toContain('anim-portrait-in')
  })

  for (const formatId of ['2v2', '1v1', 'ffa']) {
    test.each([3, 4, 5, 6])(`${formatId} shows %i ban selections only during bans`, count => {
      const ids = Object.values(TEST_LEADER_IDS).slice(0, count)
      const state = createActiveDraftState({
        formatId,
        steps: [
          { action: 'ban', seats: formatId === '2v2' ? [0, 1] : 'all', count, timer: 120 },
          { action: 'pick', seats: [0], count: 1, timer: 60 },
        ],
      })
      uiMockState.draftState = state
      updateUiMocks(draft => {
        draft.draftPreviewBans[0] = ids
      })
      const { container } = render(() => <PlayerSlot seatIndex={0} />)
      const previews = screen.getAllByTestId('slot-ban-preview')
      expect(previews).toHaveLength(count)
      for (const image of previews) expect(image.getAttribute('src')?.includes('leaders-full/')).toBe(count < 4)
      uiMockState.draftState = {
        ...state,
        currentStepIndex: 1,
        bans: ids.map(civId => ({ civId, seatIndex: 0, stepIndex: 0 })),
        picks: [{ civId: TEST_LEADER_IDS.johnCurtin, seatIndex: 0, stepIndex: 1 }],
      }
      expect(screen.queryByTestId('slot-ban-preview')).toBeNull()
      expect(screen.getByAltText('John Curtin')).toBeTruthy()
      expect(container.querySelectorAll('img')).toHaveLength(1)
    })
  }

  test('switches between portraits and a grid as selections are added and removed', () => {
    uiMockState.draftState = createActiveDraftState({
      steps: [{ action: 'ban', seats: 'all', count: 5, timer: 120 }],
    })
    render(() => <PlayerSlot seatIndex={0} compact />)
    for (const count of [3, 4, 5, 4, 3]) {
      updateUiMocks(draft => {
        draft.draftPreviewBans[0] = Object.values(TEST_LEADER_IDS).slice(0, count)
      })
      const previews = screen.getAllByTestId('slot-ban-preview')
      expect(previews).toHaveLength(count)
      expect(screen.getByTestId('slot-ban-preview-stack').classList.contains('ban-icon-grid')).toBe(count >= 4)
      for (const image of previews) expect(image.getAttribute('src')?.includes('leaders-full/')).toBe(count < 4)
    }
  })

  test('stacks ban preview portraits vertically in captain slots on desktop', () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2',
      steps: [{ action: 'ban', seats: [0, 1], count: 3, timer: 120 }],
    })
    updateUiMocks(draft => {
      draft.draftPreviewBans[0] = [
        TEST_LEADER_IDS.abrahamLincoln,
        TEST_LEADER_IDS.johnCurtin,
        TEST_LEADER_IDS.montezuma,
      ]
    })

    render(() => <PlayerSlot seatIndex={0} />)

    expect(screen.getAllByTestId('slot-ban-preview')).toHaveLength(3)
    expect(screen.getByAltText('Ban preview: Abraham Lincoln')).toBeTruthy()
    expect(screen.getByAltText('Ban preview: John Curtin')).toBeTruthy()
    expect(screen.getByAltText('Ban preview: Montezuma')).toBeTruthy()
    expect(screen.getByTestId('slot-ban-preview-stack').className).toContain('flex-col')
    expect(screen.queryByText('BAN 1')).toBeNull()
    expect(screen.queryByText('Abraham Lincoln')).toBeNull()
  })

  test('lays out ban preview portraits horizontally on mobile slots', () => {
    uiMockState.isMobileLayout = true
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2',
      steps: [{ action: 'ban', seats: [0, 1], count: 3, timer: 120 }],
    })
    updateUiMocks(draft => {
      draft.draftPreviewBans[0] = [TEST_LEADER_IDS.abrahamLincoln, TEST_LEADER_IDS.johnCurtin]
    })

    render(() => <PlayerSlot seatIndex={0} />)

    expect(screen.getAllByTestId('slot-ban-preview')).toHaveLength(2)
    expect(screen.getByTestId('slot-ban-preview-stack').className).toContain('flex-row')
  })

  test('keeps ban preview images mounted when another seat submits bans', () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2',
      steps: [{ action: 'ban', seats: [0, 1], count: 3, timer: 120 }],
    })
    updateUiMocks(draft => {
      draft.draftPreviewBans[0] = [TEST_LEADER_IDS.abrahamLincoln, TEST_LEADER_IDS.johnCurtin]
    })

    render(() => <PlayerSlot seatIndex={0} />)
    const firstImage = screen.getByAltText('Ban preview: Abraham Lincoln')

    uiMockState.draftState = {
      ...uiMockState.draftState!,
      submissions: {
        ...uiMockState.draftState!.submissions,
        1: [TEST_LEADER_IDS.montezuma, TEST_LEADER_IDS.hammurabi, TEST_LEADER_IDS.saladinVizier],
      },
    }

    expect(screen.getByAltText('Ban preview: Abraham Lincoln')).toBe(firstImage)
  })

  test('shows the inactive user icon without revealing blind-pick submissions', () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: 'default-ffa-blind-pick',
      steps: [
        {
          action: 'pick',
          seats: 'all',
          count: 1,
          timer: 60,
          blind: true,
          blindPickRound: 0,
          fallbackPickOrder: [0, 1, 2, 3],
        },
      ],
      submissions: { 0: ['__blind__'] },
    })

    const { container } = render(() => <PlayerSlot seatIndex={0} />)

    expect(screen.queryByText('Submitted')).toBeNull()
    expect(container.querySelector('.i-ph-user-bold')).toBeTruthy()
    expect(container.querySelector('.i-ph-check-circle-bold')).toBeNull()
    expect(screen.queryByText('Abraham Lincoln')).toBeNull()
    expect(screen.queryByAltText('Abraham Lincoln')).toBeNull()
  })

  test('shows visible blind-pick submissions as locked teammate portraits', () => {
    uiMockState.draftState = createActiveDraftState({
      formatId: '2v2',
      steps: [
        {
          action: 'pick',
          seats: 'all',
          count: 1,
          timer: 60,
          blind: true,
          blindPickRound: 0,
          fallbackPickOrder: [0, 1, 2, 3],
        },
      ],
      submissions: { 2: [TEST_LEADER_IDS.johnCurtin] },
    })

    render(() => <PlayerSlot seatIndex={2} />)

    expect(screen.getByAltText('John Curtin')).toBeTruthy()
    expect(screen.getByText('John Curtin')).toBeTruthy()
    expect(screen.queryByText('Submitted')).toBeNull()
  })

  test('flashes conflicted blind-pick reveal slots in red at reveal start', async () => {
    uiMockState.timerEndsAt = Date.now() + 5000
    uiMockState.draftState = createActiveDraftState({
      formatId: 'default-ffa-blind-pick',
      currentStepIndex: 0,
      steps: [
        {
          action: 'pick',
          seats: [0, 1],
          count: 0,
          timer: 5,
          reveal: true,
          blindPickRound: 0,
          fallbackPickOrder: [0, 1, 2, 3],
          redraftTimer: 60,
        },
      ],
      picks: [],
      submissions: {},
      blindPickReveal: {
        round: 0,
        picks: [
          { seatIndex: 0, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 },
          { seatIndex: 1, civId: TEST_LEADER_IDS.abrahamLincoln, stepIndex: 0 },
        ],
        conflictCivIds: [TEST_LEADER_IDS.abrahamLincoln],
        conflictedSeatIndexes: [0, 1],
        maxRedrafts: 2,
      },
    })

    const { container, unmount } = render(() => <PlayerSlot seatIndex={0} />)

    expect(screen.getByAltText('Abraham Lincoln')).toBeTruthy()
    const flash = await screen.findByTestId('slot-conflict-reveal-flash')
    expect(flash.className).toContain('anim-swap-focus-flash')
    expect(container.firstElementChild?.className).toContain('slot-accent-red')
    expect(container.querySelectorAll('.anim-glow-breathe')).toHaveLength(2)
    expect(container.querySelectorAll('.anim-bar-breathe')).toHaveLength(1)

    unmount()
  })

  test('keeps CivBlitz slot icons square and unique icon backgrounds transparent', () => {
    const registry = getCivBlitzRegistry()
    const kit = createTestCivBlitzKit()
    uiMockState.draftState = createActiveDraftState({
      formatId: 'civblitz-2v2',
      civBlitz: {
        optionCount: 4,
        excludeBbgExpanded: true,
        componentPools: registry.componentPools,
        optionsBySeat: createSingleSeatCivBlitzOptions(kit),
        submissions: {},
        lockedKits: { 0: kit },
        reveal: null,
        conflictBans: [],
        maxRedrafts: 2,
      },
    })

    render(() => <PlayerSlot seatIndex={0} />)

    const civImage = screen.getByAltText(registry.componentMap.get(kit.civilizationAbility)!.name)
    const leaderImage = screen.getByAltText(registry.componentMap.get(kit.leaderAbility)!.name)
    const infrastructureImage = screen.getByAltText(registry.componentMap.get(kit.infrastructure)!.name)
    const unitImage = screen.getByAltText(registry.componentMap.get(kit.unit)!.name)

    expect(civImage.className).toContain('rounded-full')
    expect(civImage.parentElement?.className).toContain('aspect-square')
    expect(leaderImage.parentElement?.className).toContain('rounded-full')
    expect(leaderImage.parentElement?.className).toContain('aspect-square')
    expect(infrastructureImage.parentElement?.className).toContain('aspect-square')
    expect(unitImage.parentElement?.className).toContain('aspect-square')
    expect(infrastructureImage.parentElement?.className).not.toContain('bg-bg-subtle/45')
    expect(unitImage.parentElement?.className).not.toContain('bg-bg-subtle/45')
  })

  test('shows visible submitted CivBlitz kits in the player slot', () => {
    const registry = getCivBlitzRegistry()
    const kit = createTestCivBlitzKit()
    uiMockState.draftState = createActiveDraftState({
      formatId: 'civblitz-2v2',
      steps: [{ action: 'pick', seats: 'all', count: 1, timer: 60, blind: true, blindPickRound: 0, civBlitz: true }],
      submissions: { 0: ['__civblitz__'] },
      civBlitz: {
        optionCount: 4,
        excludeBbgExpanded: true,
        componentPools: registry.componentPools,
        optionsBySeat: createSingleSeatCivBlitzOptions(kit),
        submissions: { 0: kit },
        lockedKits: {},
        reveal: null,
        conflictBans: [],
        maxRedrafts: 2,
      },
    })

    render(() => <PlayerSlot seatIndex={0} />)

    const leaderImage = screen.getByAltText(registry.componentMap.get(kit.leaderAbility)!.name)
    expect(leaderImage).toBeTruthy()
    expect(leaderImage.parentElement?.parentElement?.parentElement?.className).not.toContain('opacity-50')
  })

  test('fades locked CivBlitz components while a conflicted seat reselects', () => {
    const registry = getCivBlitzRegistry()
    const kit = createTestCivBlitzKit()
    uiMockState.draftState = createActiveDraftState({
      formatId: 'civblitz-2v2',
      steps: [
        {
          action: 'pick',
          seats: [0],
          count: 1,
          timer: 60,
          blind: true,
          blindPickRound: 1,
          civBlitz: true,
          civBlitzCategoriesBySeat: { 0: ['unit'] },
        },
      ],
      civBlitz: {
        optionCount: 4,
        excludeBbgExpanded: true,
        componentPools: registry.componentPools,
        optionsBySeat: createSingleSeatCivBlitzOptions(kit),
        submissions: {},
        lockedKits: {
          0: {
            civilizationAbility: kit.civilizationAbility,
            leaderAbility: kit.leaderAbility,
            infrastructure: kit.infrastructure,
          },
        },
        reveal: {
          round: 0,
          submissions: [{ seatIndex: 0, stepIndex: 0, kit }],
          conflictComponentIds: [kit.unit],
          conflictedSeatIndexes: [0],
          categoriesBySeat: { 0: ['unit'] },
          maxRedrafts: 2,
        },
        conflictBans: [],
        maxRedrafts: 2,
      },
    })

    const { container } = render(() => <PlayerSlot seatIndex={0} />)

    const infrastructureImage = screen.getByAltText(registry.componentMap.get(kit.infrastructure)!.name)
    const unitImage = screen.getByAltText(registry.componentMap.get(kit.unit)!.name)
    expect(infrastructureImage.parentElement?.parentElement?.parentElement?.className).toContain('opacity-50')
    expect(unitImage.parentElement?.parentElement?.parentElement?.className).toContain('opacity-80')
    expect(container.innerHTML).toContain('box-border border border-danger/55 bg-danger/14')
  })

  test('shows live maps in order with neutral position pills on team slots and replaces them at reveal', () => {
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2', status: 'waiting' })
    uiMockState.mapVotePhase = 'voting'
    uiMockState.mapVoteSelectedMaps = ['inland-sea']
    const maps = [
      { map: 'pangaea-ultima-no-wrap', position: 'east-vs-west' },
      { map: 'lakes', position: 'close-teammates' },
      { map: 'continents', position: 'standard' },
    ] as const
    uiMockState.mapVoteTeammatePicks = { 1: [...maps], 2: [...maps] }
    const { container } = render(() => (
      <>
        <PlayerSlot seatIndex={0} />
        <PlayerSlot seatIndex={1} />
        <PlayerSlot seatIndex={2} />
      </>
    ))
    const images = () =>
      [...container.querySelectorAll<HTMLImageElement>('.map-vote-preview img')].map(img => img.src.split('/').pop())
    expect(images()).toEqual([
      'Map_Inland_Sea.webp',
      'Map_Pangaea_Ultima.webp',
      'Map_Lakes.webp',
      'Map_Continents.webp',
    ])
    const previews = () => [...container.querySelectorAll('.map-vote-preview')]
    expect(container.querySelectorAll('.map-vote-slot .map-vote-preview .map-vote-icon')).toHaveLength(4)
    expect(previews().map(node => node.querySelector('.map-vote-title')?.textContent)).toEqual([
      'Inland Sea',
      'Pangaea Ultima',
      'Lakes',
      'Continents',
    ])
    expect(previews()[1]?.querySelector('.map-vote-hint')?.textContent).toBe('No Wrap')
    expect(container.querySelector('.map-vote-badge')).toBeNull()
    const pills = screen.getAllByTestId('map-vote-preview-position')
    expect(pills.map(pill => pill.textContent)).toEqual(['EvW', 'Close'])
    expect(pills.every(pill => pill.classList.contains('text-fg-muted/80'))).toBe(true)
    updateUiMocks(draft => {
      draft.mapVoteTeammatePicks[2] = [{ map: 'lakes', position: 'standard' }]
    })
    expect(images()).toEqual(['Map_Inland_Sea.webp', 'Map_Lakes.webp'])
    expect(screen.queryByTestId('map-vote-preview-position')).toBeNull()
    updateUiMocks(draft => {
      draft.mapVotePhase = 'reveal'
      draft.mapVoteSeatVotes = [{ seatIndex: 2, confirmed: true, maps: [...maps] }]
    })
    expect(images()).toEqual([])
    const reveal = screen.getByTestId('map-vote-reveal-layout')
    expect(reveal.closest('.map-vote-slot.map-vote-reveal')).toBeTruthy()
    expect(reveal.querySelector('.map-vote-icon')).toBeTruthy()
  })

  test('hides even the local map preview in FFA', () => {
    uiMockState.draftState = createActiveDraftState({ formatId: 'ffa', status: 'waiting' })
    uiMockState.mapVotePhase = 'voting'
    uiMockState.mapVoteSelectedMaps = ['lakes']
    const { container } = render(() => <PlayerSlot seatIndex={0} />)
    expect(container.querySelector('.map-vote-preview')).toBeNull()
    expect(container.querySelector('.i-ph-map-trifold-fill')).toBeTruthy()
  })

  test('keeps the map-vote breathing nodes mounted and grays out a confirmed seat during voting', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'voting'
    uiMockState.mapVoteHasConfirmed = true
    uiMockState.mapVoteConfirmedSeatIndices = [0]

    const { container } = render(() => <PlayerSlot seatIndex={0} />)
    const mapIcon = container.querySelector('.i-ph-map-trifold-fill')

    expect(container.querySelectorAll('.anim-glow-breathe')).toHaveLength(0)
    expect(mapIcon?.className).toContain('text-fg-muted/55')
    expect(container.querySelector('.i-ph-lock-simple-fill')).toBeNull()
  })

  test('stops the gold breathing glow for other confirmed seats too', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'voting'
    uiMockState.mapVoteConfirmedSeatIndices = [1]

    const { container } = render(() => <PlayerSlot seatIndex={1} />)
    const mapIcon = container.querySelector('.i-ph-map-trifold-fill')

    expect(container.querySelectorAll('.anim-glow-breathe')).toHaveLength(0)
    expect(mapIcon?.className).toContain('text-fg-muted/55')
  })

  test('keeps the map-vote breathing phase stable across authoritative refresh remounts', () => {
    const now = Date.now()
    const realDateNow = Date.now
    Date.now = () => now

    try {
      uiMockState.userId = 'host-1'
      uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
      updateUiMocks(draft => {
        draft.draftState!.status = 'waiting'
      })
      uiMockState.mapVotePhase = 'voting'
      uiMockState.mapVoteVotingEndsAt = Date.now() + 90_000
      uiMockState.mapVoteSelectedMaps = []

      const firstRender = render(() => <PlayerSlot seatIndex={0} />)
      const firstDelay = firstRender.container.querySelector('.anim-glow-breathe')?.getAttribute('style') ?? ''

      firstRender.unmount()
      uiMockState.mapVoteSelectedMaps = ['lakes']

      const secondRender = render(() => <PlayerSlot seatIndex={0} />)
      const secondDelay = secondRender.container.querySelector('.anim-glow-breathe')?.getAttribute('style') ?? ''

      expect(firstDelay).toContain('animation-delay')
      expect(secondDelay).toBe(firstDelay)
    } finally {
      Date.now = realDateNow
    }
  })

  test('syncs the map-vote breathing phase across seats', () => {
    const now = Date.now()
    const realDateNow = Date.now
    Date.now = () => now

    try {
      uiMockState.userId = 'host-1'
      uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
      updateUiMocks(draft => {
        draft.draftState!.status = 'waiting'
      })
      uiMockState.mapVotePhase = 'voting'
      uiMockState.mapVoteVotingEndsAt = Date.now() + 90_000

      const firstRender = render(() => <PlayerSlot seatIndex={0} />)
      const secondRender = render(() => <PlayerSlot seatIndex={1} />)
      const firstDelay = firstRender.container.querySelector('.anim-glow-breathe')?.getAttribute('style') ?? ''
      const secondDelay = secondRender.container.querySelector('.anim-glow-breathe')?.getAttribute('style') ?? ''

      expect(firstDelay).toContain('animation-delay')
      expect(secondDelay).toBe(firstDelay)
    } finally {
      Date.now = realDateNow
    }
  })

  test('shows only the final winning map during reveal and highlights supporting ballots', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'reveal'
    uiMockState.mapVoteSeatVotes = [
      {
        seatIndex: 0,
        confirmed: true,
        maps: [
          { map: 'lakes', position: 'standard' },
          { map: 'inland-sea', position: 'east-vs-west' },
        ],
      },
      { seatIndex: 1, confirmed: false, maps: [] },
    ]
    uiMockState.mapVoteWinningType = 'east-vs-west'
    uiMockState.mapVoteWinningScript = 'inland-sea'
    uiMockState.mapVoteWinningTypeCandidate = 'east-vs-west'
    uiMockState.mapVoteWinningScriptCandidate = 'inland-sea'

    const { container } = render(() => <PlayerSlot seatIndex={0} />)
    const revealLayout = screen.getByTestId('map-vote-reveal-layout')

    expect(screen.getByText('Inland Sea')).toBeTruthy()
    const position = screen.getByTestId('map-vote-reveal-position')
    expect(position.textContent).toBe('East vs West')
    expect(screen.getByAltText('Inland Sea')).toBeTruthy()
    expect(screen.queryByText('Lakes')).toBeNull()
    expect(screen.getByText('Inland Sea').className).toContain('text-accent')
    expect(position.className).toContain('text-accent')
    expect(screen.getAllByTestId('map-vote-reveal-winning-glow')).toHaveLength(1)
    expect(revealLayout.className).toContain('justify-center')
    expect(container.querySelectorAll('.i-ph-map-trifold-fill')).toHaveLength(0)
  })

  test('highlights a winning map but displays the position this seat voted for', () => {
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'reveal'
    uiMockState.mapVoteSeatVotes = [
      { seatIndex: 0, confirmed: true, maps: [{ map: 'pangaea', position: 'close-teammates' }] },
    ]
    uiMockState.mapVoteWinningType = 'east-vs-west'
    uiMockState.mapVoteWinningScript = 'pangaea'
    uiMockState.mapVoteWinningScriptCandidate = 'pangaea'

    render(() => <PlayerSlot seatIndex={0} />)

    expect(screen.getByTestId('map-vote-reveal-winning-glow').contains(screen.getByAltText('Pangaea'))).toBe(true)
    const position = screen.getByTestId('map-vote-reveal-position')
    expect(position.textContent).toBe('Close teammates')
    expect(position.className).toContain('text-fg-muted')
  })

  test('highlights a supporting ballot that ranked the winning map', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'reveal'
    uiMockState.mapVoteSeatVotes = [
      { seatIndex: 0, confirmed: true, maps: [{ map: 'seven-seas', position: 'standard' }] },
    ]
    uiMockState.mapVoteWinningType = 'standard'
    uiMockState.mapVoteWinningScript = 'seven-seas'
    uiMockState.mapVoteWinningTypeCandidate = 'standard'
    uiMockState.mapVoteWinningScriptCandidate = 'seven-seas'

    render(() => <PlayerSlot seatIndex={0} />)

    expect(screen.getByText('Seven Seas').className).toContain('text-accent')
    expect(screen.queryByTestId('map-vote-reveal-position')).toBeNull()
    expect(screen.getAllByTestId('map-vote-reveal-winning-glow')).toHaveLength(1)
  })

  test('shows the same final winning map on compact/mobile reveal slots', () => {
    uiMockState.userId = 'host-1'
    uiMockState.isMobileLayout = true
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'reveal'
    uiMockState.mapVoteSeatVotes = [
      {
        seatIndex: 0,
        confirmed: true,
        maps: [
          { map: 'lakes', position: 'standard' },
          { map: 'inland-sea', position: 'east-vs-west' },
        ],
      },
    ]
    uiMockState.mapVoteWinningType = 'east-vs-west'
    uiMockState.mapVoteWinningScript = 'inland-sea'
    uiMockState.mapVoteWinningTypeCandidate = 'east-vs-west'
    uiMockState.mapVoteWinningScriptCandidate = 'inland-sea'

    render(() => <PlayerSlot seatIndex={0} compact />)

    expect(screen.getByText('Inland Sea')).toBeTruthy()
    expect(screen.getByTestId('map-vote-reveal-position').textContent).toBe('East vs West')
    expect(screen.getByAltText('Inland Sea')).toBeTruthy()
  })

  test("shows a non-supporting ballot's first-ranked map instead of the final winner", () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'reveal'
    uiMockState.mapVoteSeatVotes = [
      { seatIndex: 0, confirmed: true, maps: [{ map: 'pangaea-ultima-no-wrap', position: 'east-vs-west' }] },
    ]
    uiMockState.mapVoteWinningType = 'east-vs-west'
    uiMockState.mapVoteWinningScript = 'inland-sea'
    uiMockState.mapVoteWinningTypeCandidate = 'east-vs-west'
    uiMockState.mapVoteWinningScriptCandidate = 'inland-sea'

    render(() => <PlayerSlot seatIndex={0} />)

    expect(screen.getByText('No Wrap')).toBeTruthy()
    expect(screen.getByAltText('Pangaea Ultima No Wrap')).toBeTruthy()
    expect(screen.queryByTestId('map-vote-reveal-position')).toBeNull()
    expect(screen.queryByText('Inland Sea')).toBeNull()
    expect(screen.queryByText('EvW')).toBeNull()
    expect(screen.queryAllByTestId('map-vote-reveal-winning-glow')).toHaveLength(0)
  })

  test('shows the final winner even for seats that did not cast a ballot', () => {
    uiMockState.userId = 'host-1'
    uiMockState.draftState = createActiveDraftState({ formatId: '2v2' })
    updateUiMocks(draft => {
      draft.draftState!.status = 'waiting'
    })
    uiMockState.mapVotePhase = 'reveal'
    uiMockState.mapVoteSeatVotes = [{ seatIndex: 0, confirmed: false, maps: [] }]
    uiMockState.mapVoteWinningType = 'east-vs-west'
    uiMockState.mapVoteWinningScript = 'inland-sea'
    uiMockState.mapVoteWinningTypeCandidate = 'east-vs-west'
    uiMockState.mapVoteWinningScriptCandidate = 'inland-sea'

    render(() => <PlayerSlot seatIndex={0} />)

    expect(screen.getByText('Inland Sea')).toBeTruthy()
    expect(screen.queryByTestId('map-vote-reveal-position')).toBeNull()
    expect(screen.getByAltText('Inland Sea')).toBeTruthy()
    expect(screen.queryAllByTestId('map-vote-reveal-winning-glow')).toHaveLength(0)
  })
})
