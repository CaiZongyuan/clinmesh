import {
  isSupportedOpenUiLibraryVersion,
  OPENUI_LIBRARY_VERSION,
  type OpenUiLibraryVersion,
} from '@clinmesh/contracts/openui'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Renderer } from '@openuidev/react-lang'
import { AlertTriangleIcon } from 'lucide-react'
import { Component, type ErrorInfo, type ReactNode, useMemo } from 'react'
import { checkOpenUiClientGuard } from '../validator/openui-guard.ts'
import { PrevisitHidePromptContext, PrevisitIntakeActionContext, type PrevisitIntakeActionHandler } from './intake-context.ts'
import { getPatientOpenUiLibrary } from './patient-library.tsx'

export interface PatientOpenUiRendererProps {
  readonly program: string
  readonly libraryVersion?: string | undefined
  readonly isStreaming?: boolean | undefined
  readonly onIntakeAction?: PrevisitIntakeActionHandler | undefined
  readonly fallbackText?: string | undefined
  readonly hidePrompt?: boolean | undefined
}

const BLOCK_ALL_HOST_ACTIONS = (): void => {
  // Patient OpenUI renderer permanently locks native engine onAction to a no-op.
  // All controlled intake responses flow exclusively through PrevisitIntakeActionContext.
}

interface PatientBoundaryProps {
  readonly resetKey: string
  readonly fallbackText?: string | undefined
  readonly children: ReactNode
}

interface PatientBoundaryState {
  readonly failed: boolean
}

class PatientOpenUiErrorBoundary extends Component<PatientBoundaryProps, PatientBoundaryState> {
  override state: PatientBoundaryState = { failed: false }

  static getDerivedStateFromError(): PatientBoundaryState {
    return { failed: true }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Isolated failure: patient can still reply with text in the persistent composer.
  }

  override componentDidUpdate(prevProps: PatientBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.failed) {
      this.setState({ failed: false })
    }
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <Alert data-cm-openui-patient-state="fallback">
          <AlertTriangleIcon aria-hidden="true" className="size-4" />
          <AlertTitle className="text-xs font-semibold">请直接使用文字或快捷按钮回复</AlertTitle>
          <AlertDescription className="text-xs">
            {this.props.fallbackText ?? '交互卡片暂不可用，不影响您继续与预问诊助手对话。'}
          </AlertDescription>
        </Alert>
      )
    }
    return this.props.children
  }
}

export function PatientOpenUiRenderer({
  program,
  libraryVersion = OPENUI_LIBRARY_VERSION,
  isStreaming = false,
  onIntakeAction,
  fallbackText,
  hidePrompt = false,
}: PatientOpenUiRendererProps): React.JSX.Element {
  const effectiveVersion: OpenUiLibraryVersion = isSupportedOpenUiLibraryVersion(libraryVersion)
    ? libraryVersion
    : OPENUI_LIBRARY_VERSION
  const library = useMemo(() => getPatientOpenUiLibrary(effectiveVersion), [effectiveVersion])
  const guard = useMemo(
    () => checkOpenUiClientGuard(program, {
      mode: isStreaming ? 'partial' : 'final',
      libraryVersion,
      profile: 'patient-previsit',
    }),
    [isStreaming, libraryVersion, program],
  )

  if (!guard.ok) {
    return (
      <div data-cm-openui-patient-state="guard-rejected">
        {fallbackText ? (
          <p className="text-sm leading-relaxed text-foreground">{fallbackText}</p>
        ) : null}
      </div>
    )
  }

  return (
    <div data-cm-openui-patient-state={isStreaming ? 'streaming' : 'ready'}>
      <PrevisitHidePromptContext.Provider value={hidePrompt}>
        <PrevisitIntakeActionContext.Provider value={onIntakeAction}>
          <PatientOpenUiErrorBoundary fallbackText={fallbackText} resetKey={`${effectiveVersion}:${program.length}`}>
            <Renderer
              isStreaming={isStreaming}
              library={library}
              onAction={BLOCK_ALL_HOST_ACTIONS}
              publishObservability={false}
              response={program}
              toolProvider={null}
            />
          </PatientOpenUiErrorBoundary>
        </PrevisitIntakeActionContext.Provider>
      </PrevisitHidePromptContext.Provider>
    </div>
  )
}

export default PatientOpenUiRenderer
