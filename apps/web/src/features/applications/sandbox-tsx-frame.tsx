import { uiOpenSpacePayloadSchema } from '@clinmesh/contracts/agent-sessions'
import {
  APP_BRIDGE_CHANNEL,
  APP_BRIDGE_PROTOCOL_VERSION,
  analyticalQueryDefinitionSchema,
  appPlatformAnalyticsRequestSchema,
  appPlatformComputeRequestSchema,
  appPlatformResearchRequestSchema,
  appPlatformRetrievalRequestSchema,
  type AppPlatformAvailability,
  type AppPlatformCapabilities,
} from '@clinmesh/contracts/applications'
import { isSafeOpenUiNavPath } from '@clinmesh/contracts/openui'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { AlertTriangleIcon, ShieldCheckIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { applySafeDeepLinkQuery, useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import { resolveSafeSpaceDestination } from '../../shell/ui-bridge-runner.ts'
import { readHostWidgetThemeSnapshot } from '../../shell/widget-runtime-protocol.ts'
import {
  ApplicationsApiError,
  executeAppPlatformAnalytics,
  executeAppPlatformCompute,
  executeAppPlatformResearch,
  executeAppPlatformRetrieval,
  runBatchAnalyticalQueries,
} from './applications-api.ts'

export interface SandboxTsxAppFrameProps {
  readonly appId: string
  readonly title: string
  readonly bundleHtml: string | null
  readonly minHeightPx?: number
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly locale: 'zh-CN' | 'en-US'
  readonly capabilities?: AppPlatformCapabilities | undefined
  readonly platformAvailability?: AppPlatformAvailability | undefined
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
  capabilities,
  platformAvailability,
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

  const contextRef = useRef({ workspaceId, epoch, roleCode, locale, appId, capabilities, platformAvailability })
  contextRef.current = { workspaceId, epoch, roleCode, locale, appId, capabilities, platformAvailability }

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

    const abortController = new AbortController()
    let inFlightCount = 0
    const MAX_IN_FLIGHT = 8

    const runBoundedRpc = async (
      replyOk: (result: unknown) => void,
      replyErr: (code: number, message: string) => void,
      task: () => Promise<unknown>,
    ) => {
      if (inFlightCount >= MAX_IN_FLIGHT) {
        replyErr(-32029, '应用桥接并发请求超过上限（8），请稍后重试。')
        return
      }
      inFlightCount += 1
      try {
        const result = await task()
        if (!abortController.signal.aborted) replyOk(result)
      } catch (error) {
        if (abortController.signal.aborted) return
        if (error instanceof ApplicationsApiError) {
          const rpcCode = error.status === 503 ? -32053 : error.status === 403 ? -32003 : -32001
          replyErr(rpcCode, error.message)
          return
        }
        replyErr(-32001, error instanceof Error ? error.message : String(error))
      } finally {
        inFlightCount -= 1
      }
    }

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
              capabilities: currentCtx.capabilities ?? null,
              platformAvailability: currentCtx.platformAvailability ?? null,
            },
          })
          return
        }

        if (msg.method === 'clinmesh/query') {
          await runBoundedRpc(replyOk, replyErr, async () => {
            const parsedQuery = analyticalQueryDefinitionSchema.parse(msg.params?.query)
            const includeProfile = Boolean(msg.params?.includeProfile)
            const batch = await runBatchAnalyticalQueries(
              { queries: [parsedQuery], includeProfile, appId },
              abortController.signal,
            )
            const result = batch.results[parsedQuery.id]
            if (!result) throw new Error('查询未返回结果')
            return result
          })
          return
        }

        if (msg.method === 'clinmesh/datasetQuery') {
          await runBoundedRpc(replyOk, replyErr, async () => {
            const caps = contextRef.current.capabilities
            if (caps && !caps.analytics.enabled) {
              throw new ApplicationsApiError('APP_CAPABILITY_DENIED', '该应用未声明 analytics 能力。', 403)
            }
            const parsed = appPlatformAnalyticsRequestSchema.parse({ operation: msg.params?.operation })
            return executeAppPlatformAnalytics(appId, parsed, abortController.signal)
          })
          return
        }

        if (msg.method === 'clinmesh/researchRead') {
          await runBoundedRpc(replyOk, replyErr, async () => {
            const caps = contextRef.current.capabilities
            if (caps && !caps.research.enabled) {
              throw new ApplicationsApiError('APP_CAPABILITY_DENIED', '该应用未声明 research 能力。', 403)
            }
            const parsed = appPlatformResearchRequestSchema.parse({ operation: msg.params?.operation })
            return executeAppPlatformResearch(appId, parsed, abortController.signal)
          })
          return
        }

        if (msg.method === 'clinmesh/retrievalSearch') {
          await runBoundedRpc(replyOk, replyErr, async () => {
            const caps = contextRef.current.capabilities
            if (caps && !caps.retrieval.enabled) {
              throw new ApplicationsApiError('APP_CAPABILITY_DENIED', '该应用未声明 retrieval 能力。', 403)
            }
            const parsed = appPlatformRetrievalRequestSchema.parse({ operation: msg.params?.operation })
            return executeAppPlatformRetrieval(appId, parsed, abortController.signal)
          })
          return
        }

        if (msg.method === 'clinmesh/computeRead') {
          await runBoundedRpc(replyOk, replyErr, async () => {
            const caps = contextRef.current.capabilities
            if (caps && !caps.compute.enabled) {
              throw new ApplicationsApiError('APP_CAPABILITY_DENIED', '该应用未声明 compute 能力。', 403)
            }
            const parsed = appPlatformComputeRequestSchema.parse({ operation: msg.params?.operation })
            return executeAppPlatformCompute(appId, parsed, abortController.signal)
          })
          return
        }

        if (msg.method === 'clinmesh/navigate') {
          const rawPath = typeof msg.params?.path === 'string' ? msg.params.path.trim() : ''
          if (!rawPath || !isSafeOpenUiNavPath(rawPath)) {
            replyErr(-32003, '目标导航路径不在 ClinMesh 站内安全白名单内。')
            return
          }
          const clean = applySafeDeepLinkQuery(rawPath)
          callbacksRef.current.onNavigateWorkspace?.(clean)
          replyOk({ navigated: true, path: clean })
          return
        }

        if (msg.method === 'clinmesh/openSpace') {
          const parsed = uiOpenSpacePayloadSchema.safeParse(msg.params ?? {})
          if (!parsed.success) {
            replyErr(-32003, '空间跳转参数不合法或包含未授权字段。')
            return
          }
          const dest = resolveSafeSpaceDestination(parsed.data, { clinicalHomePath: '/' })
          if (!dest.ok) {
            replyErr(-32003, dest.error)
            return
          }
          useSpaceNavigationStore.getState().applyOpenSpaceTargets({
            dataStudioTarget: parsed.data.dataStudioTarget,
            researchTarget: parsed.data.researchTarget,
            appsTarget: parsed.data.appsTarget,
          })
          const clean = applySafeDeepLinkQuery(dest.path)
          callbacksRef.current.onNavigateWorkspace?.(clean)
          replyOk({ navigated: true, space: dest.space, path: clean })
          return
        }

        if (msg.method === 'clinmesh/openAssistant') {
          const basePrompt = typeof msg.params?.prompt === 'string' ? msg.params.prompt.slice(0, 2_000) : ''
          const extraCtx = msg.params?.context !== undefined
            ? `\n\n[应用上下文参考] ${JSON.stringify(msg.params.context).slice(0, 800)}`
            : ''
          const fullPrompt = `${basePrompt}${extraCtx}`.trim()
          if (fullPrompt.length > 0) callbacksRef.current.onOpenAssistant?.(fullPrompt)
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
      abortController.abort()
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
