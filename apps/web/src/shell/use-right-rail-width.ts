import { useCallback, useState } from 'react'

export const RIGHT_RAIL_WIDTH_STORAGE_KEY = 'clinmesh.assistant.sidebarWidth.v1'
export const DEFAULT_RIGHT_RAIL_WIDTH = 396
export const MIN_RIGHT_RAIL_WIDTH = 320
export const MAX_RIGHT_RAIL_WIDTH = 680

export function clampRightRailWidth(width: number): number {
  const maxByViewport = typeof window !== 'undefined'
    ? Math.max(MIN_RIGHT_RAIL_WIDTH, Math.min(MAX_RIGHT_RAIL_WIDTH, Math.floor(window.innerWidth * 0.56)))
    : MAX_RIGHT_RAIL_WIDTH
  return Math.max(MIN_RIGHT_RAIL_WIDTH, Math.min(maxByViewport, Math.round(width)))
}

function readStoredRightRailWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_RIGHT_RAIL_WIDTH
  try {
    const raw = window.localStorage.getItem(RIGHT_RAIL_WIDTH_STORAGE_KEY)
    const parsed = raw === null ? Number.NaN : Number(raw)
    if (Number.isFinite(parsed) && parsed >= MIN_RIGHT_RAIL_WIDTH) {
      return clampRightRailWidth(parsed)
    }
  } catch {
    // Ignore storage failures.
  }
  return DEFAULT_RIGHT_RAIL_WIDTH
}

export function useRightRailWidth() {
  const [width, setWidthState] = useState<number>(readStoredRightRailWidth)

  const setWidth = useCallback((next: number | ((current: number) => number)) => {
    setWidthState(current => {
      const resolved = clampRightRailWidth(typeof next === 'function' ? next(current) : next)
      try {
        window.localStorage.setItem(RIGHT_RAIL_WIDTH_STORAGE_KEY, String(resolved))
      } catch {
        // Storage is optional.
      }
      return resolved
    })
  }, [])

  const onPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.buttons === 1) {
      setWidth(window.innerWidth - event.clientX)
    }
  }, [setWidth])

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      setWidth(current => current + (event.key === 'ArrowLeft' ? 24 : -24))
    }
  }, [setWidth])

  return {
    width,
    minWidth: MIN_RIGHT_RAIL_WIDTH,
    maxWidth: MAX_RIGHT_RAIL_WIDTH,
    setWidth,
    onPointerMove,
    onKeyDown,
  }
}
