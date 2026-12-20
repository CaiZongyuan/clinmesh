import { lazy } from 'react'

/**
 * Suppresses `@openuidev/react-lang`'s dev-only floating `<OpenUIDevtools>` overlay
 * before importing `@openuidev/react-lang`, keeping OpenUI in a separate async chunk
 * for `apps/patient-h5`.
 */
export const LazyPatientOpenUiRenderer = lazy(async () => {
  ;(globalThis as Record<symbol, unknown>)[Symbol.for('openui.devtools.autoMount')] = true
  return await import('./patient-renderer.tsx')
})
