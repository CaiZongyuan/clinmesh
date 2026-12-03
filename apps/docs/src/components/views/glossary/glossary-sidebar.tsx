import BanIcon from 'kubai-icons-react/line/icons/ban'
import BoxesIcon from 'kubai-icons-react/line/icons/package'
import FolderIcon from 'kubai-icons-react/line/icons/folder'
import GitCompareArrowsIcon from 'kubai-icons-react/line/icons/git-compare-arrows'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import RotateCcwIcon from 'kubai-icons-react/line/icons/rotate-ccw'
import SearchIcon from 'kubai-icons-react/line/icons/search'
import XIcon from 'kubai-icons-react/line/icons/x'
import { Input } from '@clinmesh/ui/components/input'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { Switch } from '@clinmesh/ui/components/switch'
import { Tree, TreeGroup, TreeItem, TreeItemIndicator, TreeItemLabel } from '@clinmesh/ui/components/tree'
import type {
  GlossaryContextId,
  GlossaryProjection,
} from '../../../../scripts/extractors/extract-glossaries.ts'
import { CONTEXT_VISUALS, type GlossaryIndex } from './glossary-index.ts'

export type NavSelection =
  | { readonly kind: 'all' }
  | { readonly kind: 'context'; readonly contextId: GlossaryContextId }
  | { readonly kind: 'section'; readonly contextId: GlossaryContextId; readonly section: string }

function isContextId(value: string): value is GlossaryContextId {
  return value === 'clinical-his' || value === 'data-governance' || value === 'simulation' || value === 'system-agent'
}

export function parseNavValue(value: string | null): NavSelection {
  if (value === null || value === '' || value === 'all') return { kind: 'all' }
  const sepIdx = value.indexOf('::')
  if (sepIdx === -1) {
    return isContextId(value) ? { kind: 'context', contextId: value } : { kind: 'all' }
  }
  const ctx = value.slice(0, sepIdx)
  const section = value.slice(sepIdx + 2)
  return isContextId(ctx) ? { kind: 'section', contextId: ctx, section } : { kind: 'all' }
}

export function formatNavValue(sel: NavSelection): string {
  if (sel.kind === 'all') return 'all'
  if (sel.kind === 'context') return sel.contextId
  return `${sel.contextId}::${sel.section}`
}

export interface GlossarySidebarProps {
  readonly data: GlossaryProjection
  readonly index: GlossaryIndex
  readonly query: string
  readonly onQueryChange: (value: string) => void
  readonly nav: NavSelection
  readonly onNavChange: (nav: NavSelection) => void
  readonly onlyCrossContext: boolean
  readonly onOnlyCrossContextChange: (checked: boolean) => void
  readonly onlyConfusableAvoid: boolean
  readonly onOnlyConfusableAvoidChange: (checked: boolean) => void
  readonly onlyWithAvoid: boolean
  readonly onOnlyWithAvoidChange: (checked: boolean) => void
  readonly onlyOntology: boolean
  readonly onOnlyOntologyChange: (checked: boolean) => void
  readonly baseMatchedCount: number
  readonly baseMatchedIds: ReadonlySet<string>
  readonly hasActiveFilters: boolean
  readonly onResetFilters: () => void
}

export function GlossarySidebar({
  data,
  index,
  query,
  onQueryChange,
  nav,
  onNavChange,
  onlyCrossContext,
  onOnlyCrossContextChange,
  onlyConfusableAvoid,
  onOnlyConfusableAvoidChange,
  onlyWithAvoid,
  onOnlyWithAvoidChange,
  onlyOntology,
  onOnlyOntologyChange,
  baseMatchedCount,
  baseMatchedIds,
  hasActiveFilters,
  onResetFilters,
}: GlossarySidebarProps): React.JSX.Element {
  return (
    <>
      <div
        aria-label="词表搜索与筛选"
        className="flex flex-col gap-2.5 border-b border-border p-3"
        data-slot="glossary-filters"
      >
        <div className="relative">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-label="搜索术语、定义或反模式"
            className="pr-7 pl-8 text-xs"
            onChange={event => { onQueryChange(event.target.value) }}
            placeholder="搜术语、中文释义、Avoid 词..."
            value={query}
          />
          {query !== '' ? (
            <button
              aria-label="清空搜索"
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => { onQueryChange('') }}
              type="button"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
        </div>

        {/* 筛选开关组 */}
        <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/30 p-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 text-foreground" htmlFor="glossary-filter-cross">
              <NetworkIcon aria-hidden="true" className="size-3.5 text-warning" />
              <span>仅含跨上下文关联</span>
              <span className="font-mono text-[10px] text-muted-foreground">
                ({index.crossContextTermIds.size})
              </span>
            </label>
            <Switch
              aria-label="仅含跨上下文关联"
              checked={onlyCrossContext}
              id="glossary-filter-cross"
              onCheckedChange={onOnlyCrossContextChange}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <label
              className="flex cursor-pointer items-center gap-1.5 text-foreground"
              htmlFor="glossary-filter-confusable"
            >
              <GitCompareArrowsIcon aria-hidden="true" className="size-3.5 text-destructive" />
              <span>Avoid 含易混词条对</span>
              <span className="font-mono text-[10px] text-muted-foreground">
                ({index.confusableTermIds.size})
              </span>
            </label>
            <Switch
              aria-label="Avoid 含易混词条对"
              checked={onlyConfusableAvoid}
              id="glossary-filter-confusable"
              onCheckedChange={onOnlyConfusableAvoidChange}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 text-foreground" htmlFor="glossary-filter-avoid">
              <BanIcon aria-hidden="true" className="size-3.5 text-destructive/80" />
              <span>含 Avoid 警示</span>
              <span className="font-mono text-[10px] text-muted-foreground">
                ({data.stats.avoidTermCount})
              </span>
            </label>
            <Switch
              aria-label="含 Avoid 警示"
              checked={onlyWithAvoid}
              id="glossary-filter-avoid"
              onCheckedChange={onOnlyWithAvoidChange}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <label
              className="flex cursor-pointer items-center gap-1.5 text-foreground"
              htmlFor="glossary-filter-ontology"
            >
              <BoxesIcon aria-hidden="true" className="size-3.5 text-info" />
              <span>已映射业务本体</span>
              <span className="font-mono text-[10px] text-muted-foreground">
                ({data.stats.ontologyBoundCount})
              </span>
            </label>
            <Switch
              aria-label="已映射业务本体"
              checked={onlyOntology}
              id="glossary-filter-ontology"
              onCheckedChange={onOnlyOntologyChange}
            />
          </div>
        </div>
      </div>

      {/* 层次树导航 */}
      <ScrollArea className="min-h-0 flex-1 p-2">
        <div className="mb-1.5 flex items-center justify-between px-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            上下文与小节索引
          </span>
          {hasActiveFilters ? (
            <button
              aria-label="重置全部筛选"
              className="inline-flex items-center gap-1 text-[11px] text-info hover:underline"
              onClick={onResetFilters}
              type="button"
            >
              <RotateCcwIcon aria-hidden="true" className="size-3" />
              重置
            </button>
          ) : null}
        </div>

        <Tree
          aria-label="四上下文词汇表分类树"
          defaultExpanded={['clinical-his', 'data-governance', 'simulation', 'system-agent']}
          onValueChange={val => {
            if (typeof val === 'string') {
              onNavChange(parseNavValue(val))
            } else {
              onNavChange({ kind: 'all' })
            }
          }}
          value={formatNavValue(nav)}
        >
          <TreeItem value="all">
            <LayersIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <TreeItemLabel className="flex-1 font-medium">全部上下文</TreeItemLabel>
            <span className="font-mono text-[11px] text-muted-foreground">{baseMatchedCount}</span>
          </TreeItem>

          {data.contexts.map(ctx => {
            const vis = CONTEXT_VISUALS[ctx.id]
            const Icon = vis.Icon
            const ctxCount = ctx.sections.reduce(
              (sum, sec) => sum + sec.termIds.filter(tid => baseMatchedIds.has(tid)).length,
              0,
            )
            const isCtxSelected = nav.kind === 'context' && nav.contextId === ctx.id
            return (
              <TreeItem
                className="flex-col items-stretch gap-0.5 p-0 hover:bg-transparent data-[selected]:bg-transparent data-[selected]:text-foreground"
                key={ctx.id}
                value={ctx.id}
              >
                <TreeItemLabel
                  className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 font-medium transition-colors hover:bg-muted ${
                    isCtxSelected ? `${vis.bgSoftClass} ${vis.textClass}` : 'text-foreground'
                  }`}
                >
                  <TreeItemIndicator />
                  <Icon aria-hidden="true" className={`size-3.5 shrink-0 ${vis.textClass}`} />
                  <span className="flex-1 truncate">{ctx.nameZh}</span>
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{ctxCount}</span>
                </TreeItemLabel>
                <TreeGroup className="mt-0.5 ml-3.5 flex flex-col gap-0.5 border-l border-border/70 pl-2">
                  {ctx.sections.map(sec => {
                    const secCount = sec.termIds.filter(tid => baseMatchedIds.has(tid)).length
                    return (
                      <TreeItem className="py-1" key={`${ctx.id}::${sec.name}`} value={`${ctx.id}::${sec.name}`}>
                        <FolderIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                        <TreeItemLabel className="flex-1">{sec.name}</TreeItemLabel>
                        <span
                          className={`shrink-0 font-mono text-[10px] ${
                            secCount === 0 ? 'text-muted-foreground/40' : 'text-muted-foreground'
                          }`}
                        >
                          {secCount}
                        </span>
                      </TreeItem>
                    )
                  })}
                </TreeGroup>
              </TreeItem>
            )
          })}
        </Tree>
      </ScrollArea>
    </>
  )
}
