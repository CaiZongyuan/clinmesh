import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ClinMeshOntologyProjection } from '@clinmesh/ontology/projection'
import { PUBLIC_DOC_PAGES, isForbiddenPublicSource, routeToUrlPath } from '../../public-manifest.ts'
import { PORTAL_ROUTES } from '../../src/lib/portal-routes.ts'

export type GlossaryContextId = 'clinical-his' | 'data-governance' | 'simulation' | 'system-agent'

export interface GlossaryContextSection {
  readonly name: string
  readonly termIds: readonly string[]
}

export interface GlossaryContextMeta {
  readonly id: GlossaryContextId
  readonly nameZh: string
  readonly nameEn: string
  readonly path: string
  readonly route: string
  readonly intro: string
  /** One-line scope from GLOSSARY-MAP.md 上下文目录. */
  readonly mapSummary: string
  readonly termCount: number
  readonly sections: readonly GlossaryContextSection[]
}

export interface GlossaryAvoidItem {
  readonly text: string
  /** Set when the avoided phrase is itself a defined term (a confusable pair). */
  readonly termId?: string
}

export interface GlossaryOntologyBinding {
  readonly id: string
  readonly name: string
  readonly alias: string
}

export interface GlossaryBacklink {
  /** Index into GlossaryProjection.files. */
  readonly fileIndex: number
  /** Repo-relative POSIX path to the referencing public doc or ontology YAML. */
  readonly path: string
  /** Hit count (longest-match, so "Encounter" excludes "Encounter Completion"). */
  readonly count: number
  /** 1-based line of first hit. */
  readonly line: number
}

export type GlossarySourceKind = 'core' | 'architecture' | 'guide' | 'decision' | 'engineering' | 'ontology'

export interface GlossarySourceFile {
  readonly path: string
  readonly title: string
  readonly kind: GlossarySourceKind
  /** Base-relative portal route (e.g. `/docs/business`, `/ontology/`) when projected. */
  readonly route?: string
}

export type GlossaryEdgeKind = 'ref' | 'avoid' | 'bridge'

export interface GlossaryEdge {
  readonly source: string
  readonly target: string
  /**
   * ref = 定义中加粗引用；
   * avoid = 「别这么叫」里点名的另一个已定义术语（易混淆对）；
   * bridge = GLOSSARY-MAP.md 上下文关系中显式桥接的跨上下文术语对。
   */
  readonly kind: GlossaryEdgeKind
  /** Set when kind === 'bridge', pointing to GlossaryBridgeRelation.id. */
  readonly relationId?: string
}

export interface GlossaryBridgeRelation {
  readonly id: string
  readonly title: string
  readonly from: GlossaryContextId | 'ontology'
  readonly to: readonly GlossaryContextId[]
  readonly bidirectional: boolean
  /** Raw text with `**X**` marks from GLOSSARY-MAP.md. */
  readonly text: string
  readonly termIds: readonly string[]
}

export interface GlossaryTermRecord {
  readonly id: string
  readonly term: string
  readonly context: GlossaryContextId
  readonly section: string
  /** Raw definition; `**X**` marks references to other terms. */
  readonly definition: string
  readonly avoid: readonly GlossaryAvoidItem[]
  /** Outgoing references (bold mentions in the definition), deduped, self excluded. */
  readonly refs: readonly string[]
  /** 1-based line number in the owning context GLOSSARY.md. */
  readonly line: number
  readonly ontology?: GlossaryOntologyBinding
  readonly backlinks: readonly GlossaryBacklink[]
  readonly totalHits: number
}

export interface GlossaryProjectionStats {
  readonly totalTerms: number
  readonly totalContexts: number
  readonly totalEdges: number
  readonly crossContextTermCount: number
  readonly confusableTermCount: number
  readonly avoidTermCount: number
  readonly ontologyBoundCount: number
  readonly scannedFileCount: number
}

export interface GlossaryProjection {
  readonly mapPath: 'GLOSSARY-MAP.md'
  readonly stats: GlossaryProjectionStats
  readonly contexts: readonly GlossaryContextMeta[]
  readonly terms: readonly GlossaryTermRecord[]
  readonly edges: readonly GlossaryEdge[]
  readonly relations: readonly GlossaryBridgeRelation[]
  readonly files: readonly GlossarySourceFile[]
}

interface ContextSpec {
  readonly id: GlossaryContextId
  readonly nameZh: string
  readonly nameEn: string
  readonly path: string
  readonly fallbackRoute: string
}

const CONTEXT_SPECS: readonly ContextSpec[] = [
  {
    id: 'clinical-his',
    nameZh: '医院业务域',
    nameEn: 'Clinical HIS',
    path: 'docs/glossaries/clinical-his/GLOSSARY.md',
    fallbackRoute: '/docs/glossary-clinical-his',
  },
  {
    id: 'data-governance',
    nameZh: '数据资产与治理域',
    nameEn: 'Data Assets & Governance',
    path: 'docs/glossaries/data-governance/GLOSSARY.md',
    fallbackRoute: '/docs/glossary-data-governance',
  },
  {
    id: 'simulation',
    nameZh: '仿真与评测域',
    nameEn: 'Simulation & Evaluation',
    path: 'docs/glossaries/simulation/GLOSSARY.md',
    fallbackRoute: '/docs/glossary-simulation',
  },
  {
    id: 'system-agent',
    nameZh: '系统与智能体协作域',
    nameEn: 'System & Agent Collaboration',
    path: 'docs/glossaries/system-agent/GLOSSARY.md',
    fallbackRoute: '/docs/glossary-system-agent',
  },
]

const ONTOLOGY_FILE_META: Readonly<Record<string, { readonly title: string; readonly route: string }>> = {
  'm1-object-model.yaml': { title: 'M1 业务对象模型（门诊）', route: PORTAL_ROUTES.ontology },
  'm2-behavior-model.yaml': { title: 'M2 业务动作模型（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'm3-rule-model.yaml': { title: 'M3 业务规则模型（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'm4-scenario-model.yaml': { title: 'M4 自动联动模型（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'm5-actor-model.yaml': { title: 'M5 岗位与授权模型（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'm6-flow-model.yaml': { title: 'M6 跨角色协作流（门诊）', route: PORTAL_ROUTES.workflows },
  'm7-report-model.yaml': { title: 'M7 临床只读视图（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'me-event-model.yaml': { title: 'ME 业务事件模型（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'mi-interface-model.yaml': { title: 'MI 对外契约面（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'mu-ui-model.yaml': { title: 'MU 工作台界面（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'm-mapping-model.yaml': { title: 'MM 存储归属映射（门诊）', route: PORTAL_ROUTES.ontologyModels },
  'bindings.yaml': { title: '门诊本体实现绑定（Bindings）', route: PORTAL_ROUTES.ontologyModels },
  'action-fixtures.yaml': { title: '门诊动作演练夹具（Fixtures）', route: PORTAL_ROUTES.ontologyActions },
}

const ONTOLOGY_ALIAS_OVERRIDES: Readonly<Record<string, string>> = {
  patient: 'patientidentity',
  consultation: 'consultationrecord',
}

interface RawTerm {
  readonly id: string
  readonly term: string
  readonly context: GlossaryContextId
  readonly section: string
  readonly definition: string
  readonly rawAvoids: readonly string[]
  readonly line: number
}

interface TermMatcher {
  readonly regex: RegExp | null
  readonly surfaceToTermId: ReadonlyMap<string, string>
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function readUtf8(absPath: string): string {
  return readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n')
}

function slugifyTerm(term: string): string {
  return term
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function normalizeLookupKey(text: string): string {
  return text.trim().toLowerCase().replace(/[\s_-]+/g, ' ')
}

function normalizeCompactKey(text: string): string {
  return text.trim().toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractBoldMentions(text: string): string[] {
  const result: string[] = []
  const pattern = /\*\*([^*]+)\*\*/g
  let match = pattern.exec(text)
  while (match !== null) {
    const inner = match[1]?.trim()
    if (inner !== undefined && inner !== '') result.push(inner)
    match = pattern.exec(text)
  }
  return result
}

function resolveContextRoute(spec: ContextSpec): string {
  const page = PUBLIC_DOC_PAGES.find(entry => entry.source === spec.path)
  return page !== undefined ? routeToUrlPath(page.route) : spec.fallbackRoute
}

function parseGlossaryFile(
  rootDir: string,
  spec: ContextSpec,
): {
  readonly intro: string
  readonly sections: readonly GlossaryContextSection[]
  readonly terms: readonly RawTerm[]
} {
  const content = readUtf8(resolve(rootDir, spec.path))
  const lines = content.split('\n')

  const introLines: string[] = []
  let seenFirstSection = false
  let currentSection = '总览'
  const sections: { name: string; termIds: string[] }[] = []
  const sectionMap = new Map<string, { name: string; termIds: string[] }>()
  const terms: RawTerm[] = []

  const ensureSection = (name: string): { name: string; termIds: string[] } => {
    const existing = sectionMap.get(name)
    if (existing !== undefined) return existing
    const created = { name, termIds: [] }
    sectionMap.set(name, created)
    sections.push(created)
    return created
  }

  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.startsWith('# ')) {
      index += 1
      continue
    }
    if (line.startsWith('## ')) {
      seenFirstSection = true
      currentSection = line.slice(3).trim()
      ensureSection(currentSection)
      index += 1
      continue
    }

    if (!seenFirstSection) {
      if (line.trim() !== '') introLines.push(line.trim())
      index += 1
      continue
    }

    const termMatch = /^\*\*([^*]+)\*\*\s*[:：]\s*(.*)$/.exec(line.trim())
    if (termMatch !== null) {
      const termName = (termMatch[1] ?? '').trim()
      const inlineDef = (termMatch[2] ?? '').trim()
      const termLine = index + 1
      const defParts: string[] = inlineDef !== '' ? [inlineDef] : []
      const rawAvoids: string[] = []

      index += 1
      while (index < lines.length) {
        const nextLine = lines[index] ?? ''
        const trimmed = nextLine.trim()
        if (trimmed === '' || trimmed.startsWith('## ') || /^\*\*[^*]+\*\*\s*[:：]/.test(trimmed)) {
          break
        }
        const avoidMatch = /^_Avoid_\s*[:：]\s*(.+)$/.exec(trimmed)
        if (avoidMatch !== null) {
          const listStr = avoidMatch[1] ?? ''
          for (const part of listStr.split(/[,，]/)) {
            const clean = part.trim()
            if (clean !== '') rawAvoids.push(clean)
          }
        } else {
          defParts.push(trimmed)
        }
        index += 1
      }

      const id = slugifyTerm(termName)
      ensureSection(currentSection).termIds.push(id)
      terms.push({
        id,
        term: termName,
        context: spec.id,
        section: currentSection,
        definition: defParts.join(' '),
        rawAvoids,
        line: termLine,
      })
      continue
    }

    index += 1
  }

  return {
    intro: introLines.join(' '),
    sections,
    terms,
  }
}

function parseGlossaryMap(
  rootDir: string,
  termIdByLookup: ReadonlyMap<string, string>,
): {
  readonly mapSummaries: ReadonlyMap<GlossaryContextId, string>
  readonly relations: readonly GlossaryBridgeRelation[]
} {
  const content = readUtf8(resolve(rootDir, 'GLOSSARY-MAP.md'))
  const lines = content.split('\n')
  const mapSummaries = new Map<GlossaryContextId, string>()
  const relations: GlossaryBridgeRelation[] = []

  let mode: 'none' | 'directory' | 'relations' = 'none'
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith('## 上下文目录')) {
      mode = 'directory'
      continue
    }
    if (line.startsWith('## 上下文关系')) {
      mode = 'relations'
      continue
    }
    if (line.startsWith('## ')) {
      mode = 'none'
      continue
    }

    if (mode === 'directory' && line.startsWith('- ')) {
      const summaryMatch = /\(([^)]+)\)[：:]\s*(.+)$/.exec(line)
      const summary = summaryMatch?.[2]?.trim() ?? ''
      if (line.includes('clinical-his/GLOSSARY.md')) {
        mapSummaries.set('clinical-his', summary)
      } else if (line.includes('data-governance/GLOSSARY.md')) {
        mapSummaries.set('data-governance', summary)
      } else if (line.includes('simulation/GLOSSARY.md')) {
        mapSummaries.set('simulation', summary)
      } else if (line.includes('system-agent/GLOSSARY.md')) {
        mapSummaries.set('system-agent', summary)
      }
    }

    if (mode === 'relations' && line.startsWith('- **')) {
      const relMatch = /^-\s+\*\*([^*]+)\*\*[：:]\s*(.+)$/.exec(line)
      if (relMatch === null) continue
      const title = (relMatch[1] ?? '').trim()
      const text = (relMatch[2] ?? '').trim()
      const bidirectional = title.includes('↔')

      let from: GlossaryContextId | 'ontology' = 'clinical-his'
      let to: GlossaryContextId[] = []
      if (title.startsWith('Data Assets') && title.includes('Clinical HIS')) {
        from = 'data-governance'
        to = ['clinical-his']
      } else if (title.startsWith('Data Assets') && title.includes('Simulation')) {
        from = 'data-governance'
        to = ['simulation']
      } else if (title.startsWith('Simulation') && title.includes('Clinical HIS')) {
        from = 'simulation'
        to = ['clinical-his']
      } else if (title.startsWith('System & Agent') && title.includes('Clinical HIS')) {
        from = 'system-agent'
        to = ['clinical-his']
      } else if (title.startsWith('System & Agent') && title.includes('Simulation')) {
        from = 'system-agent'
        to = ['simulation']
      } else if (title.startsWith('System & Agent') && title.includes('Data Assets')) {
        from = 'system-agent'
        to = ['data-governance']
      } else if (title.startsWith('Ontology Suite')) {
        from = 'ontology'
        to = ['clinical-his', 'data-governance', 'simulation', 'system-agent']
      }

      const mentions = extractBoldMentions(text)
      const seen = new Set<string>()
      const termIds: string[] = []
      for (const mention of mentions) {
        const tid = termIdByLookup.get(normalizeLookupKey(mention))
        if (tid !== undefined && !seen.has(tid)) {
          seen.add(tid)
          termIds.push(tid)
        }
      }

      relations.push({
        id: `rel-${relations.length + 1}`,
        title,
        from,
        to,
        bidirectional,
        text,
        termIds,
      })
    }
  }

  return { mapSummaries, relations }
}

function buildOntologyLinkMap(
  rootDir: string,
  ontology?: ClinMeshOntologyProjection,
): ReadonlyMap<string, GlossaryOntologyBinding> {
  const map = new Map<string, GlossaryOntologyBinding>()
  let objects: readonly { readonly id: string; readonly name: string; readonly alias: string }[] = []

  if (ontology !== undefined) {
    objects = ontology.businessObjects
  } else {
    const jsonPath = resolve(rootDir, 'apps/docs/.generated/data/outpatient-ontology.json')
    if (existsSync(jsonPath)) {
      try {
        const raw = JSON.parse(readUtf8(jsonPath)) as {
          businessObjects?: readonly { id: string; name: string; alias: string }[]
        }
        objects = raw.businessObjects ?? []
      } catch {
        objects = []
      }
    }
  }

  const sorted = [...objects].sort((a, b) => compareStrings(a.id, b.id))
  for (const obj of sorted) {
    const link: GlossaryOntologyBinding = { id: obj.id, name: obj.name, alias: obj.alias }
    const compact = normalizeCompactKey(obj.name)
    map.set(compact, link)
    const override = ONTOLOGY_ALIAS_OVERRIDES[compact]
    if (override !== undefined) {
      map.set(override, link)
    }
  }
  return map
}

function classifySourceKind(path: string): GlossarySourceKind {
  if (path.startsWith('docs/ontology/')) return 'ontology'
  if (path.startsWith('docs/architecture/')) return 'architecture'
  if (path.startsWith('docs/guides/')) return 'guide'
  if (path.startsWith('docs/decisions/')) return 'decision'
  if (path.startsWith('docs/engineering/')) return 'engineering'
  return 'core'
}

function collectScannableFiles(rootDir: string): GlossarySourceFile[] {
  const glossaryPaths = new Set<string>([
    'GLOSSARY-MAP.md',
    ...CONTEXT_SPECS.map(spec => spec.path),
  ])

  const files: GlossarySourceFile[] = []
  const seen = new Set<string>()

  for (const page of PUBLIC_DOC_PAGES) {
    if (glossaryPaths.has(page.source)) continue
    if (isForbiddenPublicSource(page.source)) continue
    if (seen.has(page.source)) continue
    if (!existsSync(resolve(rootDir, page.source))) continue
    seen.add(page.source)
    files.push({
      path: page.source,
      title: page.title,
      kind: classifySourceKind(page.source),
      route: routeToUrlPath(page.route),
    })
  }

  const ontologyDir = resolve(rootDir, 'docs/ontology/outpatient')
  if (existsSync(ontologyDir)) {
    const yamlNames = readdirSync(ontologyDir)
      .filter(name => name.endsWith('.yaml'))
      .sort(compareStrings)
    for (const name of yamlNames) {
      const relPath = `docs/ontology/outpatient/${name}`
      if (seen.has(relPath) || isForbiddenPublicSource(relPath)) continue
      seen.add(relPath)
      const meta = ONTOLOGY_FILE_META[name]
      files.push({
        path: relPath,
        title: meta?.title ?? `门诊本体 ${name}`,
        kind: 'ontology',
        route: meta?.route ?? PORTAL_ROUTES.ontologyModels,
      })
    }
  }

  return files.sort((a, b) => compareStrings(a.path, b.path))
}

function buildTermMatcher(terms: readonly RawTerm[]): TermMatcher {
  const surfaceToTermId = new Map<string, string>()

  for (const t of terms) {
    surfaceToTermId.set(t.term, t.id)
    // Also index PascalCase form for multi-word terms (e.g. ChargeItem, QueueTask, AuditEvent)
    if (t.term.includes(' ')) {
      const pascal = t.term.replace(/\s+/g, '')
      if (/^[A-Z][A-Za-z0-9]+$/.test(pascal) && !surfaceToTermId.has(pascal)) {
        surfaceToTermId.set(pascal, t.id)
      }
    }
  }

  const surfaces = Array.from(surfaceToTermId.keys()).sort(
    (a, b) => b.length - a.length || compareStrings(a, b),
  )
  if (surfaces.length === 0) {
    return { regex: null, surfaceToTermId }
  }

  const alternation = surfaces.map(escapeRegExp).join('|')
  const regex = new RegExp(`(?<![A-Za-z0-9_-])(?:${alternation})(?![A-Za-z0-9_-])`, 'g')
  return { regex, surfaceToTermId }
}

function scanTextForTerms(
  text: string,
  matcher: TermMatcher,
): Map<string, { count: number; firstLine: number }> {
  const hits = new Map<string, { count: number; firstLine: number }>()
  if (matcher.regex === null) return hits

  const lines = text.split('\n')
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx] ?? ''
    matcher.regex.lastIndex = 0
    let match = matcher.regex.exec(line)
    while (match !== null) {
      const surface = match[0]
      const termId = matcher.surfaceToTermId.get(surface)
      if (termId !== undefined) {
        const prev = hits.get(termId)
        if (prev !== undefined) {
          prev.count += 1
        } else {
          hits.set(termId, { count: 1, firstLine: lineIdx + 1 })
        }
      }
      match = matcher.regex.exec(line)
    }
  }

  return hits
}

/**
 * Deterministically projects the three bounded-context glossaries (`docs/glossaries/*\/GLOSSARY.md`),
 * their relationship map (`GLOSSARY-MAP.md`), optional M1 ontology bindings, and public-only
 * backlinks across `PUBLIC_DOC_PAGES` and `docs/ontology/outpatient/*.yaml`.
 */
export function extractGlossariesProjection(
  rootDir: string,
  ontology?: ClinMeshOntologyProjection,
): GlossaryProjection {
  const parsedByContext = new Map<GlossaryContextId, ReturnType<typeof parseGlossaryFile>>()
  const rawTerms: RawTerm[] = []

  for (const spec of CONTEXT_SPECS) {
    const parsed = parseGlossaryFile(rootDir, spec)
    parsedByContext.set(spec.id, parsed)
    rawTerms.push(...parsed.terms)
  }

  const termIdByLookup = new Map<string, string>()
  const termContextById = new Map<string, GlossaryContextId>()
  for (const t of rawTerms) {
    termIdByLookup.set(normalizeLookupKey(t.term), t.id)
    termContextById.set(t.id, t.context)
  }

  const { mapSummaries, relations } = parseGlossaryMap(rootDir, termIdByLookup)
  const ontologyLinks = buildOntologyLinkMap(rootDir, ontology)
  const files = collectScannableFiles(rootDir)
  const matcher = buildTermMatcher(rawTerms)

  // Scan public docs + outpatient ontology YAMLs for backlinks
  const backlinksByTerm = new Map<string, GlossaryBacklink[]>()
  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex]
    if (file === undefined) continue
    const content = readUtf8(resolve(rootDir, file.path))
    const hits = scanTextForTerms(content, matcher)
    for (const [termId, info] of hits.entries()) {
      const list = backlinksByTerm.get(termId) ?? []
      list.push({
        fileIndex,
        path: file.path,
        count: info.count,
        line: info.firstLine,
      })
      backlinksByTerm.set(termId, list)
    }
  }

  const edgeSet = new Set<string>()
  const edges: GlossaryEdge[] = []
  const addEdge = (edge: GlossaryEdge): void => {
    if (edge.source === edge.target) return
    const key = `${edge.source}|${edge.target}|${edge.kind}`
    if (edgeSet.has(key)) return
    edgeSet.add(key)
    edges.push(edge)
  }

  const terms: GlossaryTermRecord[] = rawTerms.map(raw => {
    const mentions = extractBoldMentions(raw.definition)
    const seenRefs = new Set<string>()
    const refs: string[] = []
    for (const mention of mentions) {
      const targetId = termIdByLookup.get(normalizeLookupKey(mention))
      if (targetId !== undefined && targetId !== raw.id && !seenRefs.has(targetId)) {
        seenRefs.add(targetId)
        refs.push(targetId)
        addEdge({ source: raw.id, target: targetId, kind: 'ref' })
      }
    }

    const avoid: GlossaryAvoidItem[] = raw.rawAvoids.map(text => {
      const matchedId = termIdByLookup.get(normalizeLookupKey(text))
      if (matchedId !== undefined && matchedId !== raw.id) {
        addEdge({ source: raw.id, target: matchedId, kind: 'avoid' })
        return { text, termId: matchedId }
      }
      return { text }
    })

    const backlinks = (backlinksByTerm.get(raw.id) ?? []).sort(
      (a, b) => b.count - a.count || compareStrings(a.path, b.path) || a.line - b.line,
    )
    const totalHits = backlinks.reduce((sum, item) => sum + item.count, 0)
    const ontologyBinding = ontologyLinks.get(normalizeCompactKey(raw.term))

    return {
      id: raw.id,
      term: raw.term,
      context: raw.context,
      section: raw.section,
      definition: raw.definition,
      avoid,
      refs,
      line: raw.line,
      ...(ontologyBinding !== undefined ? { ontology: ontologyBinding } : {}),
      backlinks,
      totalHits,
    }
  })

  // Derive cross-context bridge edges strictly from GLOSSARY-MAP.md clause-level co-mentions
  for (const rel of relations) {
    if (rel.from === 'ontology') continue
    const clauses = rel.text
      .split(/[；;，,]/)
      .map(part => part.trim())
      .filter(part => part !== '')
    for (const clause of clauses) {
      const clauseTermIds = extractBoldMentions(clause)
        .map(mention => termIdByLookup.get(normalizeLookupKey(mention)))
        .filter((tid): tid is string => tid !== undefined)
      const fromTerms = Array.from(
        new Set(clauseTermIds.filter(tid => termContextById.get(tid) === rel.from)),
      ).sort(compareStrings)
      const toTerms = Array.from(
        new Set(
          clauseTermIds.filter(tid => {
            const ctx = termContextById.get(tid)
            return ctx !== undefined && rel.to.includes(ctx)
          }),
        ),
      ).sort(compareStrings)
      for (const src of fromTerms) {
        for (const dst of toTerms) {
          addEdge({ source: src, target: dst, kind: 'bridge', relationId: rel.id })
        }
      }
    }
  }

  edges.sort(
    (a, b) =>
      compareStrings(a.source, b.source)
      || compareStrings(a.target, b.target)
      || compareStrings(a.kind, b.kind)
      || compareStrings(a.relationId ?? '', b.relationId ?? ''),
  )

  const contexts: GlossaryContextMeta[] = CONTEXT_SPECS.map(spec => {
    const parsed = parsedByContext.get(spec.id)
    const sections = parsed?.sections ?? []
    const termCount = sections.reduce((sum, sec) => sum + sec.termIds.length, 0)
    return {
      id: spec.id,
      nameZh: spec.nameZh,
      nameEn: spec.nameEn,
      path: spec.path,
      route: resolveContextRoute(spec),
      intro: parsed?.intro ?? '',
      mapSummary: mapSummaries.get(spec.id) ?? '',
      termCount,
      sections,
    }
  })

  const crossContextTermIds = new Set<string>()
  for (const edge of edges) {
    const srcCtx = termContextById.get(edge.source)
    const dstCtx = termContextById.get(edge.target)
    if (srcCtx !== undefined && dstCtx !== undefined && srcCtx !== dstCtx) {
      crossContextTermIds.add(edge.source)
      crossContextTermIds.add(edge.target)
    }
  }

  let confusableTermCount = 0
  let avoidTermCount = 0
  let ontologyBoundCount = 0
  for (const term of terms) {
    if (term.avoid.length > 0) avoidTermCount += 1
    if (term.avoid.some(item => item.termId !== undefined)) confusableTermCount += 1
    if (term.ontology !== undefined) ontologyBoundCount += 1
  }

  return {
    mapPath: 'GLOSSARY-MAP.md',
    stats: {
      totalTerms: terms.length,
      totalContexts: contexts.length,
      totalEdges: edges.length,
      crossContextTermCount: crossContextTermIds.size,
      confusableTermCount,
      avoidTermCount,
      ontologyBoundCount,
      scannedFileCount: files.length,
    },
    contexts,
    terms,
    edges,
    relations,
    files,
  }
}
