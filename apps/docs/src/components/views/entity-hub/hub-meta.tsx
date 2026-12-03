import { useMemo } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import BookTextIcon from 'kubai-icons-react/line/icons/book-text'
import BoxIcon from 'kubai-icons-react/line/icons/package'
import DatabaseIcon from 'kubai-icons-react/line/icons/database'
import FileTextIcon from 'kubai-icons-react/line/icons/file-text'
import PackageIcon from 'kubai-icons-react/line/icons/package'
import ScaleIcon from 'kubai-icons-react/line/icons/scale'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import TerminalIcon from 'kubai-icons-react/line/icons/terminal'
import ZapIcon from 'kubai-icons-react/line/icons/zap'
import type {
  EntityHubProjection,
  HubEntityKind,
  HubEntityRecord,
  HubRelationEdge,
  HubRelationKind,
} from '../../../../scripts/extractors/extract-entities.ts'

export const HUB_ENTITY_KIND_ORDER: readonly HubEntityKind[] = [
  'object',
  'term',
  'action',
  'rule',
  'operation',
  'module',
  'adr',
  'doc',
]

export interface HubEntityKindMeta {
  readonly kind: HubEntityKind
  readonly label: string
  readonly shortLabel: string
  readonly prefix: string
  readonly layer: 'business' | 'contract' | 'engineering' | 'knowledge'
  readonly layerLabel: string
  readonly badgeVariant: 'info' | 'success' | 'warning' | 'destructive' | 'secondary' | 'outline'
  readonly dotClass: string
  readonly description: string
}

export const HUB_ENTITY_KIND_META: Readonly<Record<HubEntityKind, HubEntityKindMeta>> = {
  object: {
    kind: 'object',
    label: '业务对象',
    shortLabel: '对象',
    prefix: 'obj:',
    layer: 'business',
    layerLabel: '业务本体层',
    badgeVariant: 'info',
    dotClass: 'bg-info',
    description: '门诊业务本体聚合根与 FHIR R5 映射',
  },
  term: {
    kind: 'term',
    label: '领域术语',
    shortLabel: '术语',
    prefix: 'term:',
    layer: 'business',
    layerLabel: '领域语言层',
    badgeVariant: 'success',
    dotClass: 'bg-success',
    description: '四上下文 GLOSSARY.md 统一领域语言',
  },
  action: {
    kind: 'action',
    label: '业务动作',
    shortLabel: '动作',
    prefix: 'act:',
    layer: 'business',
    layerLabel: '业务本体层',
    badgeVariant: 'warning',
    dotClass: 'bg-warning',
    description: 'M2 业务行为、前置条件与事件触发',
  },
  rule: {
    kind: 'rule',
    label: '业务规则',
    shortLabel: '规则',
    prefix: 'rule:',
    layer: 'business',
    layerLabel: '业务本体层',
    badgeVariant: 'destructive',
    dotClass: 'bg-destructive',
    description: 'M3 跨对象门禁与临床质控规则',
  },
  operation: {
    kind: 'operation',
    label: 'Operation 契约',
    shortLabel: 'Op',
    prefix: 'op:',
    layer: 'contract',
    layerLabel: '接口契约层',
    badgeVariant: 'info',
    dotClass: 'bg-accent-foreground',
    description: '@clinmesh/contracts 规范操作目录与 CLI/HTTP',
  },
  module: {
    kind: 'module',
    label: '包 / 模块',
    shortLabel: '模块',
    prefix: 'mod:',
    layer: 'engineering',
    layerLabel: '工程实现层',
    badgeVariant: 'secondary',
    dotClass: 'bg-foreground',
    description: 'Monorepo 应用、共享包与持久化存储节点',
  },
  adr: {
    kind: 'adr',
    label: '架构决策 ADR',
    shortLabel: 'ADR',
    prefix: 'adr:',
    layer: 'knowledge',
    layerLabel: '决策知识层',
    badgeVariant: 'outline',
    dotClass: 'bg-warning',
    description: 'docs/decisions/implemented 已实现架构决策',
  },
  doc: {
    kind: 'doc',
    label: '公开文档页',
    shortLabel: '文档',
    prefix: 'doc:',
    layer: 'knowledge',
    layerLabel: '文档门户层',
    badgeVariant: 'outline',
    dotClass: 'bg-muted-foreground',
    description: 'PUBLIC_DOC_PAGES 白名单架构与业务合同文档',
  },
}

export const HUB_RELATION_LABELS: Readonly<
  Record<HubRelationKind, { readonly forward: string; readonly inverse: string }>
> = {
  relates_to: { forward: '对象关联', inverse: '被对象关联' },
  defined_by_term: { forward: '对应领域术语', inverse: '对应业务对象' },
  term_references: { forward: '词条引用术语', inverse: '被其他术语引用' },
  belongs_to_object: { forward: '归属业务对象', inverse: '拥有的业务动作' },
  bound_to_operation: { forward: '绑定 Operation', inverse: '被业务动作绑定' },
  enforces_rule: { forward: '校验业务规则', inverse: '被业务动作触发' },
  constrains_object: { forward: '约束业务对象', inverse: '受业务规则约束' },
  depends_on: { forward: '依赖包 / 模块', inverse: '被哪些模块依赖' },
  implemented_in: { forward: '落位于模块', inverse: '承载的业务 / 契约' },
  documented_in: { forward: '权威文档归属', inverse: '本页定义的模型 / 模块' },
  affects_module: { forward: '涉及包 / 模块', inverse: '相关架构决策 ADR' },
  mentions_term: { forward: '提及领域术语', inverse: '在哪些公开文档 / 精选 ADR 出现' },
  cites_adr: { forward: '引用架构决策 ADR', inverse: '被哪些架构决策引用' },
  links_to_doc: { forward: '关联公开文档', inverse: '被哪些决策 / 文档引用' },
}

export interface HubNeighborEntry {
  readonly entity: HubEntityRecord
  readonly relation: HubRelationEdge
  readonly direction: 'out' | 'in'
}

export interface EntityHubGraphIndex {
  readonly entityById: ReadonlyMap<string, HubEntityRecord>
  readonly outgoingById: ReadonlyMap<string, readonly HubRelationEdge[]>
  readonly incomingById: ReadonlyMap<string, readonly HubRelationEdge[]>
  readonly degreeById: ReadonlyMap<string, { readonly out: number; readonly in: number; readonly total: number }>
  readonly getNeighbors: (entityId: string) => readonly HubNeighborEntry[]
}

export function useEntityHubGraph(data: EntityHubProjection): EntityHubGraphIndex {
  return useMemo(() => {
    const entityById = new Map<string, HubEntityRecord>()
    for (const entity of data.entities) entityById.set(entity.id, entity)

    const outgoingById = new Map<string, HubRelationEdge[]>()
    const incomingById = new Map<string, HubRelationEdge[]>()
    for (const rel of data.relations) {
      let outList = outgoingById.get(rel.source)
      if (outList === undefined) {
        outList = []
        outgoingById.set(rel.source, outList)
      }
      outList.push(rel)

      let inList = incomingById.get(rel.target)
      if (inList === undefined) {
        inList = []
        incomingById.set(rel.target, inList)
      }
      inList.push(rel)
    }

    const degreeById = new Map<string, { readonly out: number; readonly in: number; readonly total: number }>()
    for (const entity of data.entities) {
      const outCount = outgoingById.get(entity.id)?.length ?? 0
      const inCount = incomingById.get(entity.id)?.length ?? 0
      degreeById.set(entity.id, { out: outCount, in: inCount, total: outCount + inCount })
    }

    const getNeighbors = (entityId: string): readonly HubNeighborEntry[] => {
      const outRels = outgoingById.get(entityId) ?? []
      const inRels = incomingById.get(entityId) ?? []
      const results: HubNeighborEntry[] = []
      for (const relation of outRels) {
        const entity = entityById.get(relation.target)
        if (entity !== undefined) results.push({ entity, relation, direction: 'out' })
      }
      for (const relation of inRels) {
        const entity = entityById.get(relation.source)
        if (entity !== undefined) results.push({ entity, relation, direction: 'in' })
      }
      return results
    }

    return { entityById, outgoingById, incomingById, degreeById, getNeighbors }
  }, [data])
}

/**
 * Resolves a `?entity=` URL query parameter against the projection entities.
 * Supports exact stable IDs (`obj:AGG-ENCOUNTER`, `term:command`), case-insensitive IDs,
 * and unambiguous suffix matches without prefix (e.g. `AGG-ENCOUNTER`).
 */
export function resolveEntityParam(
  data: EntityHubProjection,
  rawParam: string | null,
): HubEntityRecord | undefined {
  if (rawParam === null) return undefined
  const trimmed = rawParam.trim()
  if (trimmed === '') return undefined

  const exact = data.entities.find(entity => entity.id === trimmed)
  if (exact !== undefined) return exact

  const lower = trimmed.toLowerCase()
  const ciMatch = data.entities.find(entity => entity.id.toLowerCase() === lower)
  if (ciMatch !== undefined) return ciMatch

  const suffixMatches = data.entities.filter(entity => {
    const colonIdx = entity.id.indexOf(':')
    return colonIdx >= 0 && entity.id.slice(colonIdx + 1).toLowerCase() === lower
  })
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined
}

const PREFIX_TO_KIND: Readonly<Record<string, HubEntityKind>> = {
  'obj:': 'object',
  'term:': 'term',
  'act:': 'action',
  'rule:': 'rule',
  'op:': 'operation',
  'mod:': 'module',
  'adr:': 'adr',
  'doc:': 'doc',
}

export function parseHubSearchQuery(rawQuery: string): {
  readonly prefixKind: HubEntityKind | null
  readonly text: string
} {
  const trimmed = rawQuery.trim()
  const lower = trimmed.toLowerCase()
  for (const [prefix, kind] of Object.entries(PREFIX_TO_KIND)) {
    if (lower.startsWith(prefix)) {
      return { prefixKind: kind, text: trimmed.slice(prefix.length).trim().toLowerCase() }
    }
  }
  return { prefixKind: null, text: lower }
}

export function EntityIcon({
  kind,
  className = 'size-3.5 shrink-0',
}: {
  readonly kind: HubEntityKind
  readonly className?: string
}): React.JSX.Element {
  switch (kind) {
    case 'object':
      return <BoxIcon aria-hidden="true" className={className} />
    case 'term':
      return <BookTextIcon aria-hidden="true" className={className} />
    case 'action':
      return <ZapIcon aria-hidden="true" className={className} />
    case 'rule':
      return <ShieldAlertIcon aria-hidden="true" className={className} />
    case 'operation':
      return <TerminalIcon aria-hidden="true" className={className} />
    case 'module':
      return <PackageIcon aria-hidden="true" className={className} />
    case 'adr':
      return <ScaleIcon aria-hidden="true" className={className} />
    case 'doc':
      return <FileTextIcon aria-hidden="true" className={className} />
  }
}

export function EntityKindBadge({
  kind,
  compact = false,
  className,
}: {
  readonly kind: HubEntityKind
  readonly compact?: boolean
  readonly className?: string
}): React.JSX.Element {
  const meta = HUB_ENTITY_KIND_META[kind]
  return (
    <Badge {...(className !== undefined ? { className } : {})} variant={meta.badgeVariant}>
      <EntityIcon className="size-3 shrink-0" kind={kind} />
      <span>{compact ? meta.shortLabel : meta.label}</span>
    </Badge>
  )
}

export function RiskBadge({
  risk,
}: {
  readonly risk: 'read' | 'write' | 'high-risk-write'
}): React.JSX.Element {
  if (risk === 'read') return <Badge variant="info">read · 只读</Badge>
  if (risk === 'write') return <Badge variant="warning">write · 常规写入</Badge>
  return <Badge variant="destructive">high-risk-write · 高风险确认</Badge>
}

export function hasEntityMetadataDetails(entity: HubEntityRecord): boolean {
  const d = entity.detail
  if (d === undefined) return false
  return (
    (d.avoid !== undefined && d.avoid.length > 0)
    || (d.lifecycle !== undefined && d.lifecycle.length > 0)
    || (d.tables !== undefined && d.tables.length > 0)
    || d.cliCommand !== undefined
    || d.httpPath !== undefined
    || d.expression !== undefined
    || (d.errorCodes !== undefined && d.errorCodes.length > 0)
  )
}

export function EntityMetadataDetails({
  entity,
}: {
  readonly entity: HubEntityRecord
}): React.JSX.Element | null {
  const d = entity.detail
  if (d === undefined || !hasEntityMetadataDetails(entity)) return null

  const hasAvoid = d.avoid !== undefined && d.avoid.length > 0
  const hasLifecycle = d.lifecycle !== undefined && d.lifecycle.length > 0
  const hasTables = d.tables !== undefined && d.tables.length > 0
  const hasOpInfo = d.cliCommand !== undefined || d.httpPath !== undefined
  const hasRuleInfo = d.expression !== undefined || (d.errorCodes !== undefined && d.errorCodes.length > 0)

  return (
    <div className="flex flex-col gap-2.5 text-xs">
      {hasAvoid ? (
        <div className="rounded-lg border border-warning/35 bg-warning/10 p-2.5">
          <div className="mb-1 flex items-center gap-1.5 font-medium text-warning">
            <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span>避免混淆（_Avoid_）</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {d.avoid!.map(item => (
              <span
                className="rounded border border-warning/30 bg-card/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                key={item}
              >
                {item}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {hasLifecycle || hasTables ? (
        <div className="rounded-lg border border-border bg-muted/40 p-2.5">
          {hasLifecycle ? (
            <>
              <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">对象生命周期状态机</div>
              <div className="flex flex-wrap items-center gap-1">
                {d.lifecycle!.map((state, idx) => (
                  <span className="inline-flex items-center gap-1" key={state}>
                    <span className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground ring-1 ring-border">
                      {state}
                    </span>
                    {idx < d.lifecycle!.length - 1 ? (
                      <span aria-hidden="true" className="text-muted-foreground">→</span>
                    ) : null}
                  </span>
                ))}
              </div>
            </>
          ) : null}
          {hasTables ? (
            <div className={`${hasLifecycle ? 'mt-2 border-t border-border/70 pt-2' : ''} flex flex-wrap items-center gap-1.5`}>
              <DatabaseIcon aria-hidden="true" className="size-3 text-muted-foreground" />
              <span className="text-[11px] text-muted-foreground">物理表：</span>
              {d.tables!.map(table => (
                <code className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground" key={table}>
                  {table}
                </code>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {hasOpInfo ? (
        <div className="rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[11px]">
          {d.httpMethod !== undefined && d.httpPath !== undefined ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={d.httpMethod === 'GET' ? 'info' : 'warning'}>{d.httpMethod}</Badge>
              <span className="break-all text-foreground">{d.httpPath}</span>
            </div>
          ) : null}
          {d.cliCommand !== undefined ? (
            <div className="mt-1.5 flex items-center gap-1.5 text-muted-foreground">
              <TerminalIcon aria-hidden="true" className="size-3 shrink-0 text-info" />
              <code className="break-all text-foreground">{d.cliCommand}</code>
            </div>
          ) : null}
          {d.handlerOwner !== undefined || d.skill !== undefined || (d.roles !== undefined && d.roles.length > 0) ? (
            <div className="mt-2 flex flex-wrap gap-1.5 border-t border-border/70 pt-2 font-sans">
              {d.handlerOwner !== undefined ? <Badge variant="secondary">Handler: {d.handlerOwner}</Badge> : null}
              {d.skill !== undefined ? <Badge variant="outline">Skill: {d.skill}</Badge> : null}
              {d.expectedVersions === true ? <Badge variant="outline">需 expectedVersion</Badge> : null}
              {d.idempotency === 'required' ? <Badge variant="outline">需幂等键</Badge> : null}
              {d.previewToken === 'required' ? <Badge variant="warning">需两段确认 Token</Badge> : null}
              {d.roles?.slice(0, 4).map(role => (
                <Badge key={role} variant="secondary">岗位: {role}</Badge>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {hasRuleInfo ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-2.5">
          {d.expression !== undefined ? (
            <code className="block break-all font-mono text-[11px] text-foreground">{d.expression}</code>
          ) : null}
          {d.errorCodes !== undefined && d.errorCodes.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {d.errorCodes.map(code => (
                <Badge key={code} variant="destructive">{code}</Badge>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
