import { memo, useMemo, useState } from 'react'
import ArrowDownLeftIcon from 'kubai-icons-react/line/icons/arrow-down-left'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import BanIcon from 'kubai-icons-react/line/icons/ban'
import BoxesIcon from 'kubai-icons-react/line/icons/package'
import ChevronDownIcon from 'kubai-icons-react/line/icons/chevron-down'
import FileTextIcon from 'kubai-icons-react/line/icons/file-text'
import GitCompareArrowsIcon from 'kubai-icons-react/line/icons/git-compare-arrows'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardHeader } from '@clinmesh/ui/components/card'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@clinmesh/ui/components/collapsible'
import { HighlightText } from '@clinmesh/ui/components/highlight-text'
import type {
  GlossaryContextId,
  GlossaryContextMeta,
  GlossaryEdge,
  GlossarySourceFile,
  GlossaryTermRecord,
} from '../../../../scripts/extractors/extract-glossaries.ts'
import { toEntityHubUrl, toOntologyObjectUrl } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import {
  CONTEXT_VISUALS,
  SOURCE_KIND_LABELS,
  normalizeTermLookupKey,
  type GlossaryIndex,
} from './glossary-index.ts'

export function ContextBadge({
  context,
  short = false,
  className,
}: {
  readonly context: GlossaryContextId
  readonly short?: boolean
  readonly className?: string
}): React.JSX.Element {
  const vis = CONTEXT_VISUALS[context]
  const Icon = vis.Icon
  return (
    <Badge {...(className !== undefined ? { className } : {})} variant={vis.badgeVariant}>
      <Icon aria-hidden="true" className="size-3 shrink-0" />
      <span>{short ? vis.shortZh : vis.nameZh}</span>
    </Badge>
  )
}

function EdgeKindBadge({
  kind,
  direction,
}: {
  readonly kind: GlossaryEdge['kind']
  readonly direction?: 'out' | 'in'
}): React.JSX.Element {
  if (kind === 'avoid') {
    return (
      <Badge className="h-4 px-1.5 text-[10px]" variant="destructive">
        {direction === 'in' ? '被点名勿混淆' : '别叫混成'}
      </Badge>
    )
  }
  if (kind === 'bridge') {
    return (
      <Badge className="h-4 px-1.5 text-[10px]" variant="warning">
        地图桥接
      </Badge>
    )
  }
  return (
    <Badge className="h-4 px-1.5 text-[10px]" variant="info">
      {direction === 'in' ? '被引用' : '定义引用'}
    </Badge>
  )
}

function RichDefinition({
  text,
  currentTermId,
  currentContext,
  termByLookupKey,
  query,
  onSelectTerm,
}: {
  readonly text: string
  readonly currentTermId: string
  readonly currentContext: GlossaryContextId
  readonly termByLookupKey: ReadonlyMap<string, GlossaryTermRecord>
  readonly query: string
  readonly onSelectTerm: (termId: string) => void
}): React.JSX.Element {
  const segments = useMemo(() => {
    const out: { type: 'text' | 'bold'; value: string }[] = []
    const regex = /\*\*([^*]+)\*\*/g
    let lastIndex = 0
    let match = regex.exec(text)
    while (match !== null) {
      if (match.index > lastIndex) {
        out.push({ type: 'text', value: text.slice(lastIndex, match.index) })
      }
      out.push({ type: 'bold', value: match[1] ?? '' })
      lastIndex = regex.lastIndex
      match = regex.exec(text)
    }
    if (lastIndex < text.length) {
      out.push({ type: 'text', value: text.slice(lastIndex) })
    }
    return out
  }, [text])

  const hasQuery = query.trim() !== ''

  return (
    <p className="text-sm leading-relaxed text-foreground/90">
      {segments.map((seg, idx) => {
        if (seg.type === 'text') {
          return hasQuery ? (
            <HighlightText key={idx} query={query} text={seg.value} />
          ) : (
            <span key={idx}>{seg.value}</span>
          )
        }

        const matched = termByLookupKey.get(normalizeTermLookupKey(seg.value))
        if (matched === undefined || matched.id === currentTermId) {
          return (
            <strong className="font-semibold text-foreground" key={idx}>
              {hasQuery ? <HighlightText query={query} text={seg.value} /> : seg.value}
            </strong>
          )
        }

        const vis = CONTEXT_VISUALS[matched.context]
        const isCross = matched.context !== currentContext
        return (
          <button
            aria-label={`跳转到术语 ${matched.term}（${vis.nameZh}）`}
            className={`mx-0.5 inline-flex items-baseline gap-1 rounded px-1.5 py-0.5 text-left font-medium transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-ring ${vis.bgSoftClass} ${vis.textClass}`}
            key={idx}
            onClick={event => {
              event.stopPropagation()
              onSelectTerm(matched.id)
            }}
            title={`跳转到 ${matched.term}（${vis.nameZh} · ${matched.section}）`}
            type="button"
          >
            <span aria-hidden="true" className={`mb-0.5 inline-block size-1.5 shrink-0 rounded-full ${vis.dotClass}`} />
            <span>{hasQuery ? <HighlightText query={query} text={seg.value} /> : seg.value}</span>
            {isCross ? <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0 self-center" /> : null}
          </button>
        )
      })}
    </p>
  )
}

function AvoidStrip({
  term,
  termById,
  onSelectTerm,
}: {
  readonly term: GlossaryTermRecord
  readonly termById: ReadonlyMap<string, GlossaryTermRecord>
  readonly onSelectTerm: (termId: string) => void
}): React.JSX.Element | null {
  if (term.avoid.length === 0) return null

  return (
    <div className="rounded-lg border border-destructive/25 border-l-2 border-l-destructive bg-destructive/5 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-destructive">
          <BanIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>别这么叫</span>
        </span>
        <span className="text-[11px] text-muted-foreground">· 反模式与易混边界</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {term.avoid.map((item, idx) => {
          const target = item.termId !== undefined ? termById.get(item.termId) : undefined
          if (target !== undefined) {
            const targetVis = CONTEXT_VISUALS[target.context]
            const isCross = target.context !== term.context
            return (
              <button
                aria-label={`对比易混正式术语 ${target.term}（${targetVis.nameZh}）`}
                className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-card px-2 py-0.5 text-xs text-foreground transition-colors hover:border-destructive hover:bg-destructive/10 focus-visible:outline-2 focus-visible:outline-ring"
                key={`${item.text}-${idx}`}
                onClick={event => {
                  event.stopPropagation()
                  onSelectTerm(target.id)
                }}
                title={`对比正式术语 ${target.term}（${targetVis.nameZh}）`}
                type="button"
              >
                <GitCompareArrowsIcon aria-hidden="true" className="size-3 shrink-0 text-destructive" />
                <span className="font-medium line-through decoration-destructive/60">{item.text}</span>
                <span className={`rounded px-1 py-0 text-[10px] font-medium ${targetVis.bgSoftClass} ${targetVis.textClass}`}>
                  {isCross ? `跨域 · ${targetVis.shortZh}` : '易混词条'}
                </span>
                <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
              </button>
            )
          }
          return (
            <span
              className="inline-flex items-center rounded-md border border-destructive/20 bg-background/80 px-2 py-0.5 font-mono text-xs text-muted-foreground line-through decoration-destructive/50"
              key={`${item.text}-${idx}`}
            >
              {item.text}
            </span>
          )
        })}
      </div>
    </div>
  )
}

function BacklinksList({
  term,
  files,
  meta,
  maxItems = 8,
}: {
  readonly term: GlossaryTermRecord
  readonly files: readonly GlossarySourceFile[]
  readonly meta: PortalBuildMeta
  readonly maxItems?: number
}): React.JSX.Element {
  if (term.backlinks.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        在已公开的核心文档与门诊本体 YAML 中暂未检测到英文精确引用。
      </p>
    )
  }

  const list = term.backlinks.slice(0, maxItems)
  const hiddenCount = term.backlinks.length - list.length

  return (
    <div className="flex flex-col gap-1.5">
      {list.map(bl => {
        const file = files[bl.fileIndex]
        if (file === undefined) return null
        const isOntology = file.kind === 'ontology'
        return (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/70 px-2.5 py-1.5 text-xs"
            key={`${bl.path}-${bl.line}`}
          >
            <div className="flex min-w-0 items-center gap-2">
              {isOntology ? (
                <BoxesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
              ) : (
                <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              {file.route !== undefined ? (
                <PortalLink
                  className="truncate font-medium text-foreground transition-colors hover:text-info hover:underline"
                  title={`打开门户页面：${file.title}`}
                  to={file.route}
                >
                  {file.title}
                </PortalLink>
              ) : (
                <span className="truncate font-medium text-foreground">{file.title}</span>
              )}
              <Badge className="h-4 px-1.5 text-[10px]" variant={isOntology ? 'info' : 'secondary'}>
                {SOURCE_KIND_LABELS[file.kind]}
              </Badge>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="font-mono text-[11px] text-muted-foreground">
                命中 {bl.count} 次 · L{bl.line}
              </span>
              <SourceLink
                anchor={`L${bl.line}`}
                label={file.path.split('/').pop() ?? file.path}
                meta={meta}
                path={file.path}
              />
            </div>
          </div>
        )
      })}
      {hiddenCount > 0 ? (
        <div className="text-[11px] text-muted-foreground">另有 {hiddenCount} 份文档引用此术语</div>
      ) : null}
    </div>
  )
}

export interface GlossaryTermCardProps {
  readonly term: GlossaryTermRecord
  readonly contextMeta: GlossaryContextMeta | undefined
  readonly index: GlossaryIndex
  readonly files: readonly GlossarySourceFile[]
  readonly meta: PortalBuildMeta
  readonly query: string
  readonly isHighlighted: boolean
  readonly onSelectTerm: (targetId: string, fromTermId: string) => void
  readonly registerCardRef: (termId: string, element: HTMLElement | null) => void
}

export const GlossaryTermCard = memo(function GlossaryTermCard({
  term,
  contextMeta,
  index,
  files,
  meta,
  query,
  isHighlighted,
  onSelectTerm,
  registerCardRef,
}: GlossaryTermCardProps): React.JSX.Element {
  const [panelOpen, setPanelOpen] = useState(false)
  const vis = CONTEXT_VISUALS[term.context]
  const incomingEdges = index.inEdgesById.get(term.id) ?? []
  const outgoingEdges = index.outEdgesById.get(term.id) ?? []
  const crossEdges = useMemo(
    () =>
      [...outgoingEdges, ...incomingEdges].filter(edge => {
        const otherId = edge.source === term.id ? edge.target : edge.source
        const other = index.termById.get(otherId)
        return other !== undefined && other.context !== term.context
      }),
    [incomingEdges, index.termById, outgoingEdges, term.context, term.id],
  )

  return (
    <Card
      aria-label={`术语：${term.term}`}
      className={`transition-all ${
        isHighlighted
          ? `ring-2 ${vis.ringClass} border ${vis.borderStrongClass} shadow-md`
          : 'hover:ring-foreground/20'
      }`}
      data-highlighted={isHighlighted ? 'true' : undefined}
      data-term-id={term.id}
      ref={el => { registerCardRef(term.id, el) }}
      size="sm"
    >
      <CardHeader className="pb-1">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold tracking-tight text-foreground">
              <HighlightText query={query} text={term.term} />
            </h3>
            <ContextBadge context={term.context} short />
            <Badge variant="outline">{term.section}</Badge>
            {term.ontology !== undefined ? (
              <PortalLink
                className="inline-flex h-5 items-center gap-1 rounded-md border border-info/30 bg-info/10 px-2 py-0.5 text-xs font-medium text-info transition-colors hover:border-info hover:bg-info/15"
                title={`前往业务本体查看 ${term.ontology.name}（${term.ontology.alias}）`}
                to={toOntologyObjectUrl(term.ontology.id)}
              >
                <BoxesIcon aria-hidden="true" className="size-3 shrink-0" />
                <span>M1 · {term.ontology.alias}</span>
                <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0" />
              </PortalLink>
            ) : null}
            {crossEdges.length > 0 ? (
              <Badge variant="warning">
                <NetworkIcon aria-hidden="true" className="size-3" />
                <span>{crossEdges.length} 条跨域关联</span>
              </Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <PortalLink
              className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
              title={`在统一实体枢纽查看 ${term.term} 的双向关系与反链`}
              to={toEntityHubUrl(`term:${term.id}`)}
            >
              <NetworkIcon aria-hidden="true" className="size-3 shrink-0" />
              <span>实体枢纽</span>
            </PortalLink>
            {contextMeta !== undefined ? (
              <SourceLink
                anchor={`L${term.line}`}
                label={`L${term.line}`}
                meta={meta}
                path={contextMeta.path}
              />
            ) : null}
          </div>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        <RichDefinition
          currentContext={term.context}
          currentTermId={term.id}
          onSelectTerm={targetId => { onSelectTerm(targetId, term.id) }}
          query={query}
          termByLookupKey={index.termByLookupKey}
          text={term.definition}
        />

        <AvoidStrip
          onSelectTerm={targetId => { onSelectTerm(targetId, term.id) }}
          term={term}
          termById={index.termById}
        />

        <Collapsible
          className="rounded-lg border border-border/70 bg-muted/25"
          onOpenChange={open => { setPanelOpen(open) }}
          open={panelOpen}
        >
          <CollapsibleTrigger
            aria-label={`展开 ${term.term} 的文档与本体反链（${term.totalHits} 次命中）`}
            className="group/col flex w-full items-center justify-between px-3 py-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <span className="inline-flex flex-wrap items-center gap-2">
              <ChevronDownIcon
                aria-hidden="true"
                className="size-3.5 -rotate-90 transition-transform group-data-[open]/col:rotate-0"
              />
              <span className="font-medium text-foreground">
                文档与本体反链（{term.totalHits} 次命中 · {term.backlinks.length} 份文件）
              </span>
              {incomingEdges.length > 0 || outgoingEdges.length > 0 ? (
                <span className="text-[11px] text-muted-foreground">
                  · {outgoingEdges.length} 出链 / {incomingEdges.length} 入链
                </span>
              ) : null}
            </span>
            <span className="text-[11px]">{panelOpen ? '收起' : '展开核对'}</span>
          </CollapsibleTrigger>

          <CollapsiblePanel className="border-t border-border/60 px-3 py-2.5">
            {panelOpen ? (
              <div className="flex flex-col gap-3">
                {incomingEdges.length > 0 || crossEdges.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="text-[11px] font-semibold text-muted-foreground">
                      概念入链与跨域桥接
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {incomingEdges.map((edge, idx) => {
                        const src = index.termById.get(edge.source)
                        if (src === undefined) return null
                        const srcVis = CONTEXT_VISUALS[src.context]
                        return (
                          <button
                            aria-label={`跳转到入链术语 ${src.term}`}
                            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground transition-colors hover:border-info"
                            key={`in-${edge.source}-${edge.kind}-${idx}`}
                            onClick={() => { onSelectTerm(src.id, term.id) }}
                            type="button"
                          >
                            <ArrowDownLeftIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                            <span aria-hidden="true" className={`size-1.5 rounded-full ${srcVis.dotClass}`} />
                            <span className="font-medium">{src.term}</span>
                            <EdgeKindBadge direction="in" kind={edge.kind} />
                          </button>
                        )
                      })}
                      {outgoingEdges
                        .filter(edge => edge.kind === 'bridge')
                        .map((edge, idx) => {
                          const dst = index.termById.get(edge.target)
                          if (dst === undefined) return null
                          const dstVis = CONTEXT_VISUALS[dst.context]
                          const relation = edge.relationId !== undefined
                            ? index.relationById.get(edge.relationId)
                            : undefined
                          return (
                            <button
                              aria-label={`跳转到跨域桥接术语 ${dst.term}`}
                              className="inline-flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning/5 px-2 py-1 text-xs text-foreground transition-colors hover:border-warning"
                              key={`br-${edge.target}-${idx}`}
                              onClick={() => { onSelectTerm(dst.id, term.id) }}
                              title={relation !== undefined ? `地图桥接（${relation.title}）` : undefined}
                              type="button"
                            >
                              <ArrowUpRightIcon aria-hidden="true" className="size-3 text-warning" />
                              <span aria-hidden="true" className={`size-1.5 rounded-full ${dstVis.dotClass}`} />
                              <span className="font-medium">{dst.term}</span>
                              <EdgeKindBadge kind="bridge" />
                            </button>
                          )
                        })}
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col gap-1.5">
                  <div className="text-[11px] font-semibold text-muted-foreground">
                    公开文档与门诊本体引用位置
                  </div>
                  <BacklinksList files={files} maxItems={8} meta={meta} term={term} />
                </div>
              </div>
            ) : null}
          </CollapsiblePanel>
        </Collapsible>
      </CardContent>
    </Card>
  )
})
