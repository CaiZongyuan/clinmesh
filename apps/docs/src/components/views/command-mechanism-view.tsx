import { useEffect, useMemo, useState } from 'react'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import BookOpenTextIcon from 'kubai-icons-react/line/icons/book-open'
import Code2Icon from 'kubai-icons-react/line/icons/code'
import DatabaseIcon from 'kubai-icons-react/line/icons/database'
import GitForkIcon from 'kubai-icons-react/line/icons/git-fork'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import type {
  CommandMechanismProjection,
  MechanismSourceAnchor,
} from '../../../scripts/extractors/extract-mechanisms.ts'
import { readClientQueryParam } from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import type { PortalBuildMeta } from '../source-link.tsx'
import { ArchitectureDiagramPanel } from './mechanism/architecture-diagram-panel.tsx'
import { FailureMatrixPanel } from './mechanism/failure-matrix-panel.tsx'
import { SchemaTablesPanel } from './mechanism/schema-tables-panel.tsx'
import { SequenceDiagramsPanel } from './mechanism/sequence-diagrams-panel.tsx'
import { SourceMapPanel } from './mechanism/source-map-panel.tsx'

export type { CommandMechanismProjection }

type MechanismTabId = 'arch' | 'sequence' | 'schema' | 'failures' | 'source'

function isMechanismTabId(value: string | null): value is MechanismTabId {
  return (
    value === 'arch'
    || value === 'sequence'
    || value === 'schema'
    || value === 'failures'
    || value === 'source'
  )
}

export function CommandMechanismView({
  data,
  meta,
}: {
  readonly data: CommandMechanismProjection
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<MechanismTabId>('arch')

  useEffect(() => {
    const requestedTab = readClientQueryParam('tab')
    if (isMechanismTabId(requestedTab)) {
      setActiveTab(requestedTab)
    }
  }, [])

  const anchorById = useMemo(() => {
    const map = new Map<string, MechanismSourceAnchor>()
    for (const anchor of data.sourceAnchors) {
      map.set(anchor.id, anchor)
    }
    return map
  }, [data.sourceAnchors])

  return (
    <PortalShell
      allowExpand
      meta={meta}
      sourceLabel="fhir-and-commands.md"
      sourcePath="docs/architecture/fhir-and-commands.md"
      viewId="mechanism-command-pipeline"
    >
      <div className="space-y-4">
        {/* Direct links to the three authoritative architecture long-form specs */}
        <nav
          aria-label="受控 Command 机制三篇权威架构长文"
          className="grid grid-cols-1 gap-2.5 md:grid-cols-3"
        >
          {data.authoritativeDocs.map(doc => (
            <PortalLink
              className="group flex flex-col justify-between gap-1.5 rounded-xl border border-border bg-card p-3 transition-colors hover:border-info"
              key={doc.route}
              to={doc.route}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground group-hover:text-info">
                  <BookOpenTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                  <span>{doc.title}</span>
                </span>
                <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground group-hover:text-info" />
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{doc.summary}</p>
              <div className="font-mono text-[10px] text-muted-foreground">
                {doc.path} · {doc.lineCount} 行
              </div>
            </PortalLink>
          ))}
        </nav>

        {/* Compact quantitative overview strip */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-xl border border-border bg-card p-3">
            <div className="text-[11px] text-muted-foreground">实测核心持久表</div>
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <span className="font-mono text-xl font-semibold tabular-nums text-foreground">
                {data.stats.coreTableCount}
              </span>
              <span className="text-xs text-muted-foreground">张 STRICT SQLite 表</span>
            </div>
          </div>
          <div className="rounded-xl border border-border bg-card p-3">
            <div className="text-[11px] text-muted-foreground">失败分类总纲</div>
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <span className="font-mono text-xl font-semibold tabular-nums text-foreground">
                {data.stats.failureClassCount}
              </span>
              <span className="text-xs text-muted-foreground">类稳定错误语义</span>
            </div>
          </div>
          <div className="rounded-xl border border-border bg-card p-3">
            <div className="text-[11px] text-muted-foreground">源码精确锚点</div>
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <span className="font-mono text-xl font-semibold tabular-nums text-foreground">
                {data.stats.codeAnchorCount}
              </span>
              <span className="text-xs text-muted-foreground">处关键实现符号</span>
            </div>
          </div>
          <div className="rounded-xl border border-border bg-card p-3">
            <div className="text-[11px] text-muted-foreground">契约测试套件</div>
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <span className="font-mono text-xl font-semibold tabular-nums text-foreground">
                {data.stats.testAnchorCount}
              </span>
              <span className="text-xs text-muted-foreground">组核心验证测试</span>
            </div>
          </div>
        </div>

        {/* Five Orthogonal Developer Perspectives */}
        <Tabs
          onValueChange={next => {
            if (isMechanismTabId(next)) {
              setActiveTab(next)
            }
          }}
          value={activeTab}
        >
          <div className="overflow-x-auto pb-1">
            <TabsList aria-label="受控 Command 机制五维技术视角">
              <TabsTrigger value="arch">
                <LayersIcon aria-hidden="true" className="size-3.5" />
                <span>① 概念架构图</span>
              </TabsTrigger>
              <TabsTrigger value="sequence">
                <GitForkIcon aria-hidden="true" className="size-3.5" />
                <span>② 端到端时序图</span>
              </TabsTrigger>
              <TabsTrigger value="schema">
                <DatabaseIcon aria-hidden="true" className="size-3.5" />
                <span>③ 持久化表与字段 ({data.stats.coreTableCount})</span>
              </TabsTrigger>
              <TabsTrigger value="failures">
                <ShieldAlertIcon aria-hidden="true" className="size-3.5" />
                <span>④ 失败与恢复决策矩阵</span>
              </TabsTrigger>
              <TabsTrigger value="source">
                <Code2Icon aria-hidden="true" className="size-3.5" />
                <span>⑤ 源码与测试地图</span>
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent className="mt-4" value="arch">
            <ArchitectureDiagramPanel
              anchorById={anchorById}
              meta={meta}
              modules={data.conceptModules}
            />
          </TabsContent>

          <TabsContent className="mt-4" value="sequence">
            <SequenceDiagramsPanel
              anchorById={anchorById}
              meta={meta}
              sequences={data.sequenceDiagrams}
            />
          </TabsContent>

          <TabsContent className="mt-4" value="schema">
            <SchemaTablesPanel meta={meta} tables={data.tables} />
          </TabsContent>

          <TabsContent className="mt-4" value="failures">
            <FailureMatrixPanel rows={data.failureMatrix} />
          </TabsContent>

          <TabsContent className="mt-4" value="source">
            <SourceMapPanel anchors={data.sourceAnchors} meta={meta} />
          </TabsContent>
        </Tabs>
      </div>
    </PortalShell>
  )
}
