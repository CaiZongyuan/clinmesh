import { useCallback, useEffect, useRef, useState } from 'react'
import type { ImagingViewerSource } from '../../shell/plugin-registry.tsx'

export function useReportViewerDisplay(identity: string, source: ImagingViewerSource | undefined) {
  const [display, setDisplay] = useState({ identity, source, generation: 0, shown: false })
  let current = display
  if (display.identity !== identity || display.source !== source) {
    current = { identity, source, generation: display.generation + 1, shown: false }
    setDisplay(current)
  }
  const live = useRef<typeof current | null>(current)
  live.current = current
  useEffect(() => {
    live.current = current
    return () => { live.current = null }
  }, [current])
  const generation = current.generation
  const markShown = useCallback(() => {
    if (source?.study.available !== true || live.current?.generation !== generation) return false
    setDisplay(previous => previous.generation === generation && !previous.shown ? { ...previous, shown: true } : previous)
    return true
  }, [generation, source])
  return { generation, shown: current.shown && source?.study.available === true, markShown }
}
