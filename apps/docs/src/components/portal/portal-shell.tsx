import { useEffect, useState, type ReactNode } from 'react'
import ExpandIcon from 'kubai-icons-react/line/icons/expand'
import Minimize2Icon from 'kubai-icons-react/line/icons/minimize'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import { mountWebMcpBridge } from '@clinmesh/ui/lib/webmcp'
import { Button } from '@clinmesh/ui/components/button'
import { PORTAL_ROUTES } from '../../lib/portal-routes.ts'
import { SourceLink, type PortalBuildMeta } from '../source-link.tsx'
import { PortalLink } from './portal-link.tsx'

export interface PortalShellProps {
  readonly viewId: string
  readonly meta: PortalBuildMeta
  readonly sourcePath?: string
  readonly sourceLabel?: string
  /** Show a one-click full-width toggle for ultra-wide workbenches (e.g. Service Blueprint / Storybook). */
  readonly allowExpand?: boolean
  /** Optional extra action links shown in the compact top utility strip. */
  readonly actions?: ReactNode
  readonly children: ReactNode
}

/**
 * Shared frame for all interactive Projection Views in the ClinMesh Docs Portal.
 * Handles:
 *  - `.clinmesh-portal-stage` typography isolation from `.rp-doc`
 *  - Wide-content layout expansion (`.clinmesh-portal-wide` + optional full-width mode)
 *  - Browser-only WebMCP Agent-Ready bridge (`createAgent` + `registerTools`)
 *  - Commit-pinned provenance & jump link to the unified Entity Hub
 */
export function PortalShell({
  viewId,
  meta,
  sourcePath,
  sourceLabel,
  allowExpand = false,
  actions,
  children,
}: PortalShellProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)

  useEffect(() => mountWebMcpBridge(), [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.setAttribute('data-portal-wide', 'true')
    if (expanded) {
      document.documentElement.setAttribute('data-portal-expanded', 'true')
    } else {
      document.documentElement.removeAttribute('data-portal-expanded')
    }
    return () => {
      document.documentElement.removeAttribute('data-portal-wide')
      document.documentElement.removeAttribute('data-portal-expanded')
    }
  }, [expanded])

  return (
    <section
      aria-label={`ClinMesh 交互投影视图：${viewId}`}
      className="rp-not-doc clinmesh-portal-stage clinmesh-portal-wide mt-4 flex flex-col gap-4"
      data-portal-view={viewId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded bg-info/10 px-2 py-0.5 font-medium text-info">
            确定性投影 · 锁定提交 {meta.generatedAtRef}
          </span>
          {sourcePath !== undefined ? (
            <SourceLink label={sourceLabel ?? sourcePath} meta={meta} path={sourcePath} />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {actions}
          {viewId !== 'entity-hub' ? (
            <PortalLink
              className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
              to={PORTAL_ROUTES.entityHub}
            >
              <NetworkIcon aria-hidden="true" className="size-3.5" />
              实体枢纽与反链
            </PortalLink>
          ) : null}
          {allowExpand ? (
            <Button
              aria-label={expanded ? '恢复侧栏宽度' : '全宽展开视图'}
              aria-pressed={expanded}
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => { setExpanded(prev => !prev) }}
              size="sm"
              variant="outline"
            >
              {expanded ? (
                <>
                  <Minimize2Icon aria-hidden="true" className="size-3.5" />
                  恢复侧栏
                </>
              ) : (
                <>
                  <ExpandIcon aria-hidden="true" className="size-3.5" />
                  全宽展开
                </>
              )}
            </Button>
          ) : null}
        </div>
      </div>

      {children}
    </section>
  )
}
