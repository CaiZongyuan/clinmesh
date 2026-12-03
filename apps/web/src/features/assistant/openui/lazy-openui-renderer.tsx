import { lazy } from 'react'

/**
 * Suppresses `@openuidev/react-lang`'s dev-only floating `<OpenUIDevtools>` overlay
 * before importing `@openuidev/react-lang`, while keeping the entire OpenUI runtime
 * + Chart.js in a separate async chunk (zero main-bundle cost when disabled or HTML-only).
 */
export const LazyOpenUiWidgetRenderer = lazy(async () => {
  ;(globalThis as Record<symbol, unknown>)[Symbol.for('openui.devtools.autoMount')] = true
  return await import('./openui-renderer.tsx')
})
