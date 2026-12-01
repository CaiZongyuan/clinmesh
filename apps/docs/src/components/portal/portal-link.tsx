import type { ReactNode } from 'react'
import { Link, useInRouterContext } from '@rspress/core/runtime'

/**
 * Router-safe portal link. Inside Rspress runtime, uses `<Link to>` so `DOCS_BASE`
 * (`/clinmesh/`) is applied consistently; outside Router context (unit tests),
 * degrades cleanly to a standard `<a href>`.
 */
export function PortalLink({
  to,
  className,
  title,
  children,
}: {
  readonly to: string
  readonly className?: string
  readonly title?: string
  readonly children: ReactNode
}): React.JSX.Element {
  const inRouter = typeof useInRouterContext === 'function' ? useInRouterContext() : false
  if (inRouter) {
    return (
      <Link className={className} title={title} to={to}>
        {children}
      </Link>
    )
  }
  return (
    <a className={className} href={to} title={title}>
      {children}
    </a>
  )
}
