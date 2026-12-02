import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ArrowLeftIcon from 'kubai-icons-react/line/icons/arrow-left'
import BookOpenTextIcon from 'kubai-icons-react/line/icons/book-open'
import FileSearchIcon from 'kubai-icons-react/line/icons/file-search'
import XIcon from 'kubai-icons-react/line/icons/x'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@clinmesh/ui/components/empty'
import { Resizable, ResizableHandle, ResizablePanel } from '@clinmesh/ui/components/resizable'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Separator } from '@clinmesh/ui/components/separator'
import type {
  GlossaryContextId,
  GlossaryProjection,
  GlossaryTermRecord,
} from '../../../scripts/extractors/extract-glossaries.ts'
import { readClientQueryParam, writeClientQueryParam } from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import { SourceLink, type PortalBuildMeta } from '../source-link.tsx'
import { CONTEXT_VISUALS, resolveTermParam, useGlossaryIndex } from './glossary/glossary-index.ts'
import { GlossarySidebar, type NavSelection } from './glossary/glossary-sidebar.tsx'
import { GlossaryTermCard } from './glossary/term-card.tsx'

type SortMode = 'order' | 'hits' | 'degree'

export interface GlossaryDirectoryProps {
  readonly data: GlossaryProjection
  readonly meta: PortalBuildMeta
}

export function GlossaryDirectory({ data, meta }: GlossaryDirectoryProps): React.JSX.Element {
  const index = useGlossaryIndex(data)
  const [query, setQuery] = useState('')
  const [nav, setNav] = useState<NavSelection>({ kind: 'all' })
  const [onlyCrossContext, setOnlyCrossContext] = useState(false)
  const [onlyConfusableAvoid, setOnlyConfusableAvoid] = useState(false)
  const [onlyWithAvoid, setOnlyWithAvoid] = useState(false)
  const [onlyOntology, setOnlyOntology] = useState(false)
  const [sortMode, setSortMode] = useState<SortMode>('order')

  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [historyStack, setHistoryStack] = useState<string[]>([])
  const [jumpNotice, setJumpNotice] = useState<string | null>(null)
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map())

  const registerCardRef = useCallback((termId: string, element: HTMLElement | null) => {
    if (element !== null) {
      cardRefs.current.set(termId, element)
    } else {
      cardRefs.current.delete(termId)
    }
  }, [])

  // Honor `?term=` URL deep link on client mount (SSR-safe)
  useEffect(() => {
    const rawTerm = readClientQueryParam('term')
    const matched = resolveTermParam(data, rawTerm)
    if (matched === undefined) return
    setNav({ kind: 'all' })
    setHighlightedId(matched.id)
    setJumpNotice(
      `已通过深链定位至「${matched.term}」（${CONTEXT_VISUALS[matched.context].nameZh} · ${matched.section}）`,
    )
  }, [data])

  const termMatchesBaseFilters = useCallback(
    (term: GlossaryTermRecord): boolean => {
      if (onlyCrossContext && !index.crossContextTermIds.has(term.id)) return false
      if (onlyConfusableAvoid && !index.confusableTermIds.has(term.id)) return false
      if (onlyWithAvoid && term.avoid.length === 0) return false
      if (onlyOntology && term.ontology === undefined) return false

      const q = query.trim().toLowerCase()
      if (q !== '') {
        const inTerm = term.term.toLowerCase().includes(q)
        const inDef = term.definition.toLowerCase().includes(q)
        const inSection = term.section.toLowerCase().includes(q)
        const inAvoid = term.avoid.some(item => item.text.toLowerCase().includes(q))
        const inOntology =
          term.ontology !== undefined
          && (term.ontology.name.toLowerCase().includes(q) || term.ontology.alias.toLowerCase().includes(q))
        if (!inTerm && !inDef && !inSection && !inAvoid && !inOntology) return false
      }
      return true
    },
    [
      index.confusableTermIds,
      index.crossContextTermIds,
      onlyConfusableAvoid,
      onlyCrossContext,
      onlyOntology,
      onlyWithAvoid,
      query,
    ],
  )

  // Terms after search + attribute toggles (used for tree counts)
  const baseMatchedTerms = useMemo(
    () => data.terms.filter(termMatchesBaseFilters),
    [data.terms, termMatchesBaseFilters],
  )

  const baseMatchedIds = useMemo(() => new Set(baseMatchedTerms.map(t => t.id)), [baseMatchedTerms])

  // Terms after tree scope selection + sorting
  const visibleTerms = useMemo(() => {
    const scoped = baseMatchedTerms.filter(term => {
      if (nav.kind === 'context') return term.context === nav.contextId
      if (nav.kind === 'section') return term.context === nav.contextId && term.section === nav.section
      return true
    })

    if (sortMode === 'order') return scoped
    return [...scoped].sort((a, b) => {
      if (sortMode === 'hits') return b.totalHits - a.totalHits || a.term.localeCompare(b.term)
      const degA = index.allEdgesById.get(a.id)?.length ?? 0
      const degB = index.allEdgesById.get(b.id)?.length ?? 0
      return degB - degA || b.totalHits - a.totalHits || a.term.localeCompare(b.term)
    })
  }, [baseMatchedTerms, index.allEdgesById, nav, sortMode])

  // Group visible terms by context + section when viewing in original glossary order
  const groupedSections = useMemo(() => {
    if (sortMode !== 'order') {
      return [
        {
          key: 'sorted',
          contextId: null as GlossaryContextId | null,
          section: null as string | null,
          terms: visibleTerms,
        },
      ]
    }
    const groups: { key: string; contextId: GlossaryContextId; section: string; terms: GlossaryTermRecord[] }[] = []
    const map = new Map<
      string,
      { key: string; contextId: GlossaryContextId; section: string; terms: GlossaryTermRecord[] }
    >()
    for (const term of visibleTerms) {
      const key = `${term.context}::${term.section}`
      let group = map.get(key)
      if (group === undefined) {
        group = { key, contextId: term.context, section: term.section, terms: [] }
        map.set(key, group)
        groups.push(group)
      }
      group.terms.push(term)
    }
    return groups
  }, [sortMode, visibleTerms])

  const filterSnapshotRef = useRef({
    nav,
    onlyCrossContext,
    onlyConfusableAvoid,
    onlyWithAvoid,
    onlyOntology,
    query,
    visibleTerms,
  })
  filterSnapshotRef.current = {
    nav,
    onlyCrossContext,
    onlyConfusableAvoid,
    onlyWithAvoid,
    onlyOntology,
    query,
    visibleTerms,
  }

  const jumpToTerm = useCallback(
    (targetId: string, pushFromId?: string) => {
      const target = index.termById.get(targetId)
      if (target === undefined) return

      if (pushFromId !== undefined && pushFromId !== targetId) {
        setHistoryStack(prev => [...prev.slice(-7), pushFromId])
      }

      const snap = filterSnapshotRef.current
      const currentlyVisible = snap.visibleTerms.some(t => t.id === targetId)
      if (!currentlyVisible) {
        let relaxed = false
        if (snap.nav.kind === 'context' && snap.nav.contextId !== target.context) {
          setNav({ kind: 'context', contextId: target.context })
          relaxed = true
        } else if (
          snap.nav.kind === 'section'
          && (snap.nav.contextId !== target.context || snap.nav.section !== target.section)
        ) {
          setNav({ kind: 'section', contextId: target.context, section: target.section })
          relaxed = true
        }
        if (snap.onlyCrossContext && !index.crossContextTermIds.has(targetId)) {
          setOnlyCrossContext(false)
          relaxed = true
        }
        if (snap.onlyConfusableAvoid && !index.confusableTermIds.has(targetId)) {
          setOnlyConfusableAvoid(false)
          relaxed = true
        }
        if (snap.onlyWithAvoid && target.avoid.length === 0) {
          setOnlyWithAvoid(false)
          relaxed = true
        }
        if (snap.onlyOntology && target.ontology === undefined) {
          setOnlyOntology(false)
          relaxed = true
        }
        if (snap.query.trim() !== '') {
          setQuery('')
          relaxed = true
        }
        if (relaxed) {
          setJumpNotice(
            `已自动切换视图以定位至「${target.term}」（${CONTEXT_VISUALS[target.context].nameZh} · ${target.section}）`,
          )
        }
      } else {
        setJumpNotice(null)
      }

      setHighlightedId(targetId)
      writeClientQueryParam('term', targetId)
    },
    [index.confusableTermIds, index.crossContextTermIds, index.termById],
  )

  useEffect(() => {
    if (highlightedId === null || typeof window === 'undefined') return
    const timer = window.setTimeout(() => {
      const el = cardRefs.current.get(highlightedId)
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 60)
    return () => { window.clearTimeout(timer) }
  }, [highlightedId, visibleTerms])

  const handleGoBack = useCallback(() => {
    const prevId = historyStack[historyStack.length - 1]
    if (prevId === undefined) return
    setHistoryStack(prev => prev.slice(0, -1))
    jumpToTerm(prevId)
  }, [historyStack, jumpToTerm])

  const resetAllFilters = useCallback(() => {
    setQuery('')
    setNav({ kind: 'all' })
    setOnlyCrossContext(false)
    setOnlyConfusableAvoid(false)
    setOnlyWithAvoid(false)
    setOnlyOntology(false)
    setHighlightedId(null)
    setJumpNotice(null)
    writeClientQueryParam('term', null)
  }, [])

  const hasActiveFilters =
    query.trim() !== ''
    || nav.kind !== 'all'
    || onlyCrossContext
    || onlyConfusableAvoid
    || onlyWithAvoid
    || onlyOntology

  const activeContextObj = nav.kind === 'all' ? undefined : index.contextById.get(nav.contextId)

  return (
    <PortalShell
      actions={(
        <PortalLink
          className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
          title="阅读 GLOSSARY-MAP.md 原文页面"
          to="/docs/glossary-map"
        >
          <BookOpenTextIcon aria-hidden="true" className="size-3.5" />
          上下文地图原文
        </PortalLink>
      )}
      allowExpand
      meta={meta}
      sourceLabel="GLOSSARY-MAP.md"
      sourcePath="GLOSSARY-MAP.md"
      viewId="glossary-directory"
    >
      <div className="flex flex-col gap-3">
        {/* 顶部三上下文快速切换 + 原词表路由直达 */}
        <nav
          aria-label="词表全景与原词表入口"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-semibold text-foreground">词表全景</span>
            <Separator className="h-3.5" orientation="vertical" />
            {data.contexts.map(ctx => {
              const vis = CONTEXT_VISUALS[ctx.id]
              const active = nav.kind !== 'all' && nav.contextId === ctx.id
              return (
                <button
                  aria-label={`按上下文筛选：${ctx.nameZh}（${ctx.termCount} 词条）`}
                  aria-pressed={active}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors ${
                    active
                      ? `${vis.bgSoftClass} ${vis.textClass} font-medium`
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                  key={ctx.id}
                  onClick={() => {
                    setNav(active && nav.kind === 'context' ? { kind: 'all' } : { kind: 'context', contextId: ctx.id })
                  }}
                  type="button"
                >
                  <span aria-hidden="true" className={`size-2 rounded-full ${vis.dotClass}`} />
                  <span>{ctx.nameZh}</span>
                  <span className="font-mono text-[11px] opacity-80">{ctx.termCount}</span>
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
            <span className="text-[11px]">原词表页：</span>
            {data.contexts.map(ctx => {
              const vis = CONTEXT_VISUALS[ctx.id]
              return (
                <PortalLink
                  className="inline-flex items-center gap-1 rounded border border-border/80 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
                  key={`route-${ctx.id}`}
                  title={`打开《${ctx.nameZh}词汇表》Markdown 原文页`}
                  to={ctx.route}
                >
                  <span aria-hidden="true" className={`size-1.5 rounded-full ${vis.dotClass}`} />
                  <span>{vis.shortZh}</span>
                </PortalLink>
              )
            })}
          </div>
        </nav>

        {/* 主工作区：可拖拽双栏 */}
        <Resizable className="h-[780px] rounded-xl border border-border bg-background shadow-xs">
          {/* 左侧栏：搜索 + 开关筛选 + Tree 导航 */}
          <ResizablePanel className="flex flex-col bg-card" defaultSize={28} minSize={22}>
            <GlossarySidebar
              baseMatchedCount={baseMatchedTerms.length}
              baseMatchedIds={baseMatchedIds}
              data={data}
              hasActiveFilters={hasActiveFilters}
              index={index}
              nav={nav}
              onNavChange={setNav}
              onOnlyConfusableAvoidChange={setOnlyConfusableAvoid}
              onOnlyCrossContextChange={setOnlyCrossContext}
              onOnlyOntologyChange={setOnlyOntology}
              onOnlyWithAvoidChange={setOnlyWithAvoid}
              onQueryChange={setQuery}
              onResetFilters={resetAllFilters}
              onlyConfusableAvoid={onlyConfusableAvoid}
              onlyCrossContext={onlyCrossContext}
              onlyOntology={onlyOntology}
              onlyWithAvoid={onlyWithAvoid}
              query={query}
            />
          </ResizablePanel>

          <ResizableHandle aria-label="调整索引栏与词条流宽度" />

          {/* 右侧栏：术语卡片流 */}
          <ResizablePanel className="flex flex-col bg-muted/15" defaultSize={72} minSize={48}>
            {/* 顶部工具栏 */}
            <div
              aria-label="词条列表工具栏"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5"
              data-slot="glossary-toolbar"
            >
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {historyStack.length > 0 ? (
                  <Button aria-label="返回上一术语" onClick={handleGoBack} size="xs" type="button" variant="outline">
                    <ArrowLeftIcon aria-hidden="true" className="size-3" />
                    <span>返回上一词</span>
                  </Button>
                ) : null}
                <span className="font-medium text-foreground">
                  {nav.kind === 'all'
                    ? '全部词条'
                    : nav.kind === 'context'
                      ? CONTEXT_VISUALS[nav.contextId].nameZh
                      : `${CONTEXT_VISUALS[nav.contextId].shortZh} / ${nav.section}`}
                </span>
                <Badge variant="secondary">
                  {visibleTerms.length} / {data.terms.length} 词条
                </Badge>
                {activeContextObj !== undefined ? (
                  <>
                    <PortalLink
                      className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                      title={`打开《${activeContextObj.nameZh}词汇表》原文页`}
                      to={activeContextObj.route}
                    >
                      <BookOpenTextIcon aria-hidden="true" className="size-3" />
                      <span>阅读原词表</span>
                    </PortalLink>
                    <SourceLink label={activeContextObj.path} meta={meta} path={activeContextObj.path} />
                  </>
                ) : null}
              </div>

              <div className="flex items-center gap-2">
                <span className="text-[11px] text-muted-foreground">排序：</span>
                <SegmentedControl
                  aria-label="术语排序方式"
                  onValueChange={val => {
                    if (val === 'order' || val === 'hits' || val === 'degree') setSortMode(val)
                  }}
                  value={sortMode}
                >
                  <SegmentedControlItem value="order">词表原序</SegmentedControlItem>
                  <SegmentedControlItem value="hits">文档高频</SegmentedControlItem>
                  <SegmentedControlItem value="degree">关联最密</SegmentedControlItem>
                </SegmentedControl>
              </div>
            </div>

            {jumpNotice !== null ? (
              <div
                className="flex items-center justify-between gap-2 border-b border-info/25 bg-info/10 px-4 py-1.5 text-xs text-info"
                role="status"
              >
                <span>{jumpNotice}</span>
                <button
                  aria-label="关闭跳转提示"
                  className="rounded p-0.5 hover:bg-info/20"
                  onClick={() => { setJumpNotice(null) }}
                  type="button"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            ) : null}

            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-5 p-4">
                {activeContextObj !== undefined && nav.kind === 'context' ? (
                  <div
                    className={`rounded-xl border p-3.5 text-xs ${CONTEXT_VISUALS[activeContextObj.id].borderClass} ${CONTEXT_VISUALS[activeContextObj.id].bgSoftClass}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className={`font-semibold ${CONTEXT_VISUALS[activeContextObj.id].textClass}`}>
                        {activeContextObj.nameZh}（{activeContextObj.nameEn}）边界定位
                      </div>
                      <PortalLink
                        className="inline-flex items-center gap-1 rounded border border-border bg-card/80 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
                        title={`打开《${activeContextObj.nameZh}词汇表》原文页`}
                        to={activeContextObj.route}
                      >
                        <BookOpenTextIcon aria-hidden="true" className="size-3" />
                        <span>打开原文词表</span>
                      </PortalLink>
                    </div>
                    <p className="mt-1 leading-relaxed text-foreground/85">{activeContextObj.intro}</p>
                  </div>
                ) : null}

                {visibleTerms.length === 0 ? (
                  <Empty className="my-12 border border-border bg-card">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <FileSearchIcon className="size-4" />
                      </EmptyMedia>
                      <EmptyTitle>没有匹配当前条件的术语</EmptyTitle>
                      <EmptyDescription>
                        尝试清空搜索关键字，或关闭左侧的跨上下文／易混词条筛选条件。
                      </EmptyDescription>
                    </EmptyHeader>
                    <Button onClick={resetAllFilters} size="sm" type="button" variant="outline">
                      重置全部筛选
                    </Button>
                  </Empty>
                ) : (
                  groupedSections.map(group => (
                    <section className="flex flex-col gap-3" key={group.key}>
                      {group.contextId !== null && group.section !== null ? (
                        <div className="flex items-center gap-2 pt-1">
                          <span
                            aria-hidden="true"
                            className={`size-2 rounded-full ${CONTEXT_VISUALS[group.contextId].dotClass}`}
                          />
                          <h2 className="text-xs font-semibold tracking-wide text-foreground">
                            {CONTEXT_VISUALS[group.contextId].nameZh} · {group.section}
                          </h2>
                          <span className="font-mono text-[11px] text-muted-foreground">({group.terms.length})</span>
                          <Separator className="flex-1" />
                        </div>
                      ) : null}

                      {group.terms.map(term => (
                        <GlossaryTermCard
                          contextMeta={index.contextById.get(term.context)}
                          files={data.files}
                          index={index}
                          isHighlighted={highlightedId === term.id}
                          key={term.id}
                          meta={meta}
                          onSelectTerm={jumpToTerm}
                          query={query}
                          registerCardRef={registerCardRef}
                          term={term}
                        />
                      ))}
                    </section>
                  ))
                )}
              </div>
            </ScrollArea>
          </ResizablePanel>
        </Resizable>
      </div>
    </PortalShell>
  )
}
