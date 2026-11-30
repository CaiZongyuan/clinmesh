import { useCallback, useEffect, useMemo, useState } from 'react'
import FolderIcon from 'kubai-icons-react/line/icons/folder'
import FolderOpenIcon from 'kubai-icons-react/line/icons/folder-open'
import SearchIcon from 'kubai-icons-react/line/icons/search'
import ShieldBanIcon from 'kubai-icons-react/line/icons/shield-x'
import XIcon from 'kubai-icons-react/line/icons/x'
import { Badge } from '@clinmesh/ui/components/badge'
import { Input } from '@clinmesh/ui/components/input'
import { Resizable, ResizableHandle, ResizablePanel } from '@clinmesh/ui/components/resizable'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import {
  Tree,
  TreeGroup,
  TreeItem,
  TreeItemIndicator,
  TreeItemLabel,
  type TreeItemData,
} from '@clinmesh/ui/components/tree'
import {
  readClientQueryParam,
  writeClientQueryParam,
} from '../../lib/portal-routes.ts'
import type { PortalBuildMeta } from '../source-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import type {
  OperationCatalogEntry,
  OperationRisk,
  OperationRoleLabelEntry,
  OperationsProjection,
} from '../../../scripts/extractors/extract-operations.ts'
import { OperationDetailPanel } from './operations/operation-detail-panel.tsx'
import {
  buildFacetedTreeBranches,
  shortHttpMethod,
} from './operations/operation-helpers.ts'

const DEFAULT_OP_ID = 'payment.multi-charge.confirm'

const RISK_FILTERS: readonly {
  readonly key: 'all' | OperationRisk
  readonly label: string
  readonly ariaLabel: string
}[] = [
  { key: 'all', label: '全部', ariaLabel: '筛选全部风险等级' },
  { key: 'read', label: '只读', ariaLabel: '仅显示只读操作' },
  { key: 'write', label: '写', ariaLabel: '仅显示常规写操作' },
  { key: 'high-risk-write', label: '高危', ariaLabel: '仅显示高危写操作' },
]

export interface OperationsReferenceProps {
  readonly data: OperationsProjection
  readonly meta: PortalBuildMeta
}

export function OperationsReference({ data, meta }: OperationsReferenceProps): React.JSX.Element {
  const initialOp = useMemo(
    () => data.operations.find(op => op.id === DEFAULT_OP_ID) ?? data.operations[0],
    [data.operations],
  )

  const [search, setSearch] = useState('')
  const [riskFilter, setRiskFilter] = useState<'all' | OperationRisk>('all')
  const [selectedOpId, setSelectedOpId] = useState<string>(initialOp?.id ?? '')
  const [expanded, setExpanded] = useState<string[]>(() => {
    if (initialOp === undefined) return []
    return [
      `skill:${initialOp.skill}`,
      `res:${initialOp.skill}:${initialOp.resource}`,
    ]
  })

  const opById = useMemo(
    () => new Map<string, OperationCatalogEntry>(data.operations.map(op => [op.id, op])),
    [data.operations],
  )
  const roleByCode = useMemo(
    () => new Map<string, OperationRoleLabelEntry>(data.roles.map(role => [role.code, role])),
    [data.roles],
  )

  useEffect(() => {
    const syncFromQuery = () => {
      const param = readClientQueryParam('op')?.trim()
      if (param === undefined || param === '') return
      const matched = opById.get(param)
      if (matched === undefined) return
      setSelectedOpId(matched.id)
      setExpanded((prev) => {
        const next = new Set(prev)
        next.add(`skill:${matched.skill}`)
        next.add(`res:${matched.skill}:${matched.resource}`)
        return [...next]
      })
    }
    syncFromQuery()
    window.addEventListener('popstate', syncFromQuery)
    return () => {
      window.removeEventListener('popstate', syncFromQuery)
    }
  }, [opById])

  const filteredOps = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return data.operations.filter((op) => {
      if (riskFilter !== 'all' && op.risk !== riskFilter) return false
      if (needle.length > 0) {
        const hay = `${op.id} ${op.summary} ${op.path} ${op.cliCommand} ${op.resource} ${op.skill} ${op.domainLabel} ${op.handlerOwner}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [data.operations, riskFilter, search])

  const branches = useMemo(
    () => buildFacetedTreeBranches(filteredOps, data.domains),
    [filteredOps, data.domains],
  )

  const treeItems = useMemo<TreeItemData[]>(() => {
    return branches.map(sb => ({
      value: sb.key,
      label: sb.label,
      children: sb.resources.map(rb => ({
        value: rb.key,
        label: rb.resource,
        children: rb.ops.map(op => ({
          value: `op:${op.id}`,
          label: op.id,
        })),
      })),
    }))
  }, [branches])

  const allBranchKeys = useMemo(() => {
    const keys: string[] = []
    for (const sb of branches) {
      keys.push(sb.key)
      for (const rb of sb.resources) keys.push(rb.key)
    }
    return keys
  }, [branches])

  const effectiveExpanded = search.trim().length > 0 ? allBranchKeys : expanded
  const activeOp = opById.get(selectedOpId) ?? filteredOps[0] ?? data.operations[0]

  const siblings = useMemo(() => {
    if (activeOp === undefined) return []
    return data.operations
      .filter(op => op.resource === activeOp.resource && op.skill === activeOp.skill)
      .sort((a, b) => a.id.localeCompare(b.id))
  }, [activeOp, data.operations])

  const selectOp = useCallback((op: OperationCatalogEntry) => {
    setSelectedOpId(op.id)
    setExpanded((prev) => {
      const next = new Set(prev)
      next.add(`skill:${op.skill}`)
      next.add(`res:${op.skill}:${op.resource}`)
      return [...next]
    })
    writeClientQueryParam('op', op.id)
  }, [])

  const handleTreeValueChange = useCallback((val: string | string[] | null) => {
    if (typeof val === 'string' && val.startsWith('op:')) {
      const matched = opById.get(val.slice(3))
      if (matched !== undefined) selectOp(matched)
    }
  }, [opById, selectOp])

  return (
    <PortalShell
      viewId="operations-reference"
      meta={meta}
      sourcePath="packages/contracts/src/his-operations.ts"
      sourceLabel="his-operations.ts"
      allowExpand
    >
      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-2xs">
        <Resizable orientation="horizontal" className="h-[820px]">
          <ResizablePanel
            id="ops-tree-pane"
            defaultSize={27}
            minSize={20}
            maxSize={44}
            className="flex h-full flex-col bg-muted/20"
          >
            <div className="space-y-2 border-b border-border p-3">
              <div className="relative">
                <SearchIcon
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  aria-label="过滤操作树"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder={`筛选 ${data.totalOperations} 项操作、路径或资源…`}
                  className="h-8 bg-card pr-7 pl-8 text-xs"
                />
                {search.length > 0 ? (
                  <button
                    type="button"
                    aria-label="清空树过滤"
                    onClick={() => setSearch('')}
                    className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <XIcon className="size-3" aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              <div className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-1" role="group" aria-label="按风险等级筛选">
                  {RISK_FILTERS.map(filter => (
                    <button
                      key={filter.key}
                      type="button"
                      aria-label={filter.ariaLabel}
                      aria-pressed={riskFilter === filter.key}
                      onClick={() => setRiskFilter(filter.key)}
                      className={`cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        riskFilter === filter.key
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-muted text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {filter.label}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <button
                    type="button"
                    aria-label="展开全部分面树"
                    onClick={() => setExpanded(allBranchKeys)}
                    className="cursor-pointer hover:text-foreground"
                  >
                    展开
                  </button>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    aria-label="收起全部分面树"
                    onClick={() => setExpanded([])}
                    className="cursor-pointer hover:text-foreground"
                  >
                    收起
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>业务域 → 资源前缀 → Operation</span>
                <span className="tabular-nums">
                  {filteredOps.length} / {data.totalOperations}
                </span>
              </div>
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="p-2">
                {branches.length === 0 ? (
                  <p className="px-2 py-8 text-center text-xs text-muted-foreground">无匹配操作</p>
                ) : (
                  <Tree
                    aria-label="Operation 分面目录树"
                    items={treeItems}
                    expanded={effectiveExpanded}
                    onExpandedChange={setExpanded}
                    value={activeOp !== undefined ? `op:${activeOp.id}` : null}
                    onValueChange={handleTreeValueChange}
                    className="gap-1"
                  >
                    {branches.map(sb => (
                      <TreeItem
                        key={sb.key}
                        value={sb.key}
                        branch
                        className="flex-col items-stretch gap-0 p-0 hover:bg-transparent data-[selected]:bg-transparent"
                      >
                        <TreeItemLabel className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-semibold text-foreground hover:bg-muted/80">
                          {state => (
                            <>
                              <TreeItemIndicator />
                              {state.expanded
                                ? <FolderOpenIcon className="size-3.5 shrink-0 text-info" aria-hidden="true" />
                                : <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                              <span className="min-w-0 flex-1 truncate">{sb.label}</span>
                              {sb.confirmCount > 0 ? (
                                <>
                                  {' '}
                                  <span
                                    title={`含 ${sb.confirmCount} 项需人工确认操作`}
                                    className="rounded bg-destructive/10 px-1 font-mono text-[10px] tabular-nums text-destructive"
                                  >
                                    {sb.confirmCount}!
                                  </span>
                                </>
                              ) : null}
                              {' '}
                              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                                {sb.total}
                              </span>
                            </>
                          )}
                        </TreeItemLabel>
                        <TreeGroup className="ml-3 border-l border-border/70 pl-1.5">
                          {sb.resources.map(rb => (
                            <TreeItem
                              key={rb.key}
                              value={rb.key}
                              branch
                              className="flex-col items-stretch gap-0 p-0 hover:bg-transparent data-[selected]:bg-transparent"
                            >
                              <TreeItemLabel className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground">
                                <TreeItemIndicator />
                                <code className="min-w-0 flex-1 truncate font-mono">{rb.resource}</code>
                                {' '}
                                <span className="font-mono text-[10px] tabular-nums text-muted-foreground/80">
                                  {rb.ops.length}
                                </span>
                              </TreeItemLabel>
                              <TreeGroup className="ml-2.5 border-l border-border/60 pl-1.5">
                                {rb.ops.map((op) => {
                                  const methodTag = shortHttpMethod(op.method)
                                  const tail = op.id.startsWith(`${rb.resource}.`)
                                    ? op.id.slice(rb.resource.length + 1)
                                    : op.id
                                  return (
                                    <TreeItem
                                      key={op.id}
                                      value={`op:${op.id}`}
                                      className="flex-col items-stretch gap-0 p-0 hover:bg-transparent data-[selected]:bg-transparent"
                                    >
                                      <TreeItemLabel
                                        onClick={() => selectOp(op)}
                                        className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11px] hover:bg-muted/70 group-data-[selected]/tree-item:bg-accent group-data-[selected]/tree-item:font-semibold group-data-[selected]/tree-item:text-accent-foreground"
                                      >
                                        <span className={`w-7 shrink-0 font-mono text-[9px] font-bold ${methodTag.tone}`}>
                                          {methodTag.text}
                                        </span>
                                        {' '}
                                        <code className="min-w-0 flex-1 truncate font-mono">{tail}</code>
                                        {op.agentTier === 'confirm' ? (
                                          <span
                                            title="需人工确认"
                                            className="size-1.5 shrink-0 rounded-full bg-destructive"
                                          />
                                        ) : null}
                                      </TreeItemLabel>
                                    </TreeItem>
                                  )
                                })}
                              </TreeGroup>
                            </TreeItem>
                          ))}
                        </TreeGroup>
                      </TreeItem>
                    ))}
                  </Tree>
                )}
              </div>
            </ScrollArea>
          </ResizablePanel>

          <ResizableHandle aria-label="调整左侧目录树宽度" />

          <ResizablePanel id="ops-doc-pane" defaultSize={73} minSize={52} className="h-full bg-card">
            {activeOp !== undefined ? (
              <OperationDetailPanel
                op={activeOp}
                sources={data.sources}
                roleByCode={roleByCode}
                siblings={siblings}
                meta={meta}
                onSelectOp={selectOp}
              />
            ) : (
              <div className="flex h-full items-center justify-center p-12 text-sm text-muted-foreground">
                请从左侧目录树选择一个 Operation 查看参考文档
              </div>
            )}
          </ResizablePanel>
        </Resizable>
      </div>

      {data.excludedRoutes.length > 0 ? (
        <details className="rounded-xl border border-border bg-muted/20 px-4 py-3 text-xs">
          <summary className="flex cursor-pointer items-center justify-between gap-2 font-semibold text-foreground">
            <span className="inline-flex items-center gap-1.5">
              <ShieldBanIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
              显式排除于 CLI / Agent Grant 的受限 HIS 路由（{data.excludedRoutes.length} 项）
            </span>
            <span className="font-normal text-muted-foreground">点击展开审计清单</span>
          </summary>
          <div className="mt-3 space-y-2 border-t border-border pt-3">
            {data.excludedRoutes.map(route => (
              <div
                key={`${route.method}:${route.path}`}
                className="flex flex-col gap-1 rounded-lg border border-border/70 bg-card px-3 py-2 sm:flex-row sm:items-baseline sm:gap-3"
              >
                <div className="flex shrink-0 items-center gap-2">
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {route.method}
                  </Badge>
                  <code className="break-all font-mono text-[11px] text-foreground">{route.path}</code>
                </div>
                <p className="text-muted-foreground">{route.reason}</p>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </PortalShell>
  )
}
