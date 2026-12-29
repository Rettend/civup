import type { JSX } from '@solidjs/web'
import { useLocation } from '@solidjs/router'
import { omit } from 'solid-js'

// Router 2 intercepts ordinary anchors; no Solid 1 link component is needed.
export function A(props: JSX.AnchorHTMLAttributes<HTMLAnchorElement> & { activeClass?: string; end?: boolean }) {
  const location = useLocation()
  const rest = omit(props, 'class', 'activeClass', 'end', 'children')
  const active = () =>
    location.pathname === props.href ||
    (!props.end && props.href !== '/' && location.pathname.startsWith(`${props.href}/`))
  return (
    <a {...rest} class={[props.class, { [props.activeClass ?? '']: !!props.activeClass && active() }]}>
      {props.children}
    </a>
  )
}
