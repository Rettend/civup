import { createSignal, Show } from 'solid-js'
import { buildStartupDiagnostics, copyStartupDiagnostics } from '../lib/startup-diagnostics'
import { Tooltip } from './ui/Tooltip'

export function CopyDiagnostics() {
  const [copied, setCopied] = createSignal(false)
  const [manualCopy, setManualCopy] = createSignal('')
  const label = () => (copied() ? 'Copied' : 'Copy diagnostics')
  const copy = async () => {
    const report = buildStartupDiagnostics()
    setCopied(false)
    if (await copyStartupDiagnostics(report)) {
      setManualCopy('')
      setCopied(true)
    } else {
      setManualCopy(report)
    }
  }
  return (
    <div
      class="text-left fixed z-50"
      style={{
        right: 'max(1rem, env(safe-area-inset-right))',
        bottom: 'max(1rem, env(safe-area-inset-bottom))',
      }}
    >
      <Tooltip content={label()} disabled={!!manualCopy()}>
        {trigger => (
          <button
            {...trigger}
            type="button"
            class="text-fg-muted rounded-md flex h-9 w-9 cursor-pointer transition-colors items-center justify-center hover:text-fg focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 hover:bg-bg-muted"
            aria-label={label()}
            onClick={() => void copy()}
          >
            <span class={copied() ? 'i-ph-check-bold text-base' : 'i-ph-bug text-base'} aria-hidden="true" />
          </button>
        )}
      </Tooltip>
      <span class="sr-only" role="status">
        {copied() ? 'Diagnostics copied.' : ''}
      </span>
      <Show when={manualCopy()}>
        <div class="mb-2 p-3 border border-border rounded-lg bg-bg-subtle max-w-[calc(100vw-2rem)] w-80 shadow-lg bottom-full right-0 absolute">
          <div class="mb-2 flex justify-end">
            <button
              type="button"
              aria-label="Close diagnostics"
              class="text-fg-muted rounded-md flex h-8 w-8 cursor-pointer items-center justify-center hover:text-fg focus-visible:outline-2 focus-visible:outline-accent hover:bg-bg-muted"
              onClick={() => setManualCopy('')}
            >
              <span class="i-ph-x text-sm" aria-hidden="true" />
            </button>
          </div>
          <label class="text-xs text-fg-muted block">
            Copy this text and send it with your bug report.
            <textarea
              aria-label="Connection diagnostics"
              class="text-xs text-fg font-mono mt-2 p-2 border border-border rounded bg-bg h-32 w-full block"
              readonly
              value={manualCopy()}
              onFocus={event => event.currentTarget.select()}
            />
          </label>
        </div>
      </Show>
    </div>
  )
}
