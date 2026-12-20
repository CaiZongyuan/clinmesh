import type { ArtifactSource } from '@clinmesh/contracts/artifacts'
import {
  isSafeOpenUiNavPath,
  isSupportedOpenUiLibraryVersion,
  OPENUI_LIBRARY_VERSION,
  type OpenUiLibraryVersion,
} from '@clinmesh/contracts/openui'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Renderer, type OpenUIError } from '@openuidev/react-lang'
import { AlertTriangleIcon, SparklesIcon } from 'lucide-react'
import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react'
import {
  checkOpenUiClientGuard,
  extractOpenUiTextSummary,
  isSafeOpenUiAssistantPrompt,
} from '../validator/openui-guard.ts'
import { getClinMeshWebOpenUiLibrary, OpenUiHostActionContext } from './openui-library.tsx'

export interface OpenUiWidgetRendererProps {
  readonly sessionId: string
  readonly callId: string
  readonly title: string
  readonly program: string
  readonly libraryVersion?: string | undefined
  readonly sources: readonly ArtifactSource[]
  readonly isStreaming: boolean
  readonly zh: boolean
  readonly onRuntimeError?: ((message: string | null) => void) | undefined
  readonly onNavigate?: ((path: string) => void) | undefined
  readonly onAskAssistant?: ((prompt: string) => void) | undefined
}

const HARD_SECURITY_CODES = new Set([
  'unsupported-library-version',
  'program-bytes-exceeded',
  'statement-budget-exceeded',
  'ast-node-budget-exceeded',
  'ast-depth-budget-exceeded',
  'array-size-exceeded',
  'string-length-exceeded',
  'each-budget-exceeded',
  'nested-each-forbidden',
  'safe-action-budget-exceeded',
  'invalid-nav-path',
  'invalid-assistant-prompt',
  'forbidden-markdown-fence',
  'forbidden-framing-marker',
  'forbidden-call',
  'forbidden-runtime-ref',
  'forbidden-action-object',
  'forbidden-member-access',
  'forbidden-uri-scheme',
  'forbidden-data-html',
  'forbidden-html-tag',
  'forbidden-inline-handler',
  'forbidden-external-url',
  'unknown-component',
  'invalid-root-component',
  'disallowed-function',
  'non-finite-number',
])

const BLOCK_ALL_HOST_ACTIONS = (): void => {
  // Defense-in-depth: read-only OpenUI widgets never invoke OpenUI engine host actions, URLs, or HIS writes.
}

interface BoundaryProps {
  readonly resetKey: string
  readonly zh: boolean
  readonly onError: (message: string) => void
  readonly children: ReactNode
}

interface BoundaryState {
  readonly errorMessage: string | null
}

export class OpenUiErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { errorMessage: null }

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { errorMessage: error.message || 'Intelligence UI render exception' }
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    this.props.onError(error.message || 'Intelligence UI render exception')
  }

  override componentDidUpdate(prevProps: BoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.errorMessage !== null) {
      this.setState({ errorMessage: null })
    }
  }

  override render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return (
        <div className="p-3" data-cm-openui-state="render-error">
          <Alert variant="destructive">
            <AlertTriangleIcon aria-hidden="true" className="size-4" />
            <AlertTitle className="text-xs font-semibold">
              {this.props.zh ? '智能视图渲染异常（已安全隔离）' : 'Intelligence UI render error (isolated)'}
            </AlertTitle>
            <AlertDescription className="text-xs">
              {this.state.errorMessage}
            </AlertDescription>
          </Alert>
        </div>
      )
    }
    return this.props.children
  }
}

export function OpenUiWidgetRenderer({
  sessionId,
  callId,
  title,
  program,
  libraryVersion = OPENUI_LIBRARY_VERSION,
  sources,
  isStreaming,
  zh,
  onRuntimeError,
  onNavigate,
  onAskAssistant,
}: OpenUiWidgetRendererProps): React.JSX.Element {
  const effectiveVersion: OpenUiLibraryVersion = isSupportedOpenUiLibraryVersion(libraryVersion)
    ? libraryVersion
    : OPENUI_LIBRARY_VERSION
  const library = useMemo(() => getClinMeshWebOpenUiLibrary(effectiveVersion), [effectiveVersion])
  const lastValidProgramRef = useRef<string>('')
  const instanceKey = `${sessionId}:${callId}`

  const prevInstanceKeyRef = useRef(instanceKey)
  if (prevInstanceKeyRef.current !== instanceKey) {
    prevInstanceKeyRef.current = instanceKey
    lastValidProgramRef.current = ''
  }

  const guard = useMemo(
    () => checkOpenUiClientGuard(program, {
      mode: isStreaming ? 'partial' : 'final',
      libraryVersion,
      profile: 'clinical',
    }),
    [isStreaming, libraryVersion, program],
  )

  const hasHardViolation = useMemo(
    () => guard.issues.some(issue => HARD_SECURITY_CODES.has(issue.code)),
    [guard.issues],
  )

  if (guard.ok && program.trim().length > 0) {
    lastValidProgramRef.current = program
  }

  const blockingErrorMessage = useMemo(() => {
    if (guard.unsupportedVersion) {
      return guard.issues[0]?.message
        ?? (zh ? `不支持的智能视图组件库版本 "${libraryVersion}"。` : `Unsupported Intelligence UI library version "${libraryVersion}".`)
    }
    if (hasHardViolation) {
      return guard.issues.slice(0, 2).map(item => item.message).join(' ')
    }
    if (!isStreaming && !guard.ok) {
      return guard.issues.slice(0, 2).map(item => item.message).join(' ')
    }
    return null
  }, [guard.issues, guard.ok, guard.unsupportedVersion, hasHardViolation, isStreaming, libraryVersion, zh])

  useEffect(() => {
    if (blockingErrorMessage !== null) {
      onRuntimeError?.(blockingErrorMessage)
    } else if (guard.ok) {
      onRuntimeError?.(null)
    }
  }, [blockingErrorMessage, guard.ok, instanceKey, onRuntimeError, program])

  const handleRendererErrors = useCallback((errors: OpenUIError[]) => {
    if (isStreaming) return
    const fatal = errors.filter(err => err.severity !== 'warning')
    if (fatal.length === 0) {
      onRuntimeError?.(null)
      return
    }
    const summary = fatal.slice(0, 2).map(err => err.message).join(' ')
    onRuntimeError?.(summary.length > 0 ? summary : null)
  }, [isStreaming, onRuntimeError])

  const handleBoundaryError = useCallback((msg: string) => {
    onRuntimeError?.(msg)
  }, [onRuntimeError])

  const hostActions = useMemo(() => ({
    onNavigate: onNavigate
      ? (path: string) => {
          if (isSafeOpenUiNavPath(path)) {
            onNavigate(path)
          }
        }
      : undefined,
    onAskAssistant: onAskAssistant
      ? (prompt: string) => {
          if (isSafeOpenUiAssistantPrompt(prompt)) {
            onAskAssistant(prompt)
          }
        }
      : undefined,
  }), [onAskAssistant, onNavigate])

  // Unsupported libraryVersion: downgrade safely to plain-text structured summary
  if (guard.unsupportedVersion) {
    const fallbackSummary = extractOpenUiTextSummary(program, title, sources, zh)
    return (
      <div className="space-y-2.5 p-3" data-cm-openui-state="unsupported-version">
        <Alert className="border-warning/40 bg-warning/10 text-foreground">
          <AlertTriangleIcon aria-hidden="true" className="size-4 text-warning" />
          <AlertTitle className="text-xs font-semibold">
            {zh
              ? `不兼容的智能视图组件库版本（${libraryVersion}）`
              : `Unsupported Intelligence UI library version (${libraryVersion})`}
          </AlertTitle>
          <AlertDescription className="text-xs">
            {zh
              ? '当前客户端不支持该历史或未来版本的组件定义，已自动降级为只读结构化摘要；可点击下方“让助手修复”重新生成。'
              : 'This client does not support that component library version; showing safe plain-text summary instead.'}
          </AlertDescription>
        </Alert>
        <pre className="max-h-56 overflow-auto rounded-md border border-border bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-foreground">
          {fallbackSummary}
        </pre>
      </div>
    )
  }

  // Hard security / budget / final validation failure: fail closed
  if (blockingErrorMessage !== null) {
    return (
      <div className="p-3" data-cm-openui-state="guard-rejected">
        <Alert variant="destructive">
          <AlertTriangleIcon aria-hidden="true" className="size-4" />
          <AlertTitle className="text-xs font-semibold">
            {zh ? '智能视图安全与白名单校验未通过（已拦截渲染）' : 'Intelligence UI validation blocked (fail-closed)'}
          </AlertTitle>
          <AlertDescription className="text-xs leading-relaxed">
            {blockingErrorMessage}
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  const effectiveProgram = guard.ok ? program : lastValidProgramRef.current
  if (effectiveProgram.trim().length === 0) {
    return (
      <div className="flex items-center gap-2 px-3 py-6 text-xs text-muted-foreground" data-cm-openui-state="streaming-empty">
        <SparklesIcon aria-hidden="true" className="size-3.5 animate-pulse text-primary" />
        <span>{zh ? '正在流式构建智能视图…' : 'Streaming Intelligence UI…'}</span>
      </div>
    )
  }

  return (
    <div
      className="@container p-3"
      data-cm-openui-library={libraryVersion}
      data-cm-openui-root={instanceKey}
      data-cm-openui-state={isStreaming ? 'streaming' : 'ready'}
    >
      <OpenUiHostActionContext.Provider value={hostActions}>
        <OpenUiErrorBoundary onError={handleBoundaryError} resetKey={`${instanceKey}:${effectiveProgram.length}`} zh={zh}>
          <Renderer
            isStreaming={isStreaming}
            key={instanceKey}
            library={library}
            onAction={BLOCK_ALL_HOST_ACTIONS}
            onError={handleRendererErrors}
            publishObservability={false}
            response={effectiveProgram}
            toolProvider={null}
          />
        </OpenUiErrorBoundary>
      </OpenUiHostActionContext.Provider>
    </div>
  )
}

export default OpenUiWidgetRenderer
