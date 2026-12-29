import type { Leader } from '@civup/game'
import { Show } from 'solid-js'
import { getLeader } from '@civup/game'
import { resolveAssetUrl } from '~/client/lib/asset-url'
import { draftStore } from '~/client/stores'
import { Tooltip } from '../ui/Tooltip'

interface BanSquareProps {
  /** Civ ID of the banned leader */
  civId: string
}

/** Small square showing a banned leader's icon */
export function BanSquare(props: BanSquareProps) {
  const leader = (): Leader | null => {
    try {
      return getLeader(props.civId, draftStore.leaderDataVersion)
    } catch {
      return null
    }
  }

  return (
    <Tooltip class="shrink-0" content={leader()?.name ?? props.civId}>
      {trigger => (
        <div
          {...trigger}
          tabindex="0"
          aria-label={leader()?.name ?? props.civId}
          class="rounded bg-bg-subtle shrink-0 h-8 w-8 relative overflow-hidden"
        >
          <Show
            when={leader()?.portraitUrl}
            fallback={
              <div class="flex h-full w-full items-center justify-center">
                <span class="text-[10px] text-danger font-bold">
                  {(leader()?.name ?? props.civId).slice(0, 2).toUpperCase()}
                </span>
              </div>
            }
          >
            {url => (
              <img
                src={resolveAssetUrl(url()) ?? url()}
                alt={leader()?.name}
                class="h-full w-full object-cover grayscale"
              />
            )}
          </Show>

          {/* Red X overlay */}
          <div class="rounded-full bg-danger/10 flex items-center inset-0 justify-center absolute">
            <span class="text-sm text-danger font-bold">✕</span>
          </div>
        </div>
      )}
    </Tooltip>
  )
}
