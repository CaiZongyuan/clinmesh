import { useEffect, useMemo, useRef, useState } from 'react'
import {
  buildWidgetRuntimeSrc,
  createWidgetBridgeNonce,
  isWidgetPortOfferMessage,
  parseWidgetToHostMessage,
  readHostWidgetThemeSnapshot,
  type HostToWidgetMessage,
} from '../../shell/widget-runtime-protocol.ts'

export interface IsolatedWidgetFrameProps {
  title: string
  mode: 'preview' | 'final'
  html: string
  kind?: 'html' | 'svg'
  revision?: number
  minHeight?: number
  fillHeight?: boolean
  className?: string
  onRuntimeError?: (message: string, phase: 'sanitize' | 'script' | 'runtime') => void
  onRendered?: (height: number) => void
}

/**
 * Isolated opaque-origin iframe wrapper (`sandbox="allow-scripts"` only).
 * Communicates strictly over a single-use nonce-authenticated private MessagePort.
 */
export function IsolatedWidgetFrame({
  title,
  mode,
  html,
  kind = 'html',
  revision = 0,
  minHeight = 140,
  fillHeight = false,
  className,
  onRuntimeError,
  onRendered,
}: IsolatedWidgetFrameProps): React.JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const portRef = useRef<MessagePort | null>(null)
  const [portReady, setPortReady] = useState(false)
  const [contentHeight, setContentHeight] = useState(minHeight)

  const onRuntimeErrorRef = useRef(onRuntimeError)
  const onRenderedRef = useRef(onRendered)
  const minHeightRef = useRef(minHeight)
  const modeRef = useRef(mode)
  const previewTimerRef = useRef<number | null>(null)
  const lastPreviewSentAtRef = useRef(0)
  onRuntimeErrorRef.current = onRuntimeError
  onRenderedRef.current = onRendered
  minHeightRef.current = minHeight
  modeRef.current = mode

  const nonce = useMemo(() => createWidgetBridgeNonce(), [])
  const autosize = !fillHeight
  const runtimeSrc = useMemo(() => buildWidgetRuntimeSrc(nonce, autosize), [autosize, nonce])

  const postToWidget = (message: HostToWidgetMessage) => {
    const port = portRef.current
    if (!port) return
    try {
      port.postMessage(message)
    } catch {
      // Ignore post on closing port
    }
  }

  // Establish single-use nonce MessagePort handshake with iframe runtime
  useEffect(() => {
    let accepted = false
    const handleWindowMessage = (event: MessageEvent) => {
      if (accepted) return
      const frameWindow = iframeRef.current?.contentWindow
      if (!frameWindow || event.source !== frameWindow) return
      if (!isWidgetPortOfferMessage(event.data)) return
      if (event.data.nonce !== nonce) return
      const transferredPort = event.ports[0]
      if (!transferredPort) return

      accepted = true
      window.removeEventListener('message', handleWindowMessage)
      portRef.current = transferredPort

      transferredPort.onmessage = (portEvent: MessageEvent) => {
        const parsed = parseWidgetToHostMessage(portEvent.data)
        if (!parsed) return
        if (parsed.type === 'ready') {
          setPortReady(true)
          transferredPort.postMessage({
            type: 'theme',
            theme: readHostWidgetThemeSnapshot(),
          } satisfies HostToWidgetMessage)
          return
        }
        if (parsed.type === 'resize') {
          setContentHeight(prev =>
            modeRef.current === 'preview'
              ? Math.max(prev, minHeightRef.current, parsed.height)
              : Math.max(minHeightRef.current, parsed.height),
          )
          return
        }
        if (parsed.type === 'rendered') {
          const targetHeight = Math.max(minHeightRef.current, parsed.height)
          setContentHeight(prev =>
            parsed.mode === 'preview'
              ? Math.max(prev, targetHeight)
              : targetHeight,
          )
          onRenderedRef.current?.(targetHeight)
          return
        }
        if (parsed.type === 'error') {
          onRuntimeErrorRef.current?.(parsed.message, parsed.phase)
        }
      }
      transferredPort.start()
    }

    window.addEventListener('message', handleWindowMessage)
    return () => {
      window.removeEventListener('message', handleWindowMessage)
      const port = portRef.current
      portRef.current = null
      setPortReady(false)
      if (port) {
        try {
          port.postMessage({ type: 'destroy' } satisfies HostToWidgetMessage)
        } catch {
          // Ignore
        }
        try {
          port.close()
        } catch {
          // Ignore
        }
      }
    }
  }, [nonce])

  // Sync host theme & motion preference changes live to the sandboxed runtime
  useEffect(() => {
    if (!portReady || typeof MutationObserver === 'undefined') return
    const syncTheme = () => {
      postToWidget({ type: 'theme', theme: readHostWidgetThemeSnapshot() })
    }
    syncTheme()
    const observer = new MutationObserver(syncTheme)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-motion', 'data-theme', 'style'],
    })
    return () => observer.disconnect()
  }, [portReady])

  // Deliver preview (coalesced to prevent morphdom thrash) or final content payload immediately
  useEffect(() => {
    if (!portReady || html.length === 0) return

    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }

    if (mode === 'final') {
      postToWidget({ type: 'render', html, kind })
      return
    }

    const now = Date.now()
    const elapsed = now - lastPreviewSentAtRef.current
    const throttleMs = 140
    if (elapsed >= throttleMs) {
      lastPreviewSentAtRef.current = now
      postToWidget({ type: 'preview', html, revision })
      return
    }

    previewTimerRef.current = window.setTimeout(() => {
      previewTimerRef.current = null
      lastPreviewSentAtRef.current = Date.now()
      postToWidget({ type: 'preview', html, revision })
    }, throttleMs - elapsed)

    return () => {
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current)
        previewTimerRef.current = null
      }
    }
  }, [html, kind, mode, portReady, revision])

  return (
    <iframe
      className={
        className
          ?? (fillHeight
            ? 'block w-full border-0 bg-background'
            : 'block w-full border-0 bg-background transition-[height] duration-150 ease-out motion-reduce:transition-none')
      }
      data-cm-widget-frame="true"
      data-cm-widget-mode={mode}
      ref={iframeRef}
      sandbox="allow-scripts"
      src={runtimeSrc}
      style={fillHeight ? { height: '100%', minHeight: `${minHeight}px` } : { height: `${contentHeight}px` }}
      title={title}
    />
  )
}
