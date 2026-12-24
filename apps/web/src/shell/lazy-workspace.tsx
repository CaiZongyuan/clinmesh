import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react'
import { SectionErrorBoundary } from './runtime-error-boundary.tsx'

export function lazyWorkspace<Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>, boundary: 'local' | 'parent' | 'overlay' | ((props: Props) => ReactNode) = 'local') {
  function Content(props: Props) {
    // React.lazy caches failures. A boundary retry remounts Content with a fresh loader.
    const [Workspace] = useState(() => lazy(load))
    const fallback = typeof boundary === 'function' ? boundary(props)
      : boundary === 'parent' || boundary === 'overlay' ? null : <Skeleton className="h-24 w-full" />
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
