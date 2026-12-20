import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { CircleAlertIcon, RefreshCwIcon } from 'lucide-react'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { reloadOnce, reportSectionError } from './section-error.ts'
import { readWebPreferences } from './preferences.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from './workspace-i18n.ts'

interface RuntimeErrorBoundaryProps {
  children: ReactNode
  locale?: WorkspaceLocale | undefined
}

interface RuntimeErrorBoundaryState {
  failed: boolean
}

export class RuntimeErrorBoundary extends Component<
  RuntimeErrorBoundaryProps,
  RuntimeErrorBoundaryState
> {
  override state: RuntimeErrorBoundaryState = { failed: false }

  static getDerivedStateFromError(): RuntimeErrorBoundaryState {
    return { failed: true }
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children
    const locale = this.props.locale ?? readWebPreferences().locale
    const messages = getWorkspaceMessages(locale)
    return (
      <main className="flex min-h-[320px] items-center justify-center p-6" lang={locale}>
        <Alert className="max-w-xl" role="alert" variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{messages.runtimeErrorTitle}</AlertTitle>
          <AlertDescription>{messages.runtimeErrorDescription}</AlertDescription>
          <Button className="mt-4" onClick={() => this.setState({ failed: false })} type="button" variant="outline">
            <RefreshCwIcon aria-hidden="true" data-icon="inline-start" />
            {messages.retry}
          </Button>
        </Alert>
      </main>
    )
  }
}

export interface SectionErrorBoundaryProps {
  agentHidden?: boolean | undefined
  children: ReactNode
  className?: string | undefined
  description?: string | undefined
  locale?: WorkspaceLocale | undefined
  onDismiss?: (() => void) | undefined
  resetKey?: string | number | null | undefined
  sectionLabel?: string | undefined
  testId?: string | undefined
  variant?: 'inline' | 'panel' | 'silent' | undefined
}

interface SectionErrorBoundaryState {
  failed: boolean
  reload: boolean
}

/**
 * Local fault-isolation boundary for sub-panels, sidebars, widgets, viewers, and charts.
 * Contains render exceptions within the affected region so clinicians can keep reading and
 * editing the primary medical record without losing unsaved work.
 */
export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  override state: SectionErrorBoundaryState = { failed: false, reload: false }

  static getDerivedStateFromError(error: unknown): SectionErrorBoundaryState {
    return { failed: true, reload: error instanceof Error && Reflect.get(error, Symbol.for('clinmesh.missingChunk')) === true }
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    void reportSectionError(error, info.componentStack).catch(() => {
      // Reporting must never break fault isolation.
    })
    if (this.state.reload) reloadOnce()
  }

  override componentDidUpdate(prevProps: SectionErrorBoundaryProps): void {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false, reload: false })
    }
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children
    const variant = this.props.variant ?? 'inline'
    if (variant === 'silent') return null

    const locale = this.props.locale ?? readWebPreferences().locale
    const zh = locale === 'zh-CN'
    const messages = getWorkspaceMessages(locale)
    const title = this.props.sectionLabel
      ? (zh ? `${this.props.sectionLabel}发生渲染异常` : `${this.props.sectionLabel} ran into an error`)
      : messages.runtimeErrorTitle
    return (
      <div
        className={cn(
          variant === 'panel'
            ? 'flex h-full min-h-40 w-full items-center justify-center p-4'
            : 'my-2 w-full',
          this.props.className,
        )}
        data-agent-hidden={this.props.agentHidden ? '' : undefined}
        data-clinmesh-error-boundary={variant}
        data-testid={this.props.testId}
        lang={locale}
      >
        <Alert className={variant === 'panel' ? 'max-w-md' : 'w-full'} role="alert" variant="destructive">
          <CircleAlertIcon aria-hidden="true" />
          <AlertTitle>{title}</AlertTitle>
          <AlertDescription className="space-y-2 text-xs">
            {this.props.description && <p>{this.props.description}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => this.state.reload ? location.reload() : this.setState({ failed: false, reload: false })}
                size={variant === 'inline' ? 'xs' : 'sm'}
                type="button"
                variant="outline"
              >
                <RefreshCwIcon aria-hidden="true" data-icon="inline-start" />
                {messages.retry}
              </Button>
              {this.props.onDismiss ? (
                <Button
                  onClick={() => {
                    this.setState({ failed: false, reload: false })
                    this.props.onDismiss?.()
                  }}
                  size={variant === 'inline' ? 'xs' : 'sm'}
                  type="button"
                  variant="ghost"
                >
                  {zh ? '关闭' : 'Close'}
                </Button>
              ) : null}
            </div>
          </AlertDescription>
        </Alert>
      </div>
    )
  }
}
