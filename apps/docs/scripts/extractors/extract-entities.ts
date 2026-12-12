import type { ClinMeshOntologyProjection } from '@clinmesh/ontology/projection'
import {
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
  routeToUrlPath,
} from '../../public-manifest.ts'
import { DEFAULT_PORTAL_LABEL_BY_KIND } from '../../src/lib/entity-hub.ts'
import {
  PORTAL_ROUTES,
  toActionPlaygroundUrl,
  toDecisionUrl,
  toGlossaryTermUrl,
  toOntologyObjectUrl,
  toOperationUrl,
} from '../../src/lib/portal-routes.ts'
import type { ArchitectureLayeredProjection } from './extract-architecture.ts'
import type { DecisionCategory, DecisionsProjection } from './extract-decisions.ts'
import type { GlossaryProjection } from './extract-glossaries.ts'
import type { OperationsProjection } from './extract-operations.ts'

export type HubEntityKind =
  | 'object'
  | 'term'
  | 'action'
  | 'rule'
  | 'operation'
  | 'module'
  | 'adr'
  | 'doc'

export type HubRelationKind =
  | 'relates_to'
  | 'defined_by_term'
  | 'term_references'
  | 'belongs_to_object'
  | 'bound_to_operation'
  | 'enforces_rule'
  | 'constrains_object'
  | 'depends_on'
  | 'implemented_in'
  | 'documented_in'
  | 'affects_module'
  | 'mentions_term'
  | 'cites_adr'
  | 'links_to_doc'

export interface HubEntityDetail {
  readonly avoid?: readonly string[]
  readonly section?: string
  readonly fhirResourceType?: string
  readonly fhirOwnership?: string
  readonly lifecycle?: readonly string[]
  readonly tables?: readonly string[]
  readonly behaviorType?: string
  readonly cliCommand?: string
  readonly httpMethod?: string
  readonly httpPath?: string
  readonly mode?: string
  readonly roles?: readonly string[]
  readonly handlerOwner?: string
  readonly skill?: string
  readonly expectedVersions?: boolean
  readonly idempotency?: string
  readonly previewToken?: string
  readonly ruleType?: string
  readonly scope?: string
  readonly expression?: string
  readonly errorCodes?: readonly string[]
  readonly adrDate?: string
  readonly adrCategory?: string
  readonly curatedDocRoute?: string
  readonly moduleKind?: string
  readonly moduleLayer?: string
  readonly moduleDocRoute?: string
  readonly docGroup?: string
}

export interface HubEntityRecord {
  readonly id: string
  readonly kind: HubEntityKind
  readonly title: string
  readonly subtitle?: string
  readonly summary: string
  readonly badges: readonly string[]
  readonly keywords?: readonly string[]
  readonly sourcePath?: string
  readonly sourceAnchor?: string
  readonly portalRoute: string
  readonly portalLabel?: string
  readonly domain?: string
  readonly status?: 'implemented' | 'planned'
  readonly risk?: 'read' | 'write' | 'high-risk-write'
  readonly detail?: HubEntityDetail
}

export interface HubRelationEdge<Endpoint = string> {
  readonly source: Endpoint
  readonly target: Endpoint
  readonly kind: HubRelationKind
  readonly label?: string
}

export type CompactEntityHubProjection = EntityHubProjection<number>

export interface EntityHubProjection<Endpoint = string> {
  readonly stats: {
    readonly totalEntities: number
    readonly totalRelations: number
    readonly countsByKind: Readonly<Record<HubEntityKind, number>>
  }
  readonly entities: readonly HubEntityRecord[]
  readonly relations: readonly HubRelationEdge<Endpoint>[]
  readonly featuredHubIds: readonly string[]
}

export interface ExtractEntityHubInput {
  readonly glossaries: GlossaryProjection
  readonly ontology: ClinMeshOntologyProjection
  readonly operations: OperationsProjection
  readonly architecture: ArchitectureLayeredProjection
  readonly decisions: DecisionsProjection
}

const KIND_ORDER: readonly HubEntityKind[] = [
  'object',
  'term',
  'action',
  'rule',
  'operation',
  'module',
  'adr',
  'doc',
]

const KIND_RANK = new Map<HubEntityKind, number>(KIND_ORDER.map((kind, idx) => [kind, idx]))

const ADR_CATEGORY_LABELS: Readonly<Record<DecisionCategory, string>> = {
  architecture: '架构',
  feature: '特性',
  'bug-fix': '缺陷修复',
  process: '工程流程',
  testing: '测试',
  simplification: '简化',
}

/**
 * Supplemental mapping from M1 aggregate IDs to domain glossary terms whose display names
 * differ from the aggregate's short English name. Every target is verified against `glossaries.terms`.
 */
const OBJECT_TO_TERM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'AGG-ENCOUNTER': ['Encounter'],
  'AGG-PATIENT': ['Patient Identity'],
  'AGG-REGISTRATION': ['Registration'],
  'AGG-QUEUE-TASK': ['Queue Task'],
  'AGG-CONSULTATION': ['Consultation Record'],
  'AGG-DIAGNOSIS': ['Diagnosis Confirmation', 'Diagnosis Draft'],
  'AGG-CLINICAL-DOCUMENT': ['Clinical Document', 'Consultation Record'],
  'AGG-DIAGNOSTIC-REPORT': ['Report Acknowledgement'],
  'AGG-INVESTIGATION-REQUEST': ['Hospital Service'],
  'AGG-CHARGE-ITEM': ['Charge Definition'],
  'AGG-PAYMENT-TRANSACTION': ['Payment', 'Refund'],
  'AGG-PRESCRIPTION': ['Hospital Medication', 'Drug Concept'],
  'AGG-DISPENSE': ['Hospital Medication'],
  'AGG-TRIAGE': ['Queue Task'],
}

const PREFERRED_FEATURED_HUB_IDS: readonly string[] = [
  'obj:AGG-ENCOUNTER',
  'term:command',
  'op:encounter.complete',
  'rule:RULE-COMPLETION-SEVEN-GATES',
  'obj:AGG-CHARGE-ITEM',
  'term:clinician-assistant',
  'mod:apps/server',
  'adr:2026-11-23-outpatient-initial-document-signing-order-gate',
  'doc:architecture-outpatient-workflows',
  'act:BEH-CONSULT-ASK',
]

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function toSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function stripMdInline(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function clip(text: string, maxLen = 200): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`
}

function basenamePosix(path: string): string {
  const clean = path.replaceAll('\\', '/').replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const val of values) {
    if (val === undefined) continue
    const trimmed = val.trim()
    if (trimmed === '') continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function inferModuleFromSourcePath(
  sourcePath: string,
  moduleIdSet: ReadonlySet<string>,
): string | undefined {
  const normalized = sourcePath.replaceAll('\\', '/').replace(/^\.\//, '')
  const parts = normalized.split('/')
  if (parts.length >= 2) {
    const candidate = `${parts[0]}/${parts[1]}`
    if (moduleIdSet.has(candidate)) return candidate
  }
  if (normalized.startsWith('docs/ontology/outpatient') && moduleIdSet.has('docs/ontology/outpatient')) {
    return 'docs/ontology/outpatient'
  }
  return undefined
}

function toArchitectureModuleUrl(moduleId: string): string {
  return `${PORTAL_ROUTES.architecture}?module=${encodeURIComponent(moduleId)}`
}

function safeSourcePath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '').trim()
  if (normalized === '' || isForbiddenPublicSource(normalized)) return undefined
  return normalized
}

/**
 * Pure, zero-duplicate-parsing aggregator that builds the unified Entity Hub graph
 * directly from the 5 authoritative portal projections and `PUBLIC_DOC_PAGES`.
 *
 * Security invariants:
 * - Strictly excludes `FORBIDDEN_PUBLIC_PREFIXES` (never projects `proposed/` or `rejected/` ADRs).
 * - Merges the 6 curated public ADR pages onto their corresponding `adr:` entities to prevent duplication.
 * - Produces byte-identical, deterministically sorted output on repeated runs.
 */
export function extractEntityHubProjection(input: ExtractEntityHubInput): CompactEntityHubProjection {
  return compactEntityHub(buildEntityHubGraph(input))
}

export function compactEntityHub(graph: EntityHubProjection): CompactEntityHubProjection {
  const indices = new Map(graph.entities.map((entity, index) => [entity.id, index]))
  function indexOf(id: string): number {
    const index = indices.get(id)
    if (index === undefined) throw new Error(`Unknown entity hub endpoint: ${id}`)
    return index
  }
  return {
    ...graph,
    relations: graph.relations.map(edge => ({
      ...edge,
      source: indexOf(edge.source),
      target: indexOf(edge.target),
    })),
  }
}

export function buildEntityHubGraph(input: ExtractEntityHubInput): EntityHubProjection {
  const { glossaries, ontology, operations, architecture, decisions } = input

  const entityMap = new Map<string, HubEntityRecord>()
  const addEntity = (entity: HubEntityRecord): void => {
    if (entityMap.has(entity.id)) return
    if (entity.sourcePath !== undefined && isForbiddenPublicSource(entity.sourcePath)) {
      return
    }
    const compactSummary = clip(entity.summary, 110)
    const detailTokens = entity.detail !== undefined
      ? Object.values(entity.detail).flatMap(val => (Array.isArray(val) ? val : typeof val === 'string' ? [val] : []))
      : []
    const haystack = `${entity.id} ${entity.title} ${entity.subtitle ?? ''} ${compactSummary} ${entity.badges.join(' ')} ${entity.domain ?? ''} ${detailTokens.join(' ')}`.toLowerCase()
    const prunedKeywords = (entity.keywords ?? []).filter(kw => !haystack.includes(kw.toLowerCase()))
    const {
      keywords: _rawKeywords,
      portalLabel,
      status,
      ...rest
    } = entity
    const keepPortalLabel = portalLabel !== undefined && portalLabel !== DEFAULT_PORTAL_LABEL_BY_KIND[entity.kind]
    entityMap.set(entity.id, {
      ...rest,
      summary: compactSummary,
      ...(prunedKeywords.length > 0 ? { keywords: prunedKeywords } : {}),
      ...(keepPortalLabel ? { portalLabel } : {}),
      ...(status === 'planned' ? { status } : {}),
    })
  }

  const relationKeySet = new Set<string>()
  const relations: HubRelationEdge[] = []
  const addRelation = (
    source: string,
    target: string,
    kind: HubRelationKind,
    label?: string,
  ): void => {
    if (source === target) return
    if (!entityMap.has(source) || !entityMap.has(target)) return
    const key = `${source}|${target}|${kind}`
    if (relationKeySet.has(key)) return
    relationKeySet.add(key)
    relations.push(label !== undefined && label !== '' ? { source, target, kind, label } : { source, target, kind })
  }

  const pathToEntityId = new Map<string, string>()
  const routeToEntityId = new Map<string, string>()

  // ---------------------------------------------------------------------------
  // 1. Glossary Terms (`term:`) from GlossaryProjection
  // ---------------------------------------------------------------------------
  const glossaryContextById = new Map(glossaries.contexts.map(ctx => [ctx.id, ctx]))
  const termNameToId = new Map<string, string>()

  for (const term of glossaries.terms) {
    const ctx = glossaryContextById.get(term.context)
    const ctxLabel = ctx?.nameZh ?? term.context
    const id = `term:${term.id}`
    const avoidTexts = term.avoid.map(item => item.text)
    const sourcePath = safeSourcePath(ctx?.path)
    const detail: HubEntityDetail = {
      ...(term.section !== '' ? { section: term.section } : {}),
      ...(avoidTexts.length > 0 ? { avoid: avoidTexts } : {}),
    }

    addEntity({
      id,
      kind: 'term',
      title: term.term,
      subtitle: `${ctxLabel}${term.section !== '' ? ` · ${term.section}` : ''}`,
      summary: clip(stripMdInline(term.definition), 200),
      badges: uniqueStrings([ctxLabel, term.section]),
      keywords: uniqueStrings([term.term, term.id, ctxLabel, term.section, ...avoidTexts]),
      ...(sourcePath !== undefined ? { sourcePath, sourceAnchor: `L${term.line}` } : {}),
      portalRoute: toGlossaryTermUrl(term.id),
      portalLabel: '在词典中查看',
      domain: term.context,
      status: 'implemented',
      ...(Object.keys(detail).length > 0 ? { detail } : {}),
    })
    termNameToId.set(term.term.toLowerCase(), id)
  }

  // ---------------------------------------------------------------------------
  // 2. Architecture Modules (`mod:`) from ArchitectureLayeredProjection
  // ---------------------------------------------------------------------------
  const moduleIdSet = new Set<string>()
  const archModuleByDocRoute = new Map<string, (typeof architecture.modules)[number]>()

  for (const mod of architecture.modules) {
    const id = `mod:${mod.id}`
    moduleIdSet.add(mod.id)
    if (mod.docRoute !== undefined && !archModuleByDocRoute.has(mod.docRoute)) {
      archModuleByDocRoute.set(mod.docRoute, mod)
    }
    const sourcePath = safeSourcePath(mod.packagePath)
    const detail: HubEntityDetail = {
      moduleKind: mod.kind,
      moduleLayer: `${mod.layerId} · ${mod.layer}`,
      ...(mod.docRoute !== undefined ? { moduleDocRoute: mod.docRoute } : {}),
    }

    addEntity({
      id,
      kind: 'module',
      title: mod.name,
      subtitle: `${mod.layerId} · ${mod.kind} · ${mod.layer}`,
      summary: clip(mod.summary, 200),
      badges: uniqueStrings([mod.layerId, mod.kind, mod.status]),
      keywords: uniqueStrings([
        mod.id,
        mod.name,
        mod.layerId,
        mod.layer,
        mod.kind,
        mod.packagePath,
        ...(mod.handlerOwners ?? []),
      ]),
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      portalRoute: toArchitectureModuleUrl(mod.id),
      portalLabel: '在分层架构图中查看',
      domain: mod.layer,
      status: mod.status,
      detail,
    })
  }

  // ---------------------------------------------------------------------------
  // 3. Implemented Decisions / ADRs (`adr:`) from DecisionsProjection
  //    Strictly implemented-only; 6 curated public ADRs carry `detail.curatedDocRoute`
  // ---------------------------------------------------------------------------
  const decisionContractRepoPathById = new Map<string, string>()
  const decisionSummaryByRepoPath = new Map<string, (typeof decisions.modules)[number]>()
  for (const modSummary of decisions.modules) {
    if (modSummary.repoPath !== undefined && !isForbiddenPublicSource(modSummary.repoPath)) {
      decisionContractRepoPathById.set(modSummary.id, modSummary.repoPath)
      decisionSummaryByRepoPath.set(modSummary.repoPath, modSummary)
    }
  }

  for (const adr of decisions.decisions) {
    if (adr.status !== 'implemented' || isForbiddenPublicSource(adr.path)) {
      continue
    }
    const id = `adr:${adr.id}`
    const categoryLabel = ADR_CATEGORY_LABELS[adr.category]
    const summaryText = adr.sections.decision?.summary
      ?? adr.sections.problem?.summary
      ?? adr.portalTitle
      ?? adr.title
    const detail: HubEntityDetail = {
      adrDate: adr.date,
      adrCategory: categoryLabel,
      ...(adr.portalRoute !== undefined ? { curatedDocRoute: adr.portalRoute } : {}),
    }

    addEntity({
      id,
      kind: 'adr',
      title: adr.portalTitle ?? adr.title,
      subtitle: `${adr.date} · ${categoryLabel} · 已实现`,
      summary: clip(summaryText, 200),
      badges: uniqueStrings(['已实现', categoryLabel, adr.portalRoute !== undefined ? '公开精选' : undefined]),
      keywords: uniqueStrings([
        adr.id,
        adr.title,
        adr.portalTitle,
        adr.date,
        adr.category,
        categoryLabel,
        ...adr.modules,
      ]),
      sourcePath: adr.path,
      portalRoute: toDecisionUrl(adr.id),
      portalLabel: '在决策时间线中查看',
      domain: adr.category,
      status: 'implemented',
      detail,
    })

    pathToEntityId.set(adr.path, id)
    if (adr.portalRoute !== undefined) {
      routeToEntityId.set(adr.portalRoute, id)
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Public Doc Pages (`doc:`) from PUBLIC_DOC_PAGES
  //    Curated ADRs under `docs/decisions/` are merged onto `adr:` above (no duplication)
  // ---------------------------------------------------------------------------
  const glossaryContextByPath = new Map(glossaries.contexts.map(ctx => [ctx.path, ctx]))

  for (const page of PUBLIC_DOC_PAGES) {
    if (isForbiddenPublicSource(page.source)) continue
    if (page.source.startsWith('docs/decisions/')) continue

    const urlPath = routeToUrlPath(page.route)
    const docSlug = toSlug(page.route.replace(/\.(?:md|mdx)$/, ''))
    const id = `doc:${docSlug}`

    const glossaryCtx = glossaryContextByPath.get(page.source)
    const decisionContract = decisionSummaryByRepoPath.get(page.source)
    const archMod = archModuleByDocRoute.get(urlPath)

    let summary: string
    if (glossaryCtx !== undefined) {
      summary = glossaryCtx.mapSummary !== '' ? glossaryCtx.mapSummary : glossaryCtx.intro
    } else if (page.source === 'GLOSSARY-MAP.md') {
      summary = `四上下文领域词汇表地图，涵盖 ${glossaries.stats.totalContexts} 个限界上下文、${glossaries.stats.totalTerms} 个术语与 ${glossaries.stats.totalEdges} 条术语关系。`
    } else if (archMod !== undefined) {
      summary = `${page.group}：${archMod.summary}`
    } else if (decisionContract !== undefined) {
      summary = `${decisionContract.label}（${page.group}，关联 ${decisionContract.count} 项已实现架构决策）。`
    } else {
      summary = `${page.group} · ClinMesh 公开文档合同（${page.source}）。`
    }

    addEntity({
      id,
      kind: 'doc',
      title: page.title,
      subtitle: `${page.group} · ${urlPath}`,
      summary: clip(summary, 200),
      badges: uniqueStrings([page.nav, page.group]),
      keywords: uniqueStrings([page.title, page.source, urlPath, page.group, page.nav]),
      sourcePath: page.source,
      portalRoute: urlPath,
      portalLabel: '打开公开文档页',
      domain: page.nav,
      status: page.status ?? 'implemented',
      detail: {
        docGroup: page.group,
      },
    })

    pathToEntityId.set(page.source, id)
    routeToEntityId.set(urlPath, id)
  }

  // ---------------------------------------------------------------------------
  // 5. Outpatient Ontology: Objects (`obj:`), Actions (`act:`), Rules (`rule:`)
  // ---------------------------------------------------------------------------
  const fixtureByBehaviorId = new Map<string, string>()
  const fixtureByOperationId = new Map<string, string>()
  for (const fixture of ontology.actionPlayground.fixtures) {
    if (!fixtureByBehaviorId.has(fixture.behaviorId)) {
      fixtureByBehaviorId.set(fixture.behaviorId, fixture.id)
    }
    if (!fixtureByOperationId.has(fixture.operationId)) {
      fixtureByOperationId.set(fixture.operationId, fixture.id)
    }
  }

  for (const obj of ontology.businessObjects) {
    const id = `obj:${obj.id}`
    const tables = uniqueStrings(
      obj.storageMappings.flatMap(mapping => mapping.tableMappings.map(t => t.tableName)),
    )
    const sourcePath = safeSourcePath(obj.sourceRefs[0]?.path ?? obj.docRef?.path)
    const detail: HubEntityDetail = {
      ...(obj.fhirResourceType !== undefined ? { fhirResourceType: obj.fhirResourceType } : {}),
      fhirOwnership: obj.fhirOwnership,
      ...(obj.lifecycle.length > 0 ? { lifecycle: [...obj.lifecycle] } : {}),
      ...(tables.length > 0 ? { tables } : {}),
    }

    addEntity({
      id,
      kind: 'object',
      title: `${obj.alias} (${obj.name})`,
      subtitle: obj.fhirResourceType !== undefined ? `FHIR ${obj.fhirResourceType} · ${obj.id}` : obj.id,
      summary: clip(obj.description ?? obj.displayName, 200),
      badges: uniqueStrings([
        obj.fhirResourceType !== undefined ? `FHIR ${obj.fhirResourceType}` : undefined,
        obj.fhirOwnership,
      ]),
      keywords: uniqueStrings([
        obj.id,
        obj.name,
        obj.alias,
        obj.fhirResourceType,
        ...tables,
        ...obj.tags,
      ]),
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      ...(obj.docRef?.anchor !== undefined && obj.sourceRefs[0] === undefined
        ? { sourceAnchor: obj.docRef.anchor }
        : {}),
      portalRoute: toOntologyObjectUrl(obj.id),
      portalLabel: '在本体视图中查看',
      domain: obj.context,
      status: obj.status === 'planned' ? 'planned' : 'implemented',
      detail,
    })
  }

  for (const act of ontology.models.M2.actions) {
    const id = `act:${act.id}`
    const fixtureId = fixtureByBehaviorId.get(act.id)
      ?? (act.operation !== undefined ? fixtureByOperationId.get(act.operation.id) : undefined)
    const portalRoute = fixtureId !== undefined
      ? toActionPlaygroundUrl({ fixture: fixtureId })
      : toOntologyObjectUrl(act.ownerObjectId)
    const portalLabel = fixtureId !== undefined ? '在动作演练场中演练' : '查看所属业务对象'
    const sourcePath = safeSourcePath(act.sourceRefs[0]?.path ?? act.docRef?.path)
    const detail: HubEntityDetail = {
      behaviorType: act.behaviorType,
      ...(act.operation?.cliCommand !== undefined ? { cliCommand: act.operation.cliCommand } : {}),
      ...(act.operation?.http.method !== undefined ? { httpMethod: act.operation.http.method } : {}),
      ...(act.operation?.http.path !== undefined ? { httpPath: act.operation.http.path } : {}),
      ...(act.operation !== undefined && act.operation.roles.length > 0
        ? { roles: [...act.operation.roles] }
        : {}),
    }

    addEntity({
      id,
      kind: 'action',
      title: act.alias !== '' ? `${act.alias} · ${act.name}` : act.name,
      subtitle: act.operation !== undefined ? `${act.id} → ${act.operation.id}` : act.id,
      summary: clip(act.description ?? act.displayName, 200),
      badges: uniqueStrings([act.behaviorType, act.operation?.risk]),
      keywords: uniqueStrings([
        act.id,
        act.name,
        act.alias,
        act.operation?.id,
        act.operation?.cliCommand,
        ...(act.operation?.roles ?? []),
      ]),
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      ...(act.docRef?.anchor !== undefined && act.sourceRefs[0] === undefined
        ? { sourceAnchor: act.docRef.anchor }
        : {}),
      portalRoute,
      portalLabel,
      status: act.bindingStatus === 'planned' ? 'planned' : 'implemented',
      ...(act.operation?.risk !== undefined ? { risk: act.operation.risk } : {}),
      detail,
    })
  }

  for (const rule of ontology.models.M3.rules) {
    const id = `rule:${rule.id}`
    const sourcePath = safeSourcePath(rule.sourceRefs[0]?.path ?? rule.docRef?.path)
    const detail: HubEntityDetail = {
      ruleType: rule.ruleType,
      scope: rule.scope,
      ...(rule.expression !== '' ? { expression: clip(rule.expression, 180) } : {}),
      ...(rule.errorCodes.length > 0 ? { errorCodes: [...rule.errorCodes] } : {}),
    }

    addEntity({
      id,
      kind: 'rule',
      title: rule.alias !== '' ? `${rule.alias} · ${rule.name}` : rule.name,
      subtitle: `${rule.id} · ${rule.ruleType}`,
      summary: clip(rule.description ?? rule.violationMessage ?? rule.name, 200),
      badges: uniqueStrings([rule.ruleType, rule.scope, rule.errorCodes[0]]),
      keywords: uniqueStrings([rule.id, rule.name, rule.alias, ...rule.errorCodes]),
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      ...(rule.docRef?.anchor !== undefined && rule.sourceRefs[0] === undefined
        ? { sourceAnchor: rule.docRef.anchor }
        : {}),
      portalRoute: PORTAL_ROUTES.ontologyModels,
      portalLabel: '在 11 模型全景中查看',
      status: rule.bindingStatus === 'planned' ? 'planned' : 'implemented',
      detail,
    })
  }

  // ---------------------------------------------------------------------------
  // 6. HIS Operations (`op:`) from OperationsProjection
  // ---------------------------------------------------------------------------
  const catalogSourcePath = safeSourcePath(operations.sources.catalog)

  for (const op of operations.operations) {
    const id = `op:${op.id}`
    const detail: HubEntityDetail = {
      cliCommand: op.cliCommand,
      httpMethod: op.method,
      httpPath: op.path,
      roles: [...op.roles],
      handlerOwner: op.handlerOwner,
      skill: op.skill,
      ...(op.expectedVersions ? { expectedVersions: true } : {}),
      ...(op.idempotency === 'required' ? { idempotency: 'required' } : {}),
      ...(op.previewToken === 'required' ? { previewToken: 'required' } : {}),
    }

    addEntity({
      id,
      kind: 'operation',
      title: op.id,
      subtitle: `${op.method} ${op.path}`,
      summary: clip(op.summary, 200),
      badges: uniqueStrings([op.risk, op.mode, op.skill]),
      keywords: uniqueStrings([
        op.id,
        op.cliCommand,
        op.path,
        op.handlerOwner,
        op.skill,
        op.domainLabel,
        op.commandOperation ?? undefined,
        ...op.roles,
      ]),
      ...(catalogSourcePath !== undefined ? { sourcePath: catalogSourcePath } : {}),
      ...(catalogSourcePath !== undefined && op.catalogLine !== null
        ? { sourceAnchor: `L${op.catalogLine}` }
        : {}),
      portalRoute: toOperationUrl(op.id),
      portalLabel: '在 Operation 目录中查看',
      domain: op.skill,
      status: 'implemented',
      risk: op.risk,
      detail,
    })
  }

  // ---------------------------------------------------------------------------
  // 7. Cross-Layer Semantic Relations (derived strictly from the 5 projections)
  // ---------------------------------------------------------------------------

  // 7a. Glossary term-to-term edges (ref, avoid, bridge) & term -> glossary doc
  for (const edge of glossaries.edges) {
    const label = edge.kind === 'avoid'
      ? '避免混淆'
      : edge.kind === 'bridge'
        ? '跨上下文桥接'
        : undefined
    addRelation(`term:${edge.source}`, `term:${edge.target}`, 'term_references', label)
  }

  for (const term of glossaries.terms) {
    const termEntityId = `term:${term.id}`
    const ctx = glossaryContextById.get(term.context)
    if (ctx !== undefined) {
      const glossaryDocId = pathToEntityId.get(ctx.path)
      if (glossaryDocId !== undefined) {
        addRelation(termEntityId, glossaryDocId, 'documented_in', ctx.nameZh)
      }
    }
    if (term.ontology !== undefined) {
      addRelation(`obj:${term.ontology.id}`, termEntityId, 'defined_by_term', '领域语言')
    }
  }

  // Glossary map links to the 3 bounded-context glossary docs
  const glossaryMapDocId = pathToEntityId.get(glossaries.mapPath)
  if (glossaryMapDocId !== undefined) {
    for (const ctx of glossaries.contexts) {
      const ctxDocId = pathToEntityId.get(ctx.path)
      if (ctxDocId !== undefined) {
        addRelation(glossaryMapDocId, ctxDocId, 'links_to_doc', ctx.nameZh)
      }
    }
  }

  // 7b. Public docs & curated ADRs -> Glossary terms (from precomputed `term.backlinks`)
  const mentionsBySourceDoc = new Map<string, { readonly termEntityId: string; readonly count: number }[]>()
  for (const term of glossaries.terms) {
    const termEntityId = `term:${term.id}`
    let guaranteedForTerm = 0
    for (const backlink of term.backlinks) {
      if (isForbiddenPublicSource(backlink.path)) continue
      const sourceEntityId = pathToEntityId.get(backlink.path)
      if (sourceEntityId === undefined) continue

      // Always keep the top 2 document mentions per term so every referenced term has visible backlinks
      if (guaranteedForTerm < 2) {
        addRelation(sourceEntityId, termEntityId, 'mentions_term', `出现 ${backlink.count} 次`)
        guaranteedForTerm += 1
      }

      let bucket = mentionsBySourceDoc.get(sourceEntityId)
      if (bucket === undefined) {
        bucket = []
        mentionsBySourceDoc.set(sourceEntityId, bucket)
      }
      bucket.push({ termEntityId, count: backlink.count })
    }
  }

  for (const [sourceEntityId, hits] of mentionsBySourceDoc.entries()) {
    const maxTerms = sourceEntityId.startsWith('adr:') ? 8 : 12
    const sorted = [...hits].sort(
      (a, b) => b.count - a.count || compareText(a.termEntityId, b.termEntityId),
    )
    for (const hit of sorted.slice(0, maxTerms)) {
      addRelation(sourceEntityId, hit.termEntityId, 'mentions_term', `出现 ${hit.count} 次`)
    }
  }

  // 7c. Architecture module dependencies & module -> authoritative doc/ADR
  for (const edge of architecture.edges) {
    addRelation(`mod:${edge.from}`, `mod:${edge.to}`, 'depends_on', edge.label)
  }
  for (const mod of architecture.modules) {
    if (mod.docRoute !== undefined) {
      const docEntityId = routeToEntityId.get(mod.docRoute)
      if (docEntityId !== undefined) {
        addRelation(`mod:${mod.id}`, docEntityId, 'documented_in', '架构合同')
      }
    }
  }

  // 7d. Ontology Objects -> Objects, Terms, Docs, Modules
  for (const edge of ontology.objectGraph.edges) {
    const roleLabel = edge.targetRole !== '' ? `${edge.targetRole} (${edge.cardinality})` : edge.associationType
    addRelation(`obj:${edge.source}`, `obj:${edge.target}`, 'relates_to', roleLabel)
  }
  for (const obj of ontology.businessObjects) {
    const objId = `obj:${obj.id}`
    const candidateTerms = new Set<string>([obj.name, ...(OBJECT_TO_TERM_ALIASES[obj.id] ?? [])])
    for (const termName of candidateTerms) {
      const termId = termNameToId.get(termName.toLowerCase())
      if (termId !== undefined) {
        addRelation(objId, termId, 'defined_by_term', '领域语言')
      }
    }
    if (obj.docRef?.path !== undefined) {
      const docId = pathToEntityId.get(obj.docRef.path)
      if (docId !== undefined) addRelation(objId, docId, 'documented_in', '业务合同')
    }
    for (const ref of obj.sourceRefs) {
      const mod = inferModuleFromSourcePath(ref.path, moduleIdSet)
      if (mod !== undefined) addRelation(objId, `mod:${mod}`, 'implemented_in', basenamePosix(ref.path))
    }
    addRelation(objId, 'mod:docs/ontology/outpatient', 'implemented_in', '本体切片')
  }

  // 7e. Ontology Actions -> Objects, Operations, Rules, Docs, Modules
  for (const act of ontology.models.M2.actions) {
    const actId = `act:${act.id}`
    addRelation(actId, `obj:${act.ownerObjectId}`, 'belongs_to_object', '归属对象')
    if (act.operation !== undefined) {
      addRelation(actId, `op:${act.operation.id}`, 'bound_to_operation', act.operation.http.method)
    }
    for (const ruleId of act.invokedRuleIds) {
      addRelation(actId, `rule:${ruleId}`, 'enforces_rule', '执行校验')
    }
    if (act.docRef?.path !== undefined) {
      const docId = pathToEntityId.get(act.docRef.path)
      if (docId !== undefined) addRelation(actId, docId, 'documented_in', '流程合同')
    }
    for (const ref of act.sourceRefs) {
      const mod = inferModuleFromSourcePath(ref.path, moduleIdSet)
      if (mod !== undefined) addRelation(actId, `mod:${mod}`, 'implemented_in', basenamePosix(ref.path))
    }
  }

  // 7f. Ontology Rules -> Objects, Docs, Modules
  for (const rule of ontology.models.M3.rules) {
    const ruleId = `rule:${rule.id}`
    for (const objId of rule.referencedObjectIds) {
      addRelation(ruleId, `obj:${objId}`, 'constrains_object', rule.ruleType)
    }
    if (rule.docRef?.path !== undefined) {
      const docId = pathToEntityId.get(rule.docRef.path)
      if (docId !== undefined) addRelation(ruleId, docId, 'documented_in', '规则合同')
    }
    for (const ref of rule.sourceRefs) {
      const mod = inferModuleFromSourcePath(ref.path, moduleIdSet)
      if (mod !== undefined) addRelation(ruleId, `mod:${mod}`, 'implemented_in', basenamePosix(ref.path))
    }
  }

  // 7g. Operations -> Action (if bound) & Primary Server Owner
  for (const op of operations.operations) {
    const opId = `op:${op.id}`
    addRelation(opId, 'mod:apps/server', 'implemented_in', op.handlerOwner)
    if (op.ontologyAction !== null) {
      addRelation(`act:${op.ontologyAction.id}`, opId, 'bound_to_operation', op.method)
    }
  }

  // 7h. Implemented Decisions -> Decisions (citations), Modules, and Contract Docs
  for (const adr of decisions.decisions) {
    if (adr.status !== 'implemented' || isForbiddenPublicSource(adr.path)) {
      continue
    }
    const adrId = `adr:${adr.id}`

    for (const ref of adr.refs) {
      addRelation(adrId, `adr:${ref.to}`, 'cites_adr', ref.section)
    }
    for (const modId of adr.modules) {
      addRelation(adrId, `mod:${modId}`, 'affects_module')
    }
    for (const contractId of adr.contracts) {
      const repoPath = decisionContractRepoPathById.get(contractId)
      if (repoPath === undefined) continue
      const docId = pathToEntityId.get(repoPath)
      if (docId !== undefined) {
        addRelation(adrId, docId, 'links_to_doc')
      }
    }
    for (const repoPath of adr.paths) {
      if (isForbiddenPublicSource(repoPath)) continue
      const linkedEntityId = pathToEntityId.get(repoPath)
      if (linkedEntityId !== undefined && linkedEntityId.startsWith('doc:')) {
        addRelation(adrId, linkedEntityId, 'links_to_doc')
      } else if (repoPath.startsWith('docs/ontology/outpatient')) {
        addRelation(adrId, 'mod:docs/ontology/outpatient', 'affects_module')
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 8. Deterministic Sorting & Summary Stats
  // ---------------------------------------------------------------------------
  const entities = [...entityMap.values()].sort(
    (a, b) =>
      (KIND_RANK.get(a.kind) ?? 99) - (KIND_RANK.get(b.kind) ?? 99)
      || compareText(a.id, b.id),
  )

  relations.sort(
    (a, b) =>
      compareText(a.source, b.source)
      || compareText(a.target, b.target)
      || compareText(a.kind, b.kind)
      || compareText(a.label ?? '', b.label ?? ''),
  )

  const countsByKind: Record<HubEntityKind, number> = {
    object: 0,
    term: 0,
    action: 0,
    rule: 0,
    operation: 0,
    module: 0,
    adr: 0,
    doc: 0,
  }
  for (const entity of entities) {
    countsByKind[entity.kind] += 1
  }

  const featuredHubIds = PREFERRED_FEATURED_HUB_IDS.filter(id => entityMap.has(id))

  return {
    stats: {
      totalEntities: entities.length,
      totalRelations: relations.length,
      countsByKind,
    },
    entities,
    relations,
    featuredHubIds,
  }
}
