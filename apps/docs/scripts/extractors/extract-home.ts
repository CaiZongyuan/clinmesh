import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ClinMeshOntologyProjection } from '@clinmesh/ontology/projection'
import {
  INTERACTIVE_PORTAL_PAGES,
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
  routeToUrlPath,
  type DocsNavSection,
} from '../../public-manifest.ts'
import { PORTAL_ROUTES } from '../../src/lib/portal-routes.ts'
import type {
  ArchitectureEdge,
  ArchitectureLayeredProjection,
  ArchitectureModuleNode,
} from './extract-architecture.ts'
import type { GlossaryProjection } from './extract-glossaries.ts'

export interface HomePrincipleItem {
  readonly index: number
  readonly title: string
  readonly body: string
  readonly targetBlockId: string
}

export interface HomePortalMetrics {
  readonly objectCount: number
  readonly actionCount: number
  readonly ruleCount: number
  readonly operationCount: number
  readonly glossaryTermCount: number
  readonly glossaryContextCount: number
  readonly workspaceCount: number
  readonly publicDocCount: number
  readonly interactiveViewCount: number
  readonly totalPageCount: number
  readonly boundaryRuleCount: number
  readonly boundaryRulesPassed: number
}

export interface HomeRiskDistribution {
  readonly read: number
  readonly write: number
  readonly highRiskWrite: number
}

export interface HomeSystemBlock {
  readonly id: string
  readonly name: string
  readonly kind: ArchitectureModuleNode['kind']
  readonly layer: ArchitectureModuleNode['layer']
  readonly layerId: ArchitectureModuleNode['layerId']
  readonly status: 'implemented' | 'planned'
  readonly summary: string
  readonly docRoute: string
  readonly extraDocRoutes: readonly string[]
  readonly operationCount?: number
  readonly relatedObjectIds: readonly string[]
  readonly relatedRuleIds: readonly string[]
  readonly sourcePaths: readonly string[]
  readonly entityHubId?: string
}

export interface HomeServerPillar {
  readonly id: string
  readonly parentId: 'apps/server'
  readonly name: string
  readonly tag: string
  readonly summary: string
  readonly docRoute: string
  readonly extraDocRoutes: readonly string[]
  readonly sourcePaths: readonly string[]
  readonly relatedObjectIds: readonly string[]
  readonly relatedRuleIds: readonly string[]
}

export interface HomeSystemEdge {
  readonly from: string
  readonly to: string
  readonly label: string
  readonly kind: ArchitectureEdge['kind']
  readonly status: 'implemented' | 'planned'
}

export interface HomeFlowStep {
  readonly id: string
  readonly name: string
  readonly activityType: string
  readonly roleCode?: string
  readonly roleName?: string
  readonly operationId?: string
  readonly operationSummary?: string
  readonly risk?: string
  readonly cliCommand?: string
  readonly http?: string
  readonly handlerOwner?: string
  readonly ruleRef?: string
}

export interface HomeWorkflowSwimlane {
  readonly roleId: string
  readonly roleCode: string
  readonly roleName: string
  readonly description: string
  readonly abacCondition?: string
  readonly stepIds: readonly string[]
  readonly relatedObjectIds: readonly string[]
  readonly relatedRuleIds: readonly string[]
}

export interface HomeObjectSummary {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly description: string
  readonly fhirOwnership: string
  readonly actionCount: number
  readonly ruleCount: number
  readonly sourcePaths: readonly string[]
}

export interface HomeRuleSummary {
  readonly id: string
  readonly alias: string
  readonly violationMessage: string
  readonly errorCodes: readonly string[]
  readonly docRoute?: string
  readonly sourcePaths: readonly string[]
}

export interface HomeNavTreeItem {
  readonly url: string
  readonly title: string
  readonly group?: string
  readonly kind: 'doc' | 'interactive'
  readonly status?: 'planned'
  readonly readingMinutes?: number
}

export interface HomeNavTreeGroup {
  readonly nav: DocsNavSection
  readonly label: string
  readonly count: number
  readonly items: readonly HomeNavTreeItem[]
}

export interface SystemMapHomeProjection {
  readonly product: {
    readonly what: string
    readonly notWhat: string
    readonly principles: readonly HomePrincipleItem[]
  }
  readonly metrics: HomePortalMetrics
  readonly byRisk: HomeRiskDistribution
  readonly handlerOwnerCounts: readonly { readonly owner: string; readonly count: number }[]
  readonly fhirVersion: string
  readonly fhirResourceCount: number
  readonly blocks: readonly HomeSystemBlock[]
  readonly serverPillars: readonly HomeServerPillar[]
  readonly edges: readonly HomeSystemEdge[]
  readonly workflow: {
    readonly id: string
    readonly name: string
    readonly swimlanes: readonly HomeWorkflowSwimlane[]
    readonly steps: readonly HomeFlowStep[]
  }
  readonly objects: readonly HomeObjectSummary[]
  readonly rules: readonly HomeRuleSummary[]
  readonly navTree: readonly HomeNavTreeGroup[]
}

export interface ExtractSystemMapHomeInput {
  readonly rootDir: string
  readonly architecture: ArchitectureLayeredProjection
  readonly ontology: ClinMeshOntologyProjection
  readonly glossaries: GlossaryProjection
  readonly totalOperations: number
  readonly byRisk: HomeRiskDistribution
}

const LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g
const NAV_SECTION_ORDER: readonly DocsNavSection[] = ['docs', 'workflows', 'ontology', 'architecture', 'ui', 'agent']
const NAV_SECTION_LABELS: Readonly<Record<DocsNavSection, string>> = {
  docs: '文档指南',
  workflows: '医疗工作流',
  ontology: '业务本体',
  architecture: '系统架构',
  ui: 'UI 与组件',
  agent: 'Agent 与操作面',
}

const LAYER_RANK: Readonly<Record<ArchitectureModuleNode['layer'], number>> = {
  client: 0,
  shared: 1,
  server: 2,
  data: 3,
  planned: 4,
}

const BLOCK_ORDER_RANK: Readonly<Record<string, number>> = {
  'apps/web': 0, 'apps/cli': 1, 'apps/docs': 2,
  'packages/contracts': 0, 'packages/core': 1, 'packages/ui': 2, 'packages/ontology': 3, 'packages/data-foundation': 4, 'packages/agent-mirage': 5,
  'apps/server': 0,
  'store/operational-sqlite': 0, 'store/data-catalog-sqlite': 1, 'store/lakehouse-blob': 2, 'store/reference-guideline-sqlite': 3, 'docs/ontology/outpatient': 4,
  'planned/stateless-mcp': 0, 'planned/hospital-wide-ontology': 1,
}

const PRINCIPLE_TARGET_BLOCKS: readonly string[] = [
  'apps/server',
  'server:fhir-outbox',
  'store/operational-sqlite',
  'server:command',
  'docs/ontology/outpatient',
]

const MODULE_EXTRA_DOCS: Readonly<Record<string, readonly string[]>> = {
  'apps/web': [PORTAL_ROUTES.designSystem, '/ui/design', '/architecture/frontend-architecture', PORTAL_ROUTES.agentOverview, '/agent/capabilities'],
  'apps/cli': [PORTAL_ROUTES.operations, PORTAL_ROUTES.traces, PORTAL_ROUTES.agentOverview, '/agent/capabilities', '/agent/integration'],
  'apps/docs': [PORTAL_ROUTES.entityHub, PORTAL_ROUTES.glossary, '/docs/overview', PORTAL_ROUTES.ontology, PORTAL_ROUTES.workflows],
  'packages/contracts': [PORTAL_ROUTES.operations, PORTAL_ROUTES.commandMechanism, '/architecture/fhir-and-commands', PORTAL_ROUTES.ontologyActions],
  'packages/core': ['/architecture/clinical-decision-support', '/architecture/drg-grouping', '/architecture/orders-and-pharmacy', PORTAL_ROUTES.architecture],
  'packages/ui': [PORTAL_ROUTES.designSystem, '/ui/design', '/architecture/frontend-architecture'],
  'packages/ontology': [PORTAL_ROUTES.ontology, PORTAL_ROUTES.ontologyModels, '/docs/business', PORTAL_ROUTES.glossary],
  'packages/data-foundation': ['/docs/data', '/architecture/storage', '/architecture/simulation', '/architecture/decisions/data-foundation-and-golden-case-governance'],
  'packages/agent-mirage': ['/agent/integration', '/docs/data', '/architecture/decisions/data-foundation-and-golden-case-governance'],
  'apps/server': [PORTAL_ROUTES.architecture, PORTAL_ROUTES.commandMechanism, '/architecture/system', '/architecture/storage', '/architecture/fhir-and-commands', '/architecture/outpatient-workflows'],
  'store/operational-sqlite': ['/architecture/storage', PORTAL_ROUTES.commandMechanism, '/architecture/system', '/architecture/simulation'],
  'store/data-catalog-sqlite': ['/docs/data', '/architecture/storage', '/architecture/decisions/data-foundation-and-golden-case-governance'],
  'store/lakehouse-blob': ['/docs/data', '/architecture/storage', '/architecture/decisions/data-foundation-and-golden-case-governance'],
  'store/reference-guideline-sqlite': ['/docs/data', '/architecture/drg-reference-storage', '/architecture/clinical-decision-support'],
  'docs/ontology/outpatient': [PORTAL_ROUTES.ontology, PORTAL_ROUTES.ontologyModels, PORTAL_ROUTES.workflows, '/docs/business', PORTAL_ROUTES.glossary],
  'planned/stateless-mcp': [PORTAL_ROUTES.roadmap, PORTAL_ROUTES.operations, '/agent/integration'],
  'planned/hospital-wide-ontology': [PORTAL_ROUTES.roadmap, PORTAL_ROUTES.ontologyModels, PORTAL_ROUTES.ontology],
}

const MODULE_OBJECTS: Readonly<Record<string, readonly string[]>> = {
  'apps/web': ['AGG-ENCOUNTER', 'AGG-CLINICAL-DOCUMENT', 'AGG-CHARGE-ITEM', 'AGG-PRESCRIPTION'],
  'apps/cli': ['AGG-REGISTRATION', 'AGG-ENCOUNTER', 'AGG-PAYMENT-TRANSACTION', 'AGG-DISPENSE'],
  'packages/contracts': ['AGG-ENCOUNTER', 'AGG-CLINICAL-DOCUMENT', 'AGG-DIAGNOSIS', 'AGG-PAYMENT-TRANSACTION', 'AGG-PRESCRIPTION'],
  'packages/core': ['AGG-PRESCRIPTION', 'AGG-ENCOUNTER', 'AGG-CLINICAL-DOCUMENT'],
  'packages/ontology': ['AGG-ENCOUNTER', 'AGG-REGISTRATION', 'AGG-CLINICAL-DOCUMENT', 'AGG-CHARGE-ITEM', 'AGG-INVESTIGATION-REQUEST', 'AGG-PRESCRIPTION'],
  'apps/server': ['AGG-ENCOUNTER', 'AGG-REGISTRATION', 'AGG-CLINICAL-DOCUMENT', 'AGG-DIAGNOSIS', 'AGG-INVESTIGATION-REQUEST', 'AGG-PAYMENT-TRANSACTION', 'AGG-PRESCRIPTION', 'AGG-DISPENSE'],
  'store/operational-sqlite': ['AGG-ENCOUNTER', 'AGG-CHARGE-ITEM', 'AGG-CLINICAL-DOCUMENT', 'AGG-PAYMENT-TRANSACTION', 'AGG-PATIENT'],
  'docs/ontology/outpatient': ['AGG-REGISTRATION', 'AGG-TRIAGE', 'AGG-CONSULTATION', 'AGG-CLINICAL-DOCUMENT', 'AGG-DIAGNOSIS', 'AGG-INVESTIGATION-REQUEST', 'AGG-DIAGNOSTIC-REPORT', 'AGG-PRESCRIPTION', 'AGG-CHARGE-ITEM', 'AGG-PAYMENT-TRANSACTION', 'AGG-DISPENSE', 'AGG-ENCOUNTER'],
}

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

function readPublicFile(rootDir: string, repoPath: string): string {
  const clean = repoPath.replace(/^\.\//, '')
  if (isForbiddenPublicSource(clean)) return ''
  const full = resolve(rootDir, clean)
  return existsSync(full) ? readFileSync(full, 'utf8').replace(/\r\n/g, '\n') : ''
}

function stripMarkdown(text: string): string {
  return text.replace(LINK_RE, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim()
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.trim()
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

function paragraphAfterHeading(md: string, heading: string, index: number): string {
  const lines = md.split('\n')
  const start = lines.findIndex(line => /^#{1,6} /.test(line) && line.replace(/^#{1,6} /, '').trim() === heading)
  if (start === -1) return ''
  const paragraphs: string[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (/^#{1,6} /.test(line)) break
    if (line.trim() === '' || line.startsWith('|') || line.startsWith('```')) continue
    paragraphs.push(stripMarkdown(line))
  }
  return paragraphs[index] ?? ''
}

function extractProductPrinciples(md: string): HomePrincipleItem[] {
  const lines = md.split('\n')
  const start = lines.findIndex(line => /^#{1,6} /.test(line) && line.replace(/^#{1,6} /, '').trim() === '整体架构')
  const slice = start === -1 ? lines : lines.slice(start + 1)
  const principles: HomePrincipleItem[] = []
  for (const line of slice) {
    if (/^#{1,6} /.test(line)) break
    const match = /^(\d+)\.\s+\*\*(.+?)\*\*\s*(.*)$/.exec(line)
    if (match === null) continue
    const idx = principles.length
    principles.push({
      index: idx + 1,
      title: stripMarkdown(match[2] ?? '').replace(/。$/, ''),
      body: stripMarkdown(match[3] ?? '').replace(/详见.*$/, '').trim(),
      targetBlockId: PRINCIPLE_TARGET_BLOCKS[idx] ?? 'apps/server',
    })
  }
  return principles
}

function estimateReadingMinutes(md: string): number {
  const plain = md.replace(/```[\s\S]*?```/g, '').replace(LINK_RE, '$1')
  return Math.max(2, Math.round(plain.length / 450))
}

function sanitizePublicPaths(rootDir: string, paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of paths) {
    const clean = raw.replaceAll('\\', '/').replace(/^\.\//, '')
    if (clean === '' || seen.has(clean) || isForbiddenPublicSource(clean)) continue
    if (!existsSync(resolve(rootDir, clean))) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function buildServerPillars(
  rootDir: string,
  architecture: ArchitectureLayeredProjection,
  validObjectIds: ReadonlySet<string>,
  validRuleIds: ReadonlySet<string>,
): HomeServerPillar[] {
  const ownerMap = new Map(architecture.handlerOwnerCounts.map(item => [item.owner, item.count]))
  const wfCount = ownerMap.get('WorkflowService') ?? 0
  const ipCount = ownerMap.get('InpatientService') ?? 0
  const filterObjs = (ids: readonly string[]) => ids.filter(id => validObjectIds.has(id))
  const filterRules = (ids: readonly string[]) => ids.filter(id => validRuleIds.has(id))

  return [
    {
      id: 'server:identity',
      parentId: 'apps/server',
      name: 'IdentityService · 身份与岗位授权',
      tag: '10 合成岗位 + 单岗位 Grant',
      summary: '实时重验 Better Auth 会话、Workspace/Epoch 活动上下文与短期单岗位 Agent Capability Grant，禁止跨岗位越权与模拟私有事实泄漏。',
      docRoute: '/architecture/security-and-reliability',
      extraDocRoutes: ['/agent/integration', '/agent/capabilities', PORTAL_ROUTES.agentOverview],
      sourcePaths: sanitizePublicPaths(rootDir, ['apps/server/src/modules/identity/application/identity-service.ts']),
      relatedObjectIds: filterObjs(['AGG-ENCOUNTER', 'AGG-REGISTRATION']),
      relatedRuleIds: filterRules(['RULE-DOCTOR-RESPONSIBILITY-BINDING', 'RULE-CONSULT-LEAK-EXIT-GUARD']),
    },
    {
      id: 'server:command',
      parentId: 'apps/server',
      name: 'CommandExecutor · 事务与幂等内核',
      tag: 'BEGIN IMMEDIATE · CAS · 审计',
      summary: '所有入口共享的写入总闸：单次短事务内原子提交业务事实、expected version 校验、幂等回执、audit_log、Action Trace 与 outbox。',
      docRoute: PORTAL_ROUTES.commandMechanism,
      extraDocRoutes: ['/architecture/storage', '/architecture/fhir-and-commands', '/architecture/security-and-reliability'],
      sourcePaths: sanitizePublicPaths(rootDir, ['apps/server/src/kernel/command-executor.ts']),
      relatedObjectIds: filterObjs(['AGG-PAYMENT-TRANSACTION', 'AGG-CLINICAL-DOCUMENT', 'AGG-ENCOUNTER']),
      relatedRuleIds: filterRules(['RULE-PAY-UNKNOWN-RECOVER-ONLY', 'RULE-REG-CONCURRENT-MUTEX']),
    },
    {
      id: 'server:services',
      parentId: 'apps/server',
      name: '业务应用服务 · Workflow / Inpatient',
      tag: `Workflow ${wfCount} · Inpatient ${ipCount}`,
      summary: '聚合门诊（挂号/分诊/问诊/病历/诊断/医技/处方/收退费）与住院（入科/床位/医嘱/手术 PCI/出区/病案/DRG）的全部业务状态机与门禁。',
      docRoute: '/architecture/clinical-workflows',
      extraDocRoutes: ['/architecture/outpatient-workflows', '/architecture/inpatient-workflows', '/architecture/orders-and-pharmacy', PORTAL_ROUTES.workflows],
      sourcePaths: sanitizePublicPaths(rootDir, ['apps/server/src/modules/outpatient/application/outpatient-service.ts', 'apps/server/src/modules/inpatient/application/inpatient-service.ts']),
      relatedObjectIds: filterObjs(['AGG-ENCOUNTER', 'AGG-CLINICAL-DOCUMENT', 'AGG-DIAGNOSIS', 'AGG-INVESTIGATION-REQUEST', 'AGG-PRESCRIPTION', 'AGG-CHARGE-ITEM']),
      relatedRuleIds: filterRules(['RULE-DOC-SIGNED-ORDER-GATE', 'RULE-DIAG-CONFIRMED-ORDER-GATE', 'RULE-COMPLETION-SEVEN-GATES', 'RULE-RX-SINGLE-SOURCE-AND-SAFETY']),
    },
    {
      id: 'server:fhir-outbox',
      parentId: 'apps/server',
      name: 'FHIR R5 只读面 + 持久 Outbox',
      tag: `R5 ${architecture.stats.fhirVersion} · ${architecture.stats.fhirResourceCount} 资源 · LIS/支付`,
      summary: '对外提供严格声明能力的只读 FHIR R5 read/vread/history/白名单 Search；事务外由持久 OutboxDispatcher 驱动 LIS、放射、病理与支付模拟器回写。',
      docRoute: '/architecture/fhir-and-commands',
      extraDocRoutes: ['/architecture/examinations-and-reports', '/architecture/storage', PORTAL_ROUTES.operations],
      sourcePaths: sanitizePublicPaths(rootDir, ['apps/server/src/kernel/outbox-dispatcher.ts', 'apps/server/src/modules/billing/application/outpatient-investigation-billing.ts']),
      relatedObjectIds: filterObjs(['AGG-DIAGNOSTIC-REPORT', 'AGG-INVESTIGATION-REQUEST', 'AGG-DISPENSE']),
      relatedRuleIds: filterRules(['RULE-INV-PREPAID-RELEASE-GATE', 'RULE-PHARMACY-DISPENSE-ELIGIBILITY']),
    },
  ]
}

/**
 * Deterministically builds the compact (< 60 KB) projection for the 1A System Map & Docs Entry view.
 * Zero duplicate parsing: reuses pre-extracted architecture, ontology, and glossary projections,
 * lightly reading `docs/PRODUCT.md` and public allowlist manifest metadata only.
 */
export function extractSystemMapHomeProjection(input: ExtractSystemMapHomeInput): SystemMapHomeProjection {
  const { rootDir, architecture, ontology, glossaries, totalOperations, byRisk } = input

  // 1. Build public doc route lookup & full portal navTree from public-manifest.ts
  const docRouteBySource = new Map<string, string>()
  const navBuckets = new Map<DocsNavSection, { readonly order: number; readonly item: HomeNavTreeItem }[]>()
  for (const section of NAV_SECTION_ORDER) navBuckets.set(section, [])

  let publicDocCount = 0
  for (const page of PUBLIC_DOC_PAGES) {
    if (isForbiddenPublicSource(page.source)) continue
    const url = routeToUrlPath(page.route)
    docRouteBySource.set(page.source, url)
    publicDocCount += 1
    navBuckets.get(page.nav)?.push({
      order: page.order,
      item: {
        url,
        title: page.title,
        group: page.group,
        kind: 'doc',
        ...(page.status === 'planned' ? { status: 'planned' } : {}),
        readingMinutes: estimateReadingMinutes(readPublicFile(rootDir, page.source)),
      },
    })
  }

  let interactiveViewCount = 0
  for (const page of INTERACTIVE_PORTAL_PAGES) {
    if (page.template === 'landing' || page.nav === 'home') continue
    interactiveViewCount += 1
    navBuckets.get(page.nav)?.push({
      order: page.order,
      item: {
        url: routeToUrlPath(page.route),
        title: page.title,
        kind: 'interactive',
      },
    })
  }

  const navTree: HomeNavTreeGroup[] = NAV_SECTION_ORDER.map(nav => {
    const items = [...(navBuckets.get(nav) ?? [])]
      .sort((a, b) => a.order - b.order || compareStrings(a.item.url, b.item.url))
      .map(entry => entry.item)
    return { nav, label: NAV_SECTION_LABELS[nav], count: items.length, items }
  })

  // 2. Lightly parse `docs/PRODUCT.md` for orientation ("是什么 / 不是什么") & 5 principles
  const productMd = readPublicFile(rootDir, 'docs/PRODUCT.md')
  const productWhat = paragraphAfterHeading(productMd, 'ClinMesh 是什么', 0)
  const productNotWhat = paragraphAfterHeading(productMd, 'ClinMesh 是什么', 1).replace(/；明确不做的范围见.*$/, '。')
  const principles = extractProductPrinciples(productMd)

  // 3. Compact M1 objects & M3 rules from pre-extracted ontology (zero YAML re-parsing)
  const objects: HomeObjectSummary[] = [...ontology.businessObjects]
    .sort((a, b) => compareStrings(a.id, b.id))
    .map(obj => ({
      id: obj.id,
      name: obj.name,
      alias: obj.alias,
      description: truncateText(obj.description ?? '', 110),
      fhirOwnership: obj.fhirOwnership,
      actionCount: obj.actions.length,
      ruleCount: obj.rules.length,
      sourcePaths: sanitizePublicPaths(rootDir, obj.sourceRefs.map(ref => ref.path)).slice(0, 2),
    }))
  const objectById = new Map(objects.map(obj => [obj.id, obj]))
  const validObjectIds = new Set(objects.map(obj => obj.id))

  const rules: HomeRuleSummary[] = [...ontology.models.M3.rules]
    .sort((a, b) => compareStrings(a.id, b.id))
    .map(rule => {
      const docRoute = rule.docRef !== undefined ? docRouteBySource.get(rule.docRef.path) : undefined
      return {
        id: rule.id,
        alias: rule.alias,
        violationMessage: truncateText(rule.violationMessage ?? rule.description ?? '', 140),
        errorCodes: [...rule.errorCodes].sort(compareStrings),
        ...(docRoute !== undefined ? { docRoute } : {}),
        sourcePaths: sanitizePublicPaths(rootDir, rule.sourceRefs.map(ref => ref.path)).slice(0, 2),
      }
    })
  const validRuleIds = new Set(rules.map(rule => rule.id))
  const topRuleIds = rules.slice(0, 6).map(rule => rule.id)

  // 4. Architecture layered blocks, 4 server sub-pillars & edges (reused from architecture projection)
  const blocks: HomeSystemBlock[] = [...architecture.modules]
    .sort((a, b) => {
      const layerDiff = LAYER_RANK[a.layer] - LAYER_RANK[b.layer]
      if (layerDiff !== 0) return layerDiff
      const rankDiff = (BLOCK_ORDER_RANK[a.id] ?? 99) - (BLOCK_ORDER_RANK[b.id] ?? 99)
      return rankDiff !== 0 ? rankDiff : compareStrings(a.id, b.id)
    })
    .map(mod => {
      const relatedObjectIds = (MODULE_OBJECTS[mod.id] ?? []).filter(id => validObjectIds.has(id))
      const relatedRuleIds =
        mod.id === 'apps/server' || mod.id === 'docs/ontology/outpatient' || mod.id === 'packages/ontology'
          ? topRuleIds
          : []
      const candidateSources: string[] = []
      if (mod.packagePath !== undefined) candidateSources.push(mod.packagePath)
      for (const objId of relatedObjectIds.slice(0, 2)) {
        const obj = objectById.get(objId)
        if (obj?.sourcePaths[0] !== undefined) candidateSources.push(obj.sourcePaths[0])
      }
      const docRoute = mod.docRoute ?? PORTAL_ROUTES.architecture
      const extraDocRoutes = (MODULE_EXTRA_DOCS[mod.id] ?? [PORTAL_ROUTES.architecture]).filter(r => r !== docRoute)
      return {
        id: mod.id,
        name: mod.name,
        kind: mod.kind,
        layer: mod.layer,
        layerId: mod.layerId,
        status: mod.status,
        summary: truncateText(mod.summary, 110),
        docRoute,
        extraDocRoutes,
        ...(mod.operationCount !== undefined ? { operationCount: mod.operationCount } : {}),
        relatedObjectIds,
        relatedRuleIds,
        sourcePaths: sanitizePublicPaths(rootDir, candidateSources),
        ...(mod.status === 'implemented' ? { entityHubId: `mod:${mod.id}` } : {}),
      }
    })

  const serverPillars = buildServerPillars(rootDir, architecture, validObjectIds, validRuleIds)
  const edges: HomeSystemEdge[] = [...architecture.edges]
    .map(edge => ({ from: edge.from, to: edge.to, label: edge.label, kind: edge.kind, status: edge.status }))
    .sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to) || compareStrings(a.kind, b.kind) || compareStrings(a.label, b.label))

  // 5. Outpatient primary workflow (6 swimlanes + steps) derived directly from ontology M6/M5/M2/M3
  const primaryFlow = ontology.workflows[0]
  const roleByCode = new Map(ontology.models.M5.roles.map(role => [role.roleCode, role]))
  const actionById = new Map(ontology.models.M2.actions.map(action => [action.id, action]))
  const automationById = new Map(ontology.models.M4.automations.map(auto => [auto.id, auto]))

  const steps: HomeFlowStep[] = (primaryFlow?.steps ?? []).map(step => ({
    id: step.id,
    name: step.name,
    activityType: step.activityType,
    ...(step.roleCode !== undefined ? { roleCode: step.roleCode } : {}),
    ...(step.roleName !== undefined ? { roleName: step.roleName } : {}),
    ...(step.ruleRef !== undefined ? { ruleRef: step.ruleRef } : {}),
    ...(step.operation !== undefined
      ? {
          operationId: step.operation.id,
          operationSummary: truncateText(step.operation.summary, 110),
          risk: step.operation.risk,
          cliCommand: step.operation.cliCommand,
          http: `${step.operation.http.method} ${step.operation.http.path}`,
          handlerOwner: step.operation.handlerOwner,
        }
      : {}),
  }))

  const swimlanes: HomeWorkflowSwimlane[] = (primaryFlow?.swimlanes ?? []).map(lane => {
    const rolePolicy = roleByCode.get(lane.roleCode)
    const directStepIds = (primaryFlow?.steps ?? [])
      .filter(step => step.roleCode === lane.roleCode || (lane.roleCode === 'lis-system' && step.id === 'ACT-LIS-AUTO-REPORT'))
      .map(step => step.id)

    const objSet = new Set<string>()
    for (const obj of ontology.businessObjects) {
      if (obj.authorizedRoles.some(r => r.roleCode === lane.roleCode)) objSet.add(obj.id)
    }
    const ruleSet = new Set<string>()
    for (const step of primaryFlow?.steps ?? []) {
      if (!directStepIds.includes(step.id)) continue
      if (step.ruleRef !== undefined && validRuleIds.has(step.ruleRef)) ruleSet.add(step.ruleRef)
      if (step.behaviorRef !== undefined) {
        const act = actionById.get(step.behaviorRef)
        if (act !== undefined) {
          if (validObjectIds.has(act.ownerObjectId)) objSet.add(act.ownerObjectId)
          for (const ruleId of act.invokedRuleIds) if (validRuleIds.has(ruleId)) ruleSet.add(ruleId)
        }
      }
      if (step.automationRef !== undefined) {
        const auto = automationById.get(step.automationRef)
        if (auto !== undefined) {
          for (const objId of auto.involvedObjectIds) if (validObjectIds.has(objId)) objSet.add(objId)
        }
      }
    }
    if (rolePolicy !== undefined) {
      for (const actionId of rolePolicy.allowedActionIds) {
        const act = actionById.get(actionId)
        if (act === undefined) continue
        if (validObjectIds.has(act.ownerObjectId)) objSet.add(act.ownerObjectId)
        for (const ruleId of act.invokedRuleIds) if (validRuleIds.has(ruleId)) ruleSet.add(ruleId)
      }
    }
    if (lane.roleCode === 'lis-system' && validRuleIds.has('RULE-INV-PREPAID-RELEASE-GATE')) {
      ruleSet.add('RULE-INV-PREPAID-RELEASE-GATE')
    }

    return {
      roleId: lane.roleId,
      roleCode: lane.roleCode,
      roleName: lane.roleName,
      description: truncateText(
        rolePolicy?.description ?? `${lane.roleName} 仅在活动 Workspace/Epoch 内操作本岗位授权动作，经共享 CommandExecutor 留痕。`,
        130,
      ),
      ...(lane.abacCondition !== undefined ? { abacCondition: lane.abacCondition } : {}),
      stepIds: directStepIds,
      relatedObjectIds: [...objSet].sort(compareStrings),
      relatedRuleIds: [...ruleSet].sort(compareStrings),
    }
  })

  const handlerOwnerCounts = [...architecture.handlerOwnerCounts].sort(
    (a, b) => b.count - a.count || compareStrings(a.owner, b.owner),
  )

  return {
    product: { what: productWhat, notWhat: productNotWhat, principles },
    metrics: {
      objectCount: ontology.meta.counts.businessObjects,
      actionCount: ontology.meta.counts.actions,
      ruleCount: ontology.meta.counts.rules,
      operationCount: totalOperations,
      glossaryTermCount: glossaries.stats.totalTerms,
      glossaryContextCount: glossaries.stats.totalContexts,
      workspaceCount: architecture.stats.workspaceCount,
      publicDocCount,
      interactiveViewCount,
      totalPageCount: publicDocCount + interactiveViewCount,
      boundaryRuleCount: architecture.boundaryRules.length,
      boundaryRulesPassed: architecture.boundaryRules.filter(rule => rule.passed).length,
    },
    byRisk: { read: byRisk.read, write: byRisk.write, highRiskWrite: byRisk.highRiskWrite },
    handlerOwnerCounts,
    fhirVersion: architecture.stats.fhirVersion,
    fhirResourceCount: architecture.stats.fhirResourceCount,
    blocks,
    serverPillars,
    edges,
    workflow: {
      id: primaryFlow?.id ?? 'FLOW-OUTPATIENT-WALKIN-CLOSED-LOOP',
      name: primaryFlow?.name ?? '现场普通门诊端到端跨角色协作流',
      swimlanes,
      steps,
    },
    objects,
    rules,
    navTree,
  }
}
