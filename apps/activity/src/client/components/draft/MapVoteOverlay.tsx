import type { MapScriptId, MapVoteMapOption, MapVotePosition } from '@civup/game'
import { createMemo, For, Show } from 'solid-js'
import { getMapVotePositions, getMapVoteTiles, MAP_SCRIPT_BY_ID, MAX_MAP_VOTE_MAP_PICKS } from '@civup/game'
import { t } from '~/client/client/i18n'
import { resolveAssetUrl } from '~/client/lib/asset-url'
import { cn } from '~/client/lib/css'
import {
  confirmMapVote,
  currentMode,
  draftStore,
  getNextMapVoteSelection,
  gridExpanded,
  gridOpen,
  mapVoteHasConfirmed,
  mapVotePhase,
  mapVoteReadyToConfirm,
  mapVotePicks,
  sendMapVoteSelection,
  setGridExpanded,
  setGridOpen,
  toggleMapVoteSelectedMap,
} from '~/client/stores'
import { Button, Tabs } from '../ui'
import { MapVoteBadges } from './MapVoteBadges'
import './map-vote.css'

export function MapVoteOverlay(props: { toggleInFooter?: boolean }) {
  return (
    <Show when={mapVotePhase() === 'voting'}>
      <Show when={gridOpen()}>
        <div class="bg-black/40 inset-0 absolute z-10" onClick={() => setGridOpen(false)} />
        <div
          class={cn(
            'flex pointer-events-none inset-x-0 justify-center absolute z-20',
            props.toggleInFooter ? 'bottom-2' : 'bottom-14',
            gridExpanded() ? 'items-stretch top-3' : 'items-end top-6',
          )}
        >
          <div
            class={cn(
              'pointer-events-auto relative z-30 w-full max-w-[73.125rem] mx-2 max-h-full flex',
              gridExpanded() && 'h-full',
            )}
          >
            <VotePanel />
          </div>
        </div>
      </Show>
    </Show>
  )
}

function VotePanel() {
  const picks = createMemo(mapVotePicks)
  const disabled = () => draftStore.seatIndex == null || mapVoteHasConfirmed()
  const expandLabel = () => (gridExpanded() ? 'Restore map vote size' : 'Expand map vote')
  const adjustableMaps = createMemo(() =>
    picks()
      .map(pick => pick.map)
      .filter(map => getMapVotePositions(map, currentMode()).length > 1),
  )

  const panelSlots = createMemo<Map<MapScriptId, number>>(previous => {
    const maps = adjustableMaps()
    const slots = new Map<MapScriptId, number>()
    let next = 1
    for (const [index, map] of maps.entries()) {
      // Keep surviving panels in place unless a later rank needs the space.
      const last = MAX_MAP_VOTE_MAP_PICKS - maps.length + index + 1
      const slot = Math.min(last, Math.max(next, previous?.get(map) ?? next))
      slots.set(map, slot)
      next = slot + 1
    }
    return slots
  })

  function choosePosition(map: MapScriptId, position: MapVotePosition) {
    const next = getNextMapVoteSelection({
      maps: picks().map(pick => (pick.map === map ? { map, position } : pick)),
    })
    if (next?.changed) sendMapVoteSelection(next.selection)
  }

  return (
    <div
      class={cn(
        'map-vote-panel anim-overlay-in grid-panel-glow flex w-full flex-col overflow-hidden rounded-lg border border-border bg-bg-subtle shadow-2xl',
        gridExpanded() ? 'h-full' : 'max-h-full',
      )}
    >
      <div class="map-vote-header px-3 py-2 border-b border-border-subtle flex shrink-0 items-center justify-between">
        <button
          class="text-fg-subtle p-1 cursor-pointer hover:text-fg-muted"
          aria-label={expandLabel()}
          onClick={() => setGridExpanded(prev => !prev)}
        >
          <Show when={gridExpanded()} fallback={<div class="i-ph-caret-line-up-bold text-sm" />}>
            <div class="i-ph-caret-line-down-bold text-sm" />
          </Show>
        </button>
        <div class="text-sm text-fg font-semibold">{t('map')}</div>
        <button
          class="text-fg-subtle p-1 cursor-pointer hover:text-fg-muted"
          aria-label="Close map vote"
          onClick={() => setGridOpen(false)}
        >
          <div class="i-ph-x-bold text-sm" />
        </button>
      </div>
      <div class="map-vote-grid flex-1 min-h-0 overflow-y-auto">
        <For each={getMapVoteTiles(currentMode())}>
          {option => {
            const rank = () => picks().findIndex(pick => pick.map === option.id) + 1
            return (
              <MapVoteOptionCard
                option={option}
                rank={rank()}
                selected={rank() > 0}
                position={picks()[rank() - 1]?.position}
                disabled={disabled()}
                onSelect={() => toggleMapVoteSelectedMap(option.id)}
              />
            )
          }}
        </For>
      </div>
      <div class="map-vote-footer border-t border-border-subtle flex shrink-0 items-center justify-center">
        <Show when={currentMode() !== 'ffa'}>
          <div class="map-vote-positions" role="group" aria-label={t('team_spawns')}>
            <For each={adjustableMaps()}>
              {map => {
                const tile = MAP_SCRIPT_BY_ID[map]
                const rank = () => picks().findIndex(pick => pick.map === map) + 1
                const options = createMemo(() =>
                  getMapVotePositions(map, currentMode()).map(option => ({ value: option.id, label: option.name })),
                )
                return (
                  <div class="map-vote-position" style={{ '--panel-slot': panelSlots().get(map) }}>
                    <div class="text-xs text-fg font-semibold flex gap-1.5 items-center">
                      <span class="text-accent rounded bg-accent/15 inline-grid h-4 w-4 place-items-center">
                        {rank()}
                      </span>
                      {tile.name}
                      <Show when={tile.hint}>
                        <span class="text-fg-muted font-medium">{tile.hint}</span>
                      </Show>
                    </div>
                    <Tabs<MapVotePosition>
                      ariaLabel={[tile.name, tile.hint].filter(Boolean).join(' ')}
                      options={options()}
                      value={() => picks()[rank() - 1]?.position ?? 'standard'}
                      disabled={disabled}
                      onChange={position => choosePosition(map, position)}
                    />
                  </div>
                )
              }}
            </For>
          </div>
        </Show>
        <Button
          variant="primary"
          disabled={!mapVoteReadyToConfirm() || disabled()}
          onClick={() => {
            if (confirmMapVote()) setGridOpen(false)
          }}
        >
          <Show when={!mapVoteHasConfirmed()} fallback="Vote Submitted">
            Confirm Vote
          </Show>
        </Button>
      </div>
    </div>
  )
}

function MapVoteOptionCard(props: {
  option: MapVoteMapOption
  rank: number
  selected: boolean
  position?: MapVotePosition
  disabled: boolean
  onSelect: () => void
}) {
  return (
    <button
      aria-pressed={props.selected ? 'true' : 'false'}
      type="button"
      disabled={props.disabled}
      class={cn(
        'map-vote-tile group relative flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-lg border border-border bg-bg/50 text-left transition-colors',
        'hover:border-accent/60 hover:bg-bg/70',
        'disabled:cursor-default disabled:opacity-80 disabled:hover:border-border disabled:hover:bg-bg/50',
        props.selected &&
          'border-accent/80 bg-accent/10 shadow-[0_0_0_2px_var(--accent-subtle)] hover:border-accent hover:bg-accent/18',
      )}
      onClick={() => props.onSelect()}
    >
      <div class="map-vote-art bg-bg-muted/45 flex w-full aspect-square items-center justify-center relative overflow-hidden">
        <MapVoteBadges rank={props.rank} position={props.position} hint={props.option.badgeLeft} />
        <Show
          when={props.option.imageUrl}
          fallback={<MapVoteOptionIcon option={props.option} selected={props.selected} />}
        >
          {url => (
            <img src={resolveAssetUrl(url()) ?? url()} alt="" class="h-full w-full inset-0 absolute object-cover" />
          )}
        </Show>
      </div>

      <div class="px-0.5 py-1 border-t border-border-subtle flex h-8 w-full items-center justify-center">
        <div
          class={cn(
            'text-xs text-center font-semibold leading-tight',
            hasLongWord(props.option.name) && 'tracking-tight',
            props.selected ? 'text-accent' : 'text-fg-muted',
          )}
          style={hasLongWord(props.option.name) ? { 'font-size': '11px' } : undefined}
        >
          {props.option.name}
        </div>
      </div>
    </button>
  )
}

function hasLongWord(name: string) {
  return name.split(' ').some(word => word.length > 10)
}

function MapVoteOptionIcon(props: { option: MapVoteMapOption; selected: boolean }) {
  const isRandom = () => props.option.id === 'random'

  return (
    <span
      class={cn(
        isRandom() ? 'i-ph-dice-five-bold h-8 w-8' : 'i-ph-map-trifold-bold h-9 w-9',
        props.selected ? 'text-accent' : 'text-fg-muted/80 group-hover:text-fg-muted',
      )}
    />
  )
}
