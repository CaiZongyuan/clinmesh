import {
  APP_BRIDGE_CHANNEL,
  APP_BRIDGE_PROTOCOL_VERSION,
  analyticalQueryDefinitionSchema,
} from '@clinmesh/contracts/applications'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { AlertTriangleIcon, ShieldCheckIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { readHostWidgetThemeSnapshot } from '../../shell/widget-runtime-protocol.ts'
import { runBatchAnalyticalQueries } from './applications-api.ts'

export interface SandboxTsxAppFrameProps {
  readonly appId: string
  readonly title: string
  readonly bundleHtml: string | null
  readonly minHeightPx?: number
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly locale: 'zh-CN' | 'en-US'
  readonly onNavigateWorkspace?: ((path: string) => void) | undefined
  readonly onOpenAssistant?: ((prompt: string) => void) | undefined
  readonly onReadPlaybook?: ((playbookId: string) => void) | undefined
  readonly onRuntimeError?: ((message: string) => void) | undefined
}

function createNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replaceAll('-', '')
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Isolated opaque-origin `<iframe sandbox="allow-scripts">` host for AI-authored React 19 TSX bundles.
 * Communicates strictly via private `MessageChannel` using MCP Apps (SEP-1865) JSON-RPC 2.0 messages.
 * Zero host cookies, zero DOM access, zero direct network access inside the sandbox.
 */
export function SandboxTsxAppFrame({
  appId,
  title,
  bundleHtml,
  minHeightPx = 460,
  workspaceId,
  epoch,
  roleCode,
  locale,
  onNavigateWorkspace,
  onOpenAssistant,
  onReadPlaybook,
  onRuntimeError,
}: SandboxTsxAppFrameProps): React.JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const portRef = useRef<MessagePort | null>(null)
  const [heightPx, setHeightPx] = useState(minHeightPx)
  const [bridgeConnected, setBridgeConnected] = useState(false)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const nonce = useMemo(() => createNonce(), [appId, bundleHtml])

  const srcDocWithNonce = useMemo(() => {
    if (!bundleHtml) return null
    const nonceScript = `<script>try{window.location.hash='nonce=${nonce}';}catch{}</script>`
    return bundleHtml.includes('<div id="cm-app-root"></div>')
      ? bundleHtml.replace('<div id="cm-app-root"></div>', `${nonceScript}<div id="cm-app-root"></div>`)
      : `${nonceScript}${bundleHtml}`
  }, [bundleHtml, nonce])

  const callbacksRef = useRef({ onNavigateWorkspace, onOpenAssistant, onReadPlaybook, onRuntimeError })
  callbacksRef.current = { onNavigateWorkspace, onOpenAssistant, onReadPlaybook, onRuntimeError }

  const contextRef = useRef({ workspaceId, epoch, roleCode, locale, appId })
  contextRef.current = { workspaceId, epoch, roleCode, locale, appId }

  // Push live context updates (e.g. Epoch reset, role switch, locale change) over existing MessagePort without tearing down the iframe
  useEffect(() => {
    const port = portRef.current
    if (!port) return
    port.postMessage({
      jsonrpc: '2.0',
      method: 'ui/context-change',
      params: { workspaceId, epoch, roleCode, locale, appId },
    })
  }, [appId, epoch, locale, roleCode, workspaceId])

  useEffect(() => {
    setBridgeConnected(false)
    setRuntimeError(null)
    setHeightPx(minHeightPx)
    if (!srcDocWithNonce) return

    const handleWindowMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow
      if (!frameWindow || event.source !== frameWindow) return
      const payload = event.data as { channel?: string; type?: string; nonce?: string; protocolVersion?: string } | null
      if (
        !payload
        || payload.channel !== APP_BRIDGE_CHANNEL
        || payload.type !== 'port-offer'
        || payload.nonce !== nonce
        || payload.protocolVersion !== APP_BRIDGE_PROTOCOL_VERSION
      ) {
        return
      }
      const offeredPort = event.ports[0]
      if (!offeredPort) return

      portRef.current?.close()
      portRef.current = offeredPort
      setBridgeConnected(true)

      offeredPort.onmessage = async (portEvent: MessageEvent) => {
        const msg = portEvent.data as {
          jsonrpc?: string
          id?: number | string
          method?: string
          params?: Record<string, unknown>
        } | null
        if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return

        const replyOk = (result: unknown) => {
          if (msg.id !== undefined) {
            offeredPort.postMessage({ jsonrpc: '2.0', id: msg.id, result })
          }
        }
        const replyErr = (code: number, message: string) => {
          if (msg.id !== undefined) {
            offeredPort.postMessage({ jsonrpc: '2.0', id: msg.id, error: { code, message } })
          }
        }

        if (msg.method === 'ui/initialize') {
          const snapshot = readHostWidgetThemeSnapshot()
          const currentCtx = contextRef.current
          replyOk({
            protocolVersion: APP_BRIDGE_PROTOCOL_VERSION,
            themeMode: snapshot.dark ? 'dark' : 'light',
            themeVars: snapshot.vars,
            context: {
              workspaceId: currentCtx.workspaceId,
              epoch: currentCtx.epoch,
              roleCode: currentCtx.roleCode,
              locale: currentCtx.locale,
              themeMode: snapshot.dark ? 'dark' : 'light',
              appId: currentCtx.appId,
            },
          })
          return
        }

        if (msg.method === 'clinmesh/query') {
          try {
            const parsedQuery = analyticalQueryDefinitionSchema.parse(msg.params?.query)
            const includeProfile = Boolean(msg.params?.includeProfile)
            const batch = await runBatchAnalyticalQueries({
              queries: [parsedQuery],
              includeProfile,
              appId,
            })
            const result = batch.results[parsedQuery.id]
            if (!result) {
              replyErr(-32000, '查询未返回结果')
              return
            }
            replyOk(result)
          } catch (error) {
            replyErr(-32001, error instanceof Error ? error.message : String(error))
          }
          return
        }

        if (msg.method === 'clinmesh/navigate') {
          const path = typeof msg.params?.path === 'string' ? msg.params.path : ''
          if (path.startsWith('/') && !path.startsWith('//') && !/https?:/i.test(path)) {
            callbacksRef.current.onNavigateWorkspace?.(path)
          }
          return
        }

        if (msg.method === 'clinmesh/openAssistant') {
          const prompt = typeof msg.params?.prompt === 'string' ? msg.params.prompt.slice(0, 2_000) : ''
          if (prompt.length > 0) callbacksRef.current.onOpenAssistant?.(prompt)
          return
        }

        if (msg.method === 'clinmesh/readPlaybook') {
          const playbookId = typeof msg.params?.playbookId === 'string' ? msg.params.playbookId : ''
          if (playbookId.length > 0) callbacksRef.current.onReadPlaybook?.(playbookId)
          return
        }

        if (msg.method === 'ui/resize') {
          const nextH = Number(msg.params?.height)
          if (Number.isFinite(nextH)) {
            setHeightPx(Math.max(minHeightPx, Math.min(2_400, Math.round(nextH))))
          }
          return
        }

        if (msg.method === 'ui/error') {
          const errMsg = typeof msg.params?.message === 'string' ? msg.params.message : 'Sandbox runtime error'
          setRuntimeError(errMsg)
          callbacksRef.current.onRuntimeError?.(errMsg)
        }
      }
      offeredPort.start()
    }

    window.addEventListener('message', handleWindowMessage)

    // Live host theme sync into sandbox via SEP-1865 notification
    const observer = new MutationObserver(() => {
      const port = portRef.current
      if (!port) return
      const snap = readHostWidgetThemeSnapshot()
      port.postMessage({
        jsonrpc: '2.0',
        method: 'ui/theme-change',
        params: {
          themeMode: snap.dark ? 'dark' : 'light',
          themeVars: snap.vars,
        },
      })
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-theme-option-palette', 'style'],
    })

    return () => {
      window.removeEventListener('message', handleWindowMessage)
      observer.disconnect()
      portRef.current?.close()
      portRef.current = null
    }
  }, [appId, minHeightPx, nonce, srcDocWithNonce])

  if (!srcDocWithNonce) {
    return (
      <Alert variant="destructive">
        <AlertTriangleIcon aria-hidden="true" className="size-4" />
        <AlertTitle className="text-xs font-semibold">
          {locale === 'zh-CN' ? '沙箱 TSX 产物尚未编译' : 'Sandbox TSX bundle not compiled'}
        </AlertTitle>
        <AlertDescription className="text-xs">
          {locale === 'zh-CN'
            ? '请在 App Studio 中点击「esbuild 编译 TSX」通过安全扫描与构建后预览运行。'
            : 'Open App Studio and click Compile TSX to pass static security checks and generate the sandbox bundle.'}
        </AlertDescription>
      </Alert>
    )
  }

  return (
    <div className="overflow-hidden rounded-xl border bg-card" data-cm-sandbox-tsx-frame={appId}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs">
        <div className="flex items-center gap-2 font-medium text-foreground">
          <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-primary" />
          <span>{title}</span>
          <Badge className="h-4 px-1.5 font-mono text-[10px]" variant="outline">
            SEP-1865 App Bridge
          </Badge>
        </div>
        <span className="font-mono text-[10px] text-muted-foreground">
          {bridgeConnected
            ? (locale === 'zh-CN' ? '安全通道已握手 · 零 Cookie / 零外链' : 'Bridge connected · Zero Cookie / Zero Network')
            : (locale === 'zh-CN' ? '正在初始化隔离 React 19 沙箱…' : 'Initializing isolated React 19 sandbox…')}
        </span>
      </div>
      {runtimeError ? (
        <div className="border-b bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {runtimeError}
        </div>
      ) : null}
      <iframe
        className="block w-full border-0 bg-background"
        data-testid="sandbox-tsx-iframe"
        ref={iframeRef}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts"
        srcDoc={srcDocWithNonce}
        style={{ height: `${heightPx}px` }}
        title={title}
      />
    </div>
  )
}
