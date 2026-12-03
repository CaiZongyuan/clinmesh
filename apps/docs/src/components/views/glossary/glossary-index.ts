import { useMemo } from 'react'
import CpuIcon from 'kubai-icons-react/line/icons/cpu'
import DatabaseIcon from 'kubai-icons-react/line/icons/database'
import FlaskConicalIcon from 'kubai-icons-react/line/icons/flask'
import StethoscopeIcon from 'kubai-icons-react/line/icons/stethoscope'
import type {
  GlossaryBridgeRelation,
  GlossaryContextId,
  GlossaryContextMeta,
  GlossaryEdge,
  GlossaryProjection,
  GlossarySourceKind,
  GlossaryTermRecord,
} from '../../../../scripts/extractors/extract-glossaries.ts'

export interface ContextVisual {
  readonly id: GlossaryContextId
  readonly shortZh: string
  readonly nameZh: string
  readonly nameEn: string
  readonly badgeVariant: 'info' | 'warning' | 'success' | 'secondary'
  readonly textClass: string
  readonly bgSoftClass: string
  readonly borderClass: string
  readonly borderStrongClass: string
  readonly ringClass: string
  readonly dotClass: string
  readonly Icon: typeof StethoscopeIcon
}

export const CONTEXT_VISUALS: Readonly<Record<GlossaryContextId, ContextVisual>> = {
  'clinical-his': {
    id: 'clinical-his',
    shortZh: '医院业务',
    nameZh: '医院业务域',
    nameEn: 'Clinical HIS',
    badgeVariant: 'info',
    textClass: 'text-info',
    bgSoftClass: 'bg-info/10',
    borderClass: 'border-info/30',
    borderStrongClass: 'border-info',
    ringClass: 'ring-info/40',
    dotClass: 'bg-info',
    Icon: StethoscopeIcon,
  },
  'data-governance': {
    id: 'data-governance',
    shortZh: '数据治理',
    nameZh: '数据资产与治理域',
    nameEn: 'Data Assets & Governance',
    badgeVariant: 'secondary',
    textClass: 'text-primary',
    bgSoftClass: 'bg-primary/10',
    borderClass: 'border-primary/30',
    borderStrongClass: 'border-primary',
    ringClass: 'ring-primary/40',
    dotClass: 'bg-primary',
    Icon: DatabaseIcon,
  },
  simulation: {
    id: 'simulation',
    shortZh: '仿真评测',
    nameZh: '仿真与评测域',
    nameEn: 'Simulation & Evaluation',
    badgeVariant: 'warning',
    textClass: 'text-warning',
    bgSoftClass: 'bg-warning/10',
    borderClass: 'border-warning/30',
    borderStrongClass: 'border-warning',
    ringClass: 'ring-warning/40',
    dotClass: 'bg-warning',
    Icon: FlaskConicalIcon,
  },
  'system-agent': {
    id: 'system-agent',
    shortZh: '系统智能体',
    nameZh: '系统与智能体协作域',
    nameEn: 'System & Agent Collaboration',
    badgeVariant: 'success',
    textClass: 'text-success',
    bgSoftClass: 'bg-success/10',
    borderClass: 'border-success/30',
    borderStrongClass: 'border-success',
    ringClass: 'ring-success/40',
    dotClass: 'bg-success',
    Icon: CpuIcon,
  },
}

export const SOURCE_KIND_LABELS: Readonly<Record<GlossarySourceKind, string>> = {
  core: '核心文档',
  architecture: '架构合同',
  guide: '操作指南',
  decision: '决策记录',
  engineering: '工程规范',
  ontology: '业务本体',
}

export interface GlossaryIndex {
  readonly contextById: ReadonlyMap<GlossaryContextId, GlossaryContextMeta>
  readonly termById: ReadonlyMap<string, GlossaryTermRecord>
  readonly termByLookupKey: ReadonlyMap<string, GlossaryTermRecord>
  readonly relationById: ReadonlyMap<string, GlossaryBridgeRelation>
  readonly outEdgesById: ReadonlyMap<string, readonly GlossaryEdge[]>
  readonly inEdgesById: ReadonlyMap<string, readonly GlossaryEdge[]>
  readonly allEdgesById: ReadonlyMap<string, readonly GlossaryEdge[]>
  readonly crossContextTermIds: ReadonlySet<string>
  readonly confusableTermIds: ReadonlySet<string>
}

export function normalizeTermLookupKey(text: string): string {
  return text.trim().toLowerCase().replace(/[\s_-]+/g, ' ')
}

export function resolveTermParam(
  data: GlossaryProjection,
  rawParam: string | null,
): GlossaryTermRecord | undefined {
  if (rawParam === null || rawParam.trim() === '') return undefined
  const needle = rawParam.trim().toLowerCase()
  const lookupNeedle = normalizeTermLookupKey(rawParam)
  return data.terms.find(
    term =>
      term.id.toLowerCase() === needle
      || normalizeTermLookupKey(term.term) === lookupNeedle,
  )
}

export function useGlossaryIndex(data: GlossaryProjection): GlossaryIndex {
  return useMemo(() => {
    const contextById = new Map<GlossaryContextId, GlossaryContextMeta>()
    for (const ctx of data.contexts) contextById.set(ctx.id, ctx)

    const termById = new Map<string, GlossaryTermRecord>()
    const termByLookupKey = new Map<string, GlossaryTermRecord>()
    for (const term of data.terms) {
      termById.set(term.id, term)
      termByLookupKey.set(normalizeTermLookupKey(term.term), term)
    }

    const relationById = new Map<string, GlossaryBridgeRelation>()
    for (const rel of data.relations) relationById.set(rel.id, rel)

    const outEdgesMap = new Map<string, GlossaryEdge[]>()
    const inEdgesMap = new Map<string, GlossaryEdge[]>()
    const allEdgesMap = new Map<string, GlossaryEdge[]>()
    const crossContextTermIds = new Set<string>()

    for (const edge of data.edges) {
      const src = termById.get(edge.source)
      const dst = termById.get(edge.target)
      if (src === undefined || dst === undefined) continue

      const outList = outEdgesMap.get(edge.source) ?? []
      outList.push(edge)
      outEdgesMap.set(edge.source, outList)

      const inList = inEdgesMap.get(edge.target) ?? []
      inList.push(edge)
      inEdgesMap.set(edge.target, inList)

      const allSrc = allEdgesMap.get(edge.source) ?? []
      allSrc.push(edge)
      allEdgesMap.set(edge.source, allSrc)

      const allDst = allEdgesMap.get(edge.target) ?? []
      allDst.push(edge)
      allEdgesMap.set(edge.target, allDst)

      if (src.context !== dst.context) {
        crossContextTermIds.add(edge.source)
        crossContextTermIds.add(edge.target)
      }
    }

    const confusableTermIds = new Set<string>()
    for (const term of data.terms) {
      if (term.avoid.some(item => item.termId !== undefined)) {
        confusableTermIds.add(term.id)
      }
    }

    return {
      contextById,
      termById,
      termByLookupKey,
      relationById,
      outEdgesById: outEdgesMap,
      inEdgesById: inEdgesMap,
      allEdgesById: allEdgesMap,
      crossContextTermIds,
      confusableTermIds,
    }
  }, [data])
}
