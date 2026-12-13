import { Skeleton } from '@clinmesh/ui/components/skeleton'
import { lazy, Suspense, useState, type ComponentType } from 'react'
import { SectionErrorBoundary } from './runtime-error-boundary.tsx'

export function lazyWorkspace<Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>, boundary: 'local' | 'parent' = 'local') {
  function Content(props: Props) {
    // React.lazy caches failures. A boundary retry remounts Content with a fresh loader.
    const [Workspace] = useState(() => lazy(load))
    return (
      <Suspense fallback={boundary === 'parent' ? null : <Skeleton className="h-24 w-full" />}>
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
