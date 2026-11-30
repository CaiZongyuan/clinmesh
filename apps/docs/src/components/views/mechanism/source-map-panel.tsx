import { useMemo } from 'react'
import Code2Icon from 'kubai-icons-react/line/icons/code'
import TestTube2Icon from 'kubai-icons-react/line/icons/test-tube'
import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import type {
  MechanismSourceAnchor,
  MechanismSourceLayer,
} from '../../../../scripts/extractors/extract-mechanisms.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'

const LAYER_ORDER: readonly MechanismSourceLayer[] = [
  'contracts',
  'http-identity',
  'command-core',
  'sqlite-storage',
  'outbox',
  'tests',
]

const LAYER_META: Record<
  MechanismSourceLayer,
  { readonly label: string; readonly badge: 'info' | 'success' | 'warning' | 'secondary' | 'outline' }
> = {
  contracts: { label: '契约目录层 (packages/contracts)', badge: 'info' },
  'http-identity': { label: 'HTTP 入口与身份门禁 (app.ts / identity)', badge: 'warning' },
  'command-core': { label: 'CommandExecutor 核心与业务命令', badge: 'success' },
  'sqlite-storage': { label: 'SQLite 存储、仓储与迁移', badge: 'secondary' },
  outbox: { label: '异步 Outbox 租约调度', badge: 'info' },
  tests: { label: '自动化测试验证 (apps/server/tests)', badge: 'outline' },
}

export function SourceMapPanel({
  anchors,
  meta,
}: {
  readonly anchors: readonly MechanismSourceAnchor[]
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const anchorsByLayer = useMemo(
    () => LAYER_ORDER.map(layer => ({
      layer,
      items: anchors.filter(anchor => anchor.layer === layer),
    })),
    [anchors],
  )

  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {anchorsByLayer.map(group => {
        const layerInfo = LAYER_META[group.layer]
        return (
          <Card key={group.layer}>
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="flex items-center gap-2 text-sm">
                  {group.layer === 'tests' ? (
                    <TestTube2Icon aria-hidden="true" className="size-4 text-success" />
                  ) : (
                    <Code2Icon aria-hidden="true" className="size-4 text-info" />
                  )}
                  <span>{layerInfo.label}</span>
                </CardTitle>
                <Badge variant={layerInfo.badge}>{group.items.length} 项</Badge>
              </div>
            </CardHeader>
            <CardContent className="space-y-2.5">
              {group.items.map(anchor => (
                <div className="rounded-lg border border-border bg-muted/25 p-3" key={anchor.id}>
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-xs font-semibold text-foreground">{anchor.label}</span>
                    <span className="font-mono text-[10px] text-muted-foreground">共 {anchor.totalLines} 行</span>
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-info">{anchor.symbol}</div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{anchor.responsibility}</p>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                    <SourceLink
                      anchor={`L${anchor.lineNumber}`}
                      label={`${anchor.path}#L${anchor.lineNumber}`}
                      meta={meta}
                      path={anchor.path}
                    />
                    <PortalLink
                      className="font-mono text-[10px] text-muted-foreground hover:text-info hover:underline"
                      to={anchor.docRoute}
                    >
                      {anchor.docRef}
                    </PortalLink>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        )
      })}
    </div>
  )
}
