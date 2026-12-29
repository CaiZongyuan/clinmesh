import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react'
import { SectionErrorBoundary } from './runtime-error-boundary.tsx'

export type PreloadableWorkspaceLoader<Props extends object> = (() => Promise<{ default: ComponentType<Props> }>) & {
  readonly getResolved: () => ComponentType<Props> | undefined
  readonly preload: () => void
}

export function createPreloadableLoader<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
): PreloadableWorkspaceLoader<Props> {
  let resolved: ComponentType<Props> | undefined
  let inflight: Promise<{ default: ComponentType<Props> }> | undefined

  const loadOnce = (): Promise<{ default: ComponentType<Props> }> => {
    if (resolved !== undefined) {
      return Promise.resolve({ default: resolved })
    }
    if (inflight !== undefined) return inflight
    const pending = load().then(
      (mod) => {
        resolved = mod.default
        inflight = undefined
        return mod
      },
      (error: unknown) => {
        inflight = undefined
        throw error
      },
    )
    inflight = pending
    return pending
  }

  return Object.assign(loadOnce, {
    getResolved: () => resolved,
    preload: () => {
      if (resolved !== undefined) return
      void loadOnce().catch(() => {})
    },
  })
}

function getPreloadedComponent<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
): ComponentType<Props> | undefined {
  if ('getResolved' in load && typeof load.getResolved === 'function') {
    return (load as PreloadableWorkspaceLoader<Props>).getResolved()
  }
  return undefined
}

export function lazyWorkspace<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  boundary: 'local' | 'parent' | 'overlay' | ((props: Props) => ReactNode) = 'local',
  parentFallback?: (props: Props) => ReactNode,
) {
  let localResolved: ComponentType<Props> | undefined

  function Content(props: Props) {
    // Capture resolved status once per mount so an active instance never
    // changes hook count or switches tree shape (unmounting child state)
    // when the chunk finishes loading mid-lifecycle.
    // React.lazy caches failures; a boundary retry remounts Content with a fresh loader.
    const [mode] = useState<
      | { readonly kind: 'resolved'; readonly Component: ComponentType<Props> }
      | { readonly kind: 'lazy'; readonly Component: ComponentType<Props> }
    >(() => {
      const Resolved = getPreloadedComponent(load) ?? localResolved
      if (Resolved !== undefined) {
        return { kind: 'resolved', Component: Resolved }
      }
      return {
        kind: 'lazy',
        Component: lazy(() => load().then((mod) => {
          localResolved = mod.default
          return mod
        })),
      }
    })

    if (mode.kind === 'resolved') {
      const Resolved = mode.Component
      return <Resolved {...props} />
    }

    const Workspace = mode.Component
    const fallback = typeof boundary === 'function'
      ? boundary(props)
      : boundary === 'parent'
        ? (parentFallback ? parentFallback(props) : null)
        : boundary === 'overlay'
          ? null
          : <Skeleton className="h-24 w-full" />
    return (
      <Suspense fallback={fallback}>
        <Workspace {...props} />
      </Suspense>
    )
  }

  if (boundary === 'parent') return Content
  return function WorkspaceSlot(props: Props) {
    return (
      <SectionErrorBoundary>
        <Content {...props} />
      </SectionErrorBoundary>
    )
  }
}
