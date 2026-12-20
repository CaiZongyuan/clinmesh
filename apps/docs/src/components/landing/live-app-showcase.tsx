import { useDark, withBase } from '@rspress/core/runtime'
import ExternalLink from 'kubai-icons-react/line/icons/external-link'
import Play from 'kubai-icons-react/line/icons/play'
import Square from 'kubai-icons-react/line/icons/square'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  SANDBOX_PROTOCOL_CHANNEL,
  isSandboxToParentMessage,
  type ParentToSandboxMessage,
  type SandboxColorMode,
} from '../sandbox/sandbox-protocol.ts'

interface SpaceShortcut {
  readonly route: string
  readonly label: string
}

const SPACE_SHORTCUTS: readonly SpaceShortcut[] = [
  { route: '/chat', label: '全屏对话' },
  { route: '/consultation', label: '门诊工作台' },
  { route: '/agents', label: '智能体' },
  { route: '/settings', label: '外观主题' },
] as const

function readDocumentColorMode(fallbackDark: boolean): SandboxColorMode {
  if (typeof document === 'undefined') return fallbackDark ? 'dark' : 'light'
  return document.documentElement.classList.contains('rp-dark')
    || document.documentElement.classList.contains('dark')
    ? 'dark'
    : 'light'
}

function buildSandboxUrl(route: string, mode: SandboxColorMode): string {
  const base = withBase('/sandbox/')
  const params = new URLSearchParams({
    route,
    mode,
    embed: '1',
  })
  return `${base}?${params.toString()}`
}

/**
 * PenguinHarness-inspired embedded live playable ClinMesh application window in the Hero.
 * Mounts the real `@clinmesh/web` (`WebApp`) inside a same-origin static `/sandbox/` iframe
 * powered by an in-browser deterministic mock API + SSE runtime (zero backend, zero external calls).
 */
export function LiveAppShowcase(): React.JSX.Element {
  const darkFromHook = useDark()
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const [colorMode, setColorMode] = useState<SandboxColorMode>(() => readDocumentColorMode(darkFromHook))
  const [initialIframeSrc] = useState<string>(() => buildSandboxUrl('/chat', readDocumentColorMode(darkFromHook)))
  const [currentRoute, setCurrentRoute] = useState<string>('/chat')
  const [ready, setReady] = useState<boolean>(false)
  const [playing, setPlaying] = useState<boolean>(false)

  const postToSandbox = useCallback((message: ParentToSandboxMessage) => {
    const target = iframeRef.current?.contentWindow
    if (!target || typeof window === 'undefined') return
    try {
      target.postMessage(message, window.location.origin)
    } catch {
      // Ignore transient messaging errors before iframe finishes mounting.
    }
  }, [])

  // Keep sandbox theme strictly synced with parent Rspress light/dark toggle via postMessage
  useEffect(() => {
    const syncMode = (): void => {
      const next = readDocumentColorMode(darkFromHook)
      setColorMode(prev => (prev === next ? prev : next))
      postToSandbox({
        channel: SANDBOX_PROTOCOL_CHANNEL,
        type: 'set-mode',
        mode: next,
      })
    }

    syncMode()
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(syncMode)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    return () => observer.disconnect()
  }, [darkFromHook, postToSandbox])

  // Receive ready / route-change / autoplay-state messages from the embedded sandbox
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return
      if (iframeRef.current && event.source !== iframeRef.current.contentWindow) return
      if (!isSandboxToParentMessage(event.data)) return

      const msg = event.data
      if (msg.type === 'ready') {
        setReady(true)
        setCurrentRoute(msg.route)
        setPlaying(msg.playing)
        postToSandbox({
          channel: SANDBOX_PROTOCOL_CHANNEL,
          type: 'set-mode',
          mode: readDocumentColorMode(darkFromHook),
        })
      } else if (msg.type === 'route-change') {
        setCurrentRoute(msg.route)
      } else if (msg.type === 'autoplay-state') {
        setPlaying(msg.playing)
      }
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [darkFromHook, postToSandbox])

  // Fallback timer so loading mask never blocks interaction even if ready event raced
  useEffect(() => {
    if (ready) return
    const timer = window.setTimeout(() => setReady(true), 4_500)
    return () => window.clearTimeout(timer)
  }, [ready])

  const handleNavigate = (route: string): void => {
    setCurrentRoute(route)
    postToSandbox({
      channel: SANDBOX_PROTOCOL_CHANNEL,
      type: 'navigate',
      route,
    })
  }

  const handleToggleAutoplay = (): void => {
    const nextAction = playing ? 'stop' : 'start'
    setPlaying(!playing)
    postToSandbox({
      channel: SANDBOX_PROTOCOL_CHANNEL,
      type: 'autoplay',
      action: nextAction,
    })
  }

  const standaloneUrl = buildSandboxUrl(currentRoute, colorMode)

  return (
    <div className="cm-liveapp" id="try">
      <div className="cm-liveapp-frame" data-playing={playing ? 'true' : 'false'}>
        <div className="cm-liveapp-bar">
          <div className="cm-liveapp-left">
            <span aria-hidden="true" className="cm-liveapp-dots">
              <i />
              <i />
              <i />
            </span>
            <nav aria-label="切换实时应用空间" className="cm-liveapp-spaces">
              {SPACE_SHORTCUTS.map(space => {
                const active = currentRoute === space.route
                  || (space.route !== '/' && currentRoute.startsWith(`${space.route}/`))
                return (
                  <button
                    aria-current={active ? 'page' : undefined}
                    className="cm-liveapp-space-btn"
                    data-active={active ? 'true' : 'false'}
                    key={space.route}
                    onClick={() => handleNavigate(space.route)}
                    type="button"
                  >
                    {space.label}
                  </button>
                )
              })}
            </nav>
          </div>

          <div className="cm-liveapp-actions">
            <a
              className="cm-liveapp-open"
              href={standaloneUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              <span>独立窗口打开</span>
              <ExternalLink aria-hidden="true" size={13} />
            </a>
            <button
              aria-pressed={playing}
              className="cm-liveapp-play"
              data-playing={playing ? 'true' : 'false'}
              onClick={handleToggleAutoplay}
              type="button"
            >
              {playing ? (
                <>
                  <Square aria-hidden="true" size={12} />
                  <span>停止演示</span>
                </>
              ) : (
                <>
                  <Play aria-hidden="true" size={12} />
                  <span>播放演示</span>
                </>
              )}
            </button>
          </div>
        </div>

        <div className="cm-liveapp-viewport">
          {!ready ? (
            <div aria-hidden="true" className="cm-liveapp-loading">
              <div className="cm-sandbox-spinner" />
              <span>正在启动真实 ClinMesh 工作台（浏览器内存沙箱）…</span>
            </div>
          ) : null}
          <iframe
            className="cm-liveapp-iframe"
            loading="eager"
            onLoad={() => setReady(true)}
            ref={iframeRef}
            src={initialIframeSrc}
            title="ClinMesh 实时交互工作台（零后端浏览器沙箱）"
          />
        </div>
      </div>

      <p className="cm-liveapp-caption">
        上方嵌入的是<strong>真实运行的 ClinMesh Web 工作台</strong>（零后端 · 全合成数据）：可输入
        「<code>请为林建国提出双抗处方建议</code>」后前往<strong>门诊工作台 → 处方</strong>采纳并核对签批；点右上角<strong>播放演示</strong>会代为演示采纳并打开「签署前核对」，最终签署留给你本人点击。
      </p>
    </div>
  )
}
