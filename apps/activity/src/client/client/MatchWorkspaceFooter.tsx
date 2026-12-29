import type { JSX } from '@solidjs/web'

export function MatchWorkspaceFooter(props: { children?: JSX.Element; format?: string }) {
  return (
    <footer class="match-workspace-footer">
      <span class="match-voice-slot" aria-hidden="true" />
      <div class="match-workspace-footer-actions">
        {props.children}
        <span class="match-workspace-format">{props.format}</span>
      </div>
    </footer>
  )
}
