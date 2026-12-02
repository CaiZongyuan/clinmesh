import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  PUBLIC_DOC_PAGES,
  SANITIZED_PUBLIC_DATA_SOURCES,
  isForbiddenPublicSource,
  routeToUrlPath,
} from '../../public-manifest.ts'

export type DecisionCategory =
  | 'architecture'
  | 'feature'
  | 'bug-fix'
  | 'simplification'
  | 'process'
  | 'testing'

export type DecisionModuleGroup = 'code' | 'contract' | 'docs'

export interface DecisionSection {
  /** Plain-text summary for collapsed previews, search, roadmap excerpts, and entity hub. */
  readonly summary: string
  /** Concise plain-text bullet/paragraph breakdown for inline expansion (empty when summary covers full text). */
  readonly points: readonly string[]
  /** Original plain-text character count of this section. */
  readonly chars: number
}

export interface DecisionSections {
  readonly problem?: DecisionSection
  readonly decision?: DecisionSection
  readonly alternatives?: DecisionSection
  readonly consequences?: DecisionSection
}

export interface DecisionRef {
  /** Target implemented decision id (filename without `.md`). */
  readonly to: string
  /** Original section heading where the reference occurred (e.g. `Decision`). */
  readonly section: string
}

export interface DecisionGitHubRef {
  readonly kind: 'issue' | 'pr'
  readonly number: number
  readonly url: string
}

export interface DecisionRecord {
  /** Filename stem, e.g. `2026-11-29-interactive-docs-ontology-portal`. */
  readonly id: string
  /** Repo-relative POSIX path, strictly under `docs/decisions/implemented/`. */
  readonly path: string
  /** ISO date `YYYY-MM-DD`. */
  readonly date: string
  /** Month bucket `YYYY-MM`. */
  readonly month: string
  readonly category: DecisionCategory
  readonly status: 'implemented'
  readonly title: string
  /** Curated full-text portal route (base-relative) if listed in `PUBLIC_DOC_PAGES`. */
  readonly portalRoute?: string
  /** Curated display title from `PUBLIC_DOC_PAGES` when `portalRoute` is present. */
  readonly portalTitle?: string
  readonly sections: DecisionSections
  /** Verified existing public repo-relative paths referenced by this decision. */
  readonly paths: readonly string[]
  /** Workspace code packages impacted (e.g. `apps/server`, `packages/ui`). */
  readonly modules: readonly string[]
  /** Architecture contract / governance docs impacted (e.g. `arch:inpatient-workflows`, `doc:DESIGN`). */
  readonly contracts: readonly string[]
  readonly githubRefs: readonly DecisionGitHubRef[]
  readonly issues: readonly number[]
  /** Outgoing cross-ADR references (strictly targeting implemented decisions). */
  readonly refs: readonly DecisionRef[]
  /** Incoming cross-ADR references (strictly from implemented decisions). */
  readonly refBy: readonly DecisionRef[]
  /** Total plain-text character count across the four sections. */
  readonly chars: number
}

export interface DecisionMonthBucket {
  /** Month key `YYYY-MM`. */
  readonly id: string
  /** Display label, e.g. `2026年11月`. */
  readonly label: string
  readonly count: number
  readonly byCategory: Readonly<Record<DecisionCategory, number>>
}

export interface DecisionModuleSummary {
  readonly id: string
  readonly label: string
  readonly shortLabel: string
  readonly group: DecisionModuleGroup
  /** Whether the module path currently exists in the repo working tree (false = historical mention). */
  readonly exists: boolean
  readonly count: number
  readonly repoPath?: string
}

export interface DecisionsStats {
  readonly total: number
  readonly curatedCount: number
  readonly totalEdges: number
  readonly connectedCount: number
  readonly byCategory: Readonly<Record<DecisionCategory, number>>
}

export interface DecisionsProjection {
  /** All implemented decisions sorted newest first (`date DESC`, `id ASC`). */
  readonly decisions: readonly DecisionRecord[]
  /** Impacted workspace packages & contract docs sorted by `count DESC`, `id ASC`. */
  readonly modules: readonly DecisionModuleSummary[]
  /** Chronological monthly buckets (`id ASC`). */
  readonly months: readonly DecisionMonthBucket[]
  readonly stats: DecisionsStats
}

const REPO_SLUG = 'CaiZongyuan/clinmesh'
const ISSUE_BASE_URL = `https://github.com/${REPO_SLUG}/issues/`
const PR_BASE_URL = `https://github.com/${REPO_SLUG}/pull/`

const IMPLEMENTED_PREFIX = `${SANITIZED_PUBLIC_DATA_SOURCES.implementedDecisionsDir}/`

const VALID_CATEGORIES = new Set<DecisionCategory>([
  'architecture',
  'feature',
  'bug-fix',
  'simplification',
  'process',
  'testing',
])

type SectionSlot = keyof DecisionSections

const SECTION_SLOT_BY_HEADING: Readonly<Record<string, SectionSlot>> = {
  Problem: 'problem',
  Decision: 'decision',
  'Alternatives considered': 'alternatives',
  Consequences: 'consequences',
}

const SECTION_BUDGET: Readonly<
  Record<SectionSlot, { readonly summaryMax: number; readonly maxPoints: number; readonly pointMax: number }>
> = {
  problem: { summaryMax: 240, maxPoints: 2, pointMax: 145 },
  decision: { summaryMax: 160, maxPoints: 4, pointMax: 140 },
  alternatives: { summaryMax: 130, maxPoints: 3, pointMax: 125 },
  consequences: { summaryMax: 170, maxPoints: 3, pointMax: 125 },
}

interface ModuleCatalogEntry {
  readonly label: string
  readonly shortLabel: string
  readonly group: DecisionModuleGroup
  readonly repoPath?: string
}

const MODULE_CATALOG: Readonly<Record<string, ModuleCatalogEntry>> = {
  'apps/server': { label: '服务端内核 (apps/server)', shortLabel: 'apps/server', group: 'code', repoPath: 'apps/server' },
  'apps/web': { label: '临床工作台 (apps/web)', shortLabel: 'apps/web', group: 'code', repoPath: 'apps/web' },
  'apps/cli': { label: 'Agent CLI 与技能 (apps/cli)', shortLabel: 'apps/cli', group: 'code', repoPath: 'apps/cli' },
  'apps/docs': { label: '文档与本体门户 (apps/docs)', shortLabel: 'apps/docs', group: 'code', repoPath: 'apps/docs' },
  'packages/contracts': { label: '操作与协议契约 (packages/contracts)', shortLabel: 'packages/contracts', group: 'code', repoPath: 'packages/contracts' },
  'packages/core': { label: '领域共享内核 (packages/core)', shortLabel: 'packages/core', group: 'code', repoPath: 'packages/core' },
  'packages/ui': { label: '临床 UI 组件库 (packages/ui)', shortLabel: 'packages/ui', group: 'code', repoPath: 'packages/ui' },
  'packages/ontology': { label: '业务本体引擎 (packages/ontology)', shortLabel: 'packages/ontology', group: 'code', repoPath: 'packages/ontology' },
  'packages/data-foundation': { label: '统一数据底座 (packages/data-foundation)', shortLabel: 'packages/data-foundation', group: 'code', repoPath: 'packages/data-foundation' },
  'packages/agent-mirage': { label: '可选 Mirage 探索适配 (packages/agent-mirage)', shortLabel: 'packages/agent-mirage', group: 'code', repoPath: 'packages/agent-mirage' },
  scripts: { label: '工程门禁与 CI (scripts)', shortLabel: 'scripts', group: 'code', repoPath: 'scripts' },
  // Historical workspace packages referenced by earlier ADRs
  'apps/dsh-web': { label: '历史 DSH 宿主 (apps/dsh-web)', shortLabel: 'apps/dsh-web', group: 'code' },
  'packages/views': { label: '历史视图包 (packages/views)', shortLabel: 'packages/views', group: 'code' },
  'apps/desktop': { label: '历史桌面壳 (apps/desktop)', shortLabel: 'apps/desktop', group: 'code' },
  'apps/mobile': { label: '历史移动壳 (apps/mobile)', shortLabel: 'apps/mobile', group: 'code' },
  // Architecture contract docs
  'arch:inpatient-workflows': { label: '住院临床闭环', shortLabel: '住院闭环', group: 'contract', repoPath: 'docs/architecture/inpatient-workflows.md' },
  'arch:storage': { label: '存储与事务边界', shortLabel: '存储事务', group: 'contract', repoPath: 'docs/architecture/storage.md' },
  'arch:examinations-and-reports': { label: '检验检查与影像病理', shortLabel: '检验影像', group: 'contract', repoPath: 'docs/architecture/examinations-and-reports.md' },
  'arch:simulation': { label: '合成病例与仿真评测', shortLabel: '仿真评测', group: 'contract', repoPath: 'docs/architecture/simulation.md' },
  'arch:clinical-decision-support': { label: '临床决策支持与质控', shortLabel: '临床质控', group: 'contract', repoPath: 'docs/architecture/clinical-decision-support.md' },
  'arch:outpatient-workflows': { label: '门诊诊疗闭环', shortLabel: '门诊闭环', group: 'contract', repoPath: 'docs/architecture/outpatient-workflows.md' },
  'arch:orders-and-pharmacy': { label: '医嘱处方与药事安全', shortLabel: '医嘱药事', group: 'contract', repoPath: 'docs/architecture/orders-and-pharmacy.md' },
  'arch:billing-and-insurance': { label: '收费医保与耗材管理', shortLabel: '收费医保', group: 'contract', repoPath: 'docs/architecture/billing-and-insurance.md' },
  'arch:frontend-architecture': { label: '前端状态与工作台架构', shortLabel: '前端架构', group: 'contract', repoPath: 'docs/architecture/frontend-architecture.md' },
  'arch:security-and-reliability': { label: '安全鉴权与可靠性', shortLabel: '安全可靠', group: 'contract', repoPath: 'docs/architecture/security-and-reliability.md' },
  'arch:agent-integration': { label: '智能体协同与工具接入', shortLabel: '智能体接入', group: 'contract', repoPath: 'docs/architecture/agent-integration.md' },
  'arch:clinical-workflows': { label: '通用临床工作流合同', shortLabel: '通用临床', group: 'contract', repoPath: 'docs/architecture/clinical-workflows.md' },
  'arch:fhir-and-commands': { label: 'FHIR R5 与共享命令', shortLabel: 'FHIR 命令', group: 'contract', repoPath: 'docs/architecture/fhir-and-commands.md' },
  'arch:drg': { label: 'DRG 分组与测算', shortLabel: 'DRG 分组', group: 'contract', repoPath: 'docs/architecture/drg-grouping.md' },
  'arch:system': { label: '系统基础设施边界', shortLabel: '系统边界', group: 'contract', repoPath: 'docs/architecture/system.md' },
  // Governance / specification docs
  'doc:DESIGN': { label: '临床 UI 设计合同 (DESIGN.md)', shortLabel: 'UI 规范', group: 'docs', repoPath: 'docs/DESIGN.md' },
  'doc:TESTING': { label: '测试与验收策略 (TESTING.md)', shortLabel: '测试策略', group: 'docs', repoPath: 'docs/TESTING.md' },
  'doc:engineering': { label: '工程协作与 Issue 规程', shortLabel: '工程协作', group: 'docs', repoPath: 'docs/engineering/agent-development.md' },
  'doc:guides': { label: '部署与能力操作手册', shortLabel: '操作手册', group: 'docs', repoPath: 'docs/guides/deployment.md' },
  'doc:docs-governance': { label: '文档治理与四上下文词表', shortLabel: '文档治理', group: 'docs', repoPath: 'docs/AGENTS.md' },
}

const SANITIZE_PATTERNS: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bghp_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/g, replacement: '[REDACTED]' },
  { pattern: /CLINMESH_AUTH_SECRET\s*=\s*[^\s"'`]{8,}/g, replacement: 'CLINMESH_AUTH_SECRET=[REDACTED]' },
  { pattern: /[A-Z]:\\(?:Users|Projects)\\[^\s`'")]+/g, replacement: '[LOCAL_PATH]' },
]

function compareText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function toPosix(p: string): string {
  return p.replaceAll('\\', '/')
}

function sanitizeText(input: string): string {
  let out = input
  for (const rule of SANITIZE_PATTERNS) {
    out = out.replace(rule.pattern, rule.replacement)
  }
  return out
}

function createEmptyCategoryCounts(): Record<DecisionCategory, number> {
  return {
    architecture: 0,
    feature: 0,
    'bug-fix': 0,
    simplification: 0,
    process: 0,
    testing: 0,
  }
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncateText(plain: string, maxChars: number): string {
  const cleaned = plain.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  const slice = cleaned.slice(0, maxChars)
  const lastStop = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('. '),
  )
  if (lastStop >= Math.max(40, maxChars - 70)) {
    return `${slice.slice(0, lastStop + 1)}…`
  }
  return `${slice.replace(/[，,、；;：:\s]+$/, '')}…`
}

function walkImplementedDecisionFiles(implementedRoot: string): string[] {
  const results: string[] = []
  if (!existsSync(implementedRoot)) return results
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareText(a.name, b.name))
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && entry.name.endsWith('.md') && /^\d{4}-\d{2}-\d{2}-/.test(entry.name)) {
        results.push(fullPath)
      }
    }
  }
  walk(implementedRoot)
  results.sort((a, b) => compareText(toPosix(a), toPosix(b)))
  return results
}

function buildCuratedLookup(): Map<string, { readonly route: string; readonly title: string }> {
  const lookup = new Map<string, { readonly route: string; readonly title: string }>()
  for (const page of PUBLIC_DOC_PAGES) {
    if (!page.source.startsWith('docs/decisions/')) continue
    if (isForbiddenPublicSource(page.source) || !page.source.startsWith(IMPLEMENTED_PREFIX)) {
      throw new Error(`extract-decisions: forbidden public manifest decision source: ${page.source}`)
    }
    lookup.set(page.source, {
      route: routeToUrlPath(page.route),
      title: page.title,
    })
  }
  return lookup
}

interface RawImplementedFile {
  readonly filePath: string
  readonly id: string
  readonly repoRelPath: string
  readonly category: DecisionCategory
}

interface MutableDecisionRecord extends Omit<DecisionRecord, 'refBy'> {
  readonly refBy: DecisionRef[]
}

/**
 * Extracts strictly public, implemented-only Agent Notes (`docs/decisions/implemented/**\/*.md`)
 * into a compact, deterministic projection consumed by the Decisions Timeline (9A), Roadmap (12B),
 * and Entity Hub (2B).
 *
 * Security invariant: `docs/decisions/proposed/` and `docs/decisions/rejected/` are never scanned,
 * never projected, and never referenced in outgoing/incoming edges or verified paths.
 */
export function extractDecisionsProjection(rootDir: string): DecisionsProjection {
  const absRoot = resolve(rootDir)
  const implementedRoot = resolve(absRoot, SANITIZED_PUBLIC_DATA_SOURCES.implementedDecisionsDir)
  const curatedLookup = buildCuratedLookup()
  const files = walkImplementedDecisionFiles(implementedRoot)

  // Pass 1: assert public safety & build implemented-only lookup index
  const fileInfos: RawImplementedFile[] = []
  const adrIdByRepoPath = new Map<string, string>()
  const adrIdByFilename = new Map<string, string>()

  for (const filePath of files) {
    const repoRelPath = toPosix(relative(absRoot, filePath))
    if (isForbiddenPublicSource(repoRelPath) || !repoRelPath.startsWith(IMPLEMENTED_PREFIX)) {
      throw new Error(`extract-decisions: forbidden decision source blocked: ${repoRelPath}`)
    }

    const relFromImplemented = toPosix(relative(implementedRoot, filePath))
    const segments = relFromImplemented.split('/')
    const category = segments[0] as DecisionCategory | undefined
    if (category === undefined || !VALID_CATEGORIES.has(category)) {
      continue
    }

    const id = basename(filePath, '.md')
    fileInfos.push({ filePath, id, repoRelPath, category })
    adrIdByRepoPath.set(repoRelPath, id)
    adrIdByFilename.set(basename(filePath), id)
  }

  fileInfos.sort((a, b) => compareText(a.repoRelPath, b.repoRelPath))
  const implementedIdSet = new Set(fileInfos.map(info => info.id))

  // Pass 2: parse each implemented ADR into compact structured metadata & four sections
  const parsedRecords: MutableDecisionRecord[] = []
  const recordById = new Map<string, MutableDecisionRecord>()

  for (const info of fileInfos) {
    const rawContent = sanitizeText(readFileSync(info.filePath, 'utf8')).replace(/\r\n/g, '\n')
    const lines = rawContent.split('\n')

    let title = info.id
    for (const line of lines.slice(0, 12)) {
      const h1 = line.match(/^#\s+(.+)$/)
      if (h1?.[1] !== undefined) {
        title = stripInlineMarkdown(h1[1].replace(/^Agent Note:\s*/i, '').trim())
        break
      }
    }

    const date = info.id.slice(0, 10)
    const month = date.slice(0, 7)

    const verifiedPathsSet = new Set<string>()
    const modulesSet = new Set<string>()
    const contractsSet = new Set<string>()
    const githubRefsMap = new Map<string, DecisionGitHubRef>()
    const outgoingRefsMap = new Map<string, DecisionRef>()

    const registerRepoPath = (repoPath: string): void => {
      const clean = repoPath.replace(/#.*$/, '').replace(/\/+$/, '')
      if (
        clean === ''
        || clean.startsWith('..')
        || /^[A-Za-z]:/.test(clean)
        || clean.startsWith('docs/decisions/')
        || isForbiddenPublicSource(clean)
      ) {
        return
      }

      const absTarget = resolve(absRoot, clean)
      if (existsSync(absTarget)) {
        verifiedPathsSet.add(clean)
      }

      const segs = clean.split('/')
      const top = segs[0]
      const sub = segs[1]
      if ((top === 'apps' || top === 'packages') && sub !== undefined) {
        modulesSet.add(`${top}/${sub}`)
      } else if (top === 'scripts' || top === '.github') {
        modulesSet.add('scripts')
      } else if (clean.startsWith('docs/architecture/') && clean.endsWith('.md')) {
        const slug = basename(clean, '.md')
        if (slug === 'drg-grouping' || slug === 'drg-reference-storage') {
          contractsSet.add('arch:drg')
          modulesSet.add('apps/server')
        } else {
          const cid = `arch:${slug}`
          if (MODULE_CATALOG[cid] !== undefined) contractsSet.add(cid)
          if (slug === 'frontend-architecture') modulesSet.add('apps/web')
          if (slug === 'storage' || slug === 'fhir-and-commands') modulesSet.add('apps/server')
        }
      } else if (clean === 'docs/DESIGN.md') {
        contractsSet.add('doc:DESIGN')
        modulesSet.add('packages/ui')
      } else if (clean === 'docs/TESTING.md') {
        contractsSet.add('doc:TESTING')
      } else if (clean.startsWith('docs/engineering/')) {
        contractsSet.add('doc:engineering')
      } else if (clean.startsWith('docs/guides/')) {
        contractsSet.add('doc:guides')
      } else if (clean === 'docs/AGENTS.md' || clean === 'GLOSSARY-MAP.md' || clean.startsWith('docs/glossaries/')) {
        contractsSet.add('doc:docs-governance')
        modulesSet.add('apps/docs')
      } else if (clean.startsWith('docs/ontology/')) {
        modulesSet.add('packages/ontology')
      }
    }

    const inspectInlineLinks = (line: string, sectionKey: string): void => {
      for (const match of line.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
        const rawHref = match[2]?.trim()
        if (rawHref === undefined || rawHref === '') continue

        const ghMatch = rawHref.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/(issues|pull)\/(\d+)/)
        if (ghMatch?.[1] !== undefined && ghMatch[2] !== undefined) {
          const kind = ghMatch[1] === 'pull' ? 'pr' : 'issue'
          const num = Number.parseInt(ghMatch[2], 10)
          const key = `${kind}:${num}`
          if (!githubRefsMap.has(key)) {
            githubRefsMap.set(key, {
              kind,
              number: num,
              url: kind === 'pr' ? `${PR_BASE_URL}${num}` : `${ISSUE_BASE_URL}${num}`,
            })
          }
          continue
        }

        if (/^https?:\/\//.test(rawHref) || rawHref.startsWith('#')) {
          continue
        }

        const [pathPart] = rawHref.split('#')
        if (pathPart === undefined || pathPart === '') continue

        const absResolved = resolve(dirname(info.filePath), pathPart)
        const repoRel = toPosix(relative(absRoot, absResolved))
        if (repoRel.startsWith('..') || isForbiddenPublicSource(repoRel)) {
          // Never index or emit edges to forbidden sources (e.g. proposed/, rejected/, docs/memory/)
          continue
        }

        // Cross-ADR citation: strictly limited to implemented decisions
        if (repoRel.startsWith(IMPLEMENTED_PREFIX)) {
          const targetAdrId = adrIdByRepoPath.get(repoRel) ?? adrIdByFilename.get(basename(pathPart))
          if (
            targetAdrId !== undefined
            && targetAdrId !== info.id
            && implementedIdSet.has(targetAdrId)
            && !outgoingRefsMap.has(targetAdrId)
          ) {
            outgoingRefsMap.set(targetAdrId, { to: targetAdrId, section: sectionKey })
          }
          continue
        }

        registerRepoPath(repoRel)
      }
    }

    // Split by `## ` headings
    const rawSections: Array<{ readonly key: string; readonly bodyLines: string[] }> = []
    let currentSection: { readonly key: string; readonly bodyLines: string[] } | null = null
    for (const line of lines) {
      const h2 = line.match(/^##\s+(.+)$/)
      if (h2?.[1] !== undefined) {
        currentSection = { key: h2[1].trim(), bodyLines: [] }
        rawSections.push(currentSection)
      } else if (currentSection !== null) {
        currentSection.bodyLines.push(line)
      }
    }

    const sectionsMutable: {
      problem?: DecisionSection
      decision?: DecisionSection
      alternatives?: DecisionSection
      consequences?: DecisionSection
    } = {}
    let totalChars = 0

    for (const rawSec of rawSections) {
      const paragraphs: string[] = []
      const listItems: string[] = []
      let paragraphBuffer: string[] = []

      const flushParagraph = (): void => {
        if (paragraphBuffer.length === 0) return
        const joined = paragraphBuffer.join(' ').trim()
        inspectInlineLinks(joined, rawSec.key)
        const plain = stripInlineMarkdown(joined)
        if (plain !== '') paragraphs.push(plain)
        paragraphBuffer = []
      }

      for (const rawLine of rawSec.bodyLines) {
        const trimmed = rawLine.trim()
        if (trimmed === '') {
          flushParagraph()
          continue
        }
        const listMatch = rawLine.match(/^(\s*)(?:[-*]|\d+\.)\s+(.+)$/)
        if (listMatch?.[2] !== undefined) {
          flushParagraph()
          const indent = (listMatch[1] ?? '').length
          const itemRaw = listMatch[2].trim()
          inspectInlineLinks(itemRaw, rawSec.key)
          const plain = stripInlineMarkdown(itemRaw)
          if (plain !== '') {
            // Fold nested sub-bullets onto their parent top-level point so each point stays self-contained
            if (indent >= 2 && listItems.length > 0) {
              const prev = listItems[listItems.length - 1]
              if (prev !== undefined) {
                const sep = /[：:；;。]$/.test(prev) ? '' : ' '
                listItems[listItems.length - 1] = `${prev}${sep}${plain}`
              }
            } else {
              listItems.push(plain)
            }
          }
        } else {
          paragraphBuffer.push(trimmed)
        }
      }
      flushParagraph()

      const slot = SECTION_SLOT_BY_HEADING[rawSec.key]
      if (slot === undefined) continue

      const allUnits = [...paragraphs, ...listItems]
      const plainAll = allUnits.join(' ').trim()
      const chars = plainAll.length
      totalChars += chars

      const budget = SECTION_BUDGET[slot]
      const hasStructuredList = listItems.length > 1 || (listItems.length === 1 && paragraphs.length > 0)
      // Prefer intro paragraph for summary when list items exist; avoid duplicating full bullets into summary
      const summarySource = hasStructuredList && paragraphs.length > 0
        ? paragraphs[0] ?? plainAll
        : plainAll
      const effectiveSummaryMax = hasStructuredList && paragraphs.length === 0
        ? Math.min(budget.summaryMax, 110)
        : budget.summaryMax
      const summary = truncateText(summarySource, effectiveSummaryMax)

      // Populate concise structured points only when real list items exist (no paragraph duplication)
      const points = hasStructuredList
        ? listItems.slice(0, budget.maxPoints).map(item => truncateText(item, budget.pointMax))
        : []

      sectionsMutable[slot] = { summary, points, chars }
    }

    // Scan backtick repo paths, brace paths, workspace names, and @clinmesh/* packages
    for (const m of rawContent.matchAll(/`((?:apps|packages|docs|scripts)\/[A-Za-z0-9._/{},-]+)`/g)) {
      const token = m[1]
      if (token === undefined) continue
      const brace = token.match(/^(apps|packages)\/\{([^}]+)\}/)
      if (brace?.[1] !== undefined && brace[2] !== undefined) {
        for (const sub of brace[2].split(',')) {
          const cleanSub = sub.trim()
          if (cleanSub !== '') modulesSet.add(`${brace[1]}/${cleanSub}`)
        }
      } else {
        registerRepoPath(token)
      }
    }

    for (const m of rawContent.matchAll(/\b((?:apps|packages)\/[a-z0-9-]+)\b/g)) {
      const mod = m[1]
      if (mod !== undefined && MODULE_CATALOG[mod] !== undefined) {
        modulesSet.add(mod)
      }
    }

    for (const m of rawContent.matchAll(/@clinmesh\/([a-z0-9-]+)/g)) {
      const pkg = m[1]
      if (pkg === undefined) continue
      const modId = ['server', 'web', 'cli', 'docs', 'dsh-web'].includes(pkg)
        ? `apps/${pkg}`
        : `packages/${pkg}`
      if (MODULE_CATALOG[modId] !== undefined) modulesSet.add(modId)
    }

    // High-precision domain-to-workspace attribution
    if (/\b\d{4}_[a-z0-9_-]+\.sql\b|SQLite|drizzle|Hono|outbox|FHIR R5|ServiceRequest|DiagnosticReport|MedicationRequest|MedicationAdministration|ChargeItem|\bEncounter\b|写事务|服务端/.test(rawContent)) {
      modulesSet.add('apps/server')
    }
    if (/\bPlaywright\b|TanStack|Zustand|React 1[89]|ShadowRoot|工作台|弹窗|Web 端|Web 手术页|Web 页|前端工作台/.test(rawContent)) {
      modulesSet.add('apps/web')
    }
    if (/hisOperationCatalog|Catalog hash|Operation Catalog|输入合同|输出合同|契约测试|合同升级/.test(rawContent)) {
      modulesSet.add('packages/contracts')
    }
    if (/@ui-sdk\/react|\bAlertDialog\b|\bDialogClose\b|\bDESIGN\.md\b|语义 [Tt]oken|共享弹窗|视觉原语/.test(rawContent)) {
      modulesSet.add('packages/ui')
    }
    if (/\bclinmesh-[a-z][a-z0-9-]*\b|Agent-facing CLI|\bCLI\b|Skill 示例/.test(rawContent)) {
      modulesSet.add('apps/cli')
    }
    if (/\bRspress\b|\bVitePress\b|public-manifest\.ts|doc-sync|文档门户|文档站|GLOSSARY-MAP/.test(rawContent)) {
      modulesSet.add('apps/docs')
    }
    if (/\bontology-plus\b|verify:ontology|packages\/ontology|业务本体套件/.test(rawContent)) {
      modulesSet.add('packages/ontology')
    }
    if (/共享内核|packages\/core|@clinmesh\/core/.test(rawContent)) {
      modulesSet.add('packages/core')
    }
    if (/\bscripts\/|pnpm verify:|pnpm check|verify:docs|verify:agent-notes|GitHub Actions|\bCI\b/.test(rawContent)) {
      modulesSet.add('scripts')
    }

    // Bare `#NNN` / `PR #NNN` GitHub references
    for (const m of rawContent.matchAll(/(PR\s+)?#(\d{2,5})\b/g)) {
      const isPr = m[1] !== undefined
      const numStr = m[2]
      if (numStr === undefined) continue
      const num = Number.parseInt(numStr, 10)
      if (githubRefsMap.has(`pr:${num}`) || githubRefsMap.has(`issue:${num}`)) continue
      const kind = isPr ? 'pr' : 'issue'
      githubRefsMap.set(`${kind}:${num}`, {
        kind,
        number: num,
        url: kind === 'pr' ? `${PR_BASE_URL}${num}` : `${ISSUE_BASE_URL}${num}`,
      })
    }

    const githubRefs = [...githubRefsMap.values()].sort(
      (a, b) => a.number - b.number || compareText(a.kind, b.kind),
    )
    const issues = [...new Set(githubRefs.map(r => r.number))].sort((a, b) => a - b)
    const paths = [...verifiedPathsSet].sort(compareText)
    const modules = [...modulesSet].filter(id => MODULE_CATALOG[id] !== undefined).sort(compareText)
    const contracts = [...contractsSet].filter(id => MODULE_CATALOG[id] !== undefined).sort(compareText)
    const refs = [...outgoingRefsMap.values()].sort((a, b) => compareText(a.to, b.to))
    const curated = curatedLookup.get(info.repoRelPath)

    const sections: DecisionSections = {
      ...(sectionsMutable.problem !== undefined ? { problem: sectionsMutable.problem } : {}),
      ...(sectionsMutable.decision !== undefined ? { decision: sectionsMutable.decision } : {}),
      ...(sectionsMutable.alternatives !== undefined ? { alternatives: sectionsMutable.alternatives } : {}),
      ...(sectionsMutable.consequences !== undefined ? { consequences: sectionsMutable.consequences } : {}),
    }

    const record: MutableDecisionRecord = {
      id: info.id,
      path: info.repoRelPath,
      date,
      month,
      category: info.category,
      status: 'implemented',
      title,
      ...(curated !== undefined ? { portalRoute: curated.route, portalTitle: curated.title } : {}),
      sections,
      paths,
      modules,
      contracts,
      githubRefs,
      issues,
      refs,
      refBy: [],
      chars: totalChars,
    }

    parsedRecords.push(record)
    recordById.set(record.id, record)
  }

  // Pass 3: populate reverse citations (refBy) strictly among implemented decisions
  let totalEdges = 0
  const connectedIds = new Set<string>()
  for (const rec of parsedRecords) {
    for (const ref of rec.refs) {
      const target = recordById.get(ref.to)
      if (target === undefined) continue
      totalEdges += 1
      connectedIds.add(rec.id)
      connectedIds.add(target.id)
      target.refBy.push({ to: rec.id, section: ref.section })
    }
  }

  for (const rec of parsedRecords) {
    rec.refBy.sort((a, b) => compareText(b.to, a.to))
  }

  // Sort decisions newest first (`date DESC`, `id ASC`)
  const decisions: DecisionRecord[] = [...parsedRecords].sort(
    (a, b) => compareText(b.date, a.date) || compareText(a.id, b.id),
  )

  // Aggregate module & contract summaries
  const modCounts = new Map<string, number>()
  for (const adr of decisions) {
    for (const m of adr.modules) modCounts.set(m, (modCounts.get(m) ?? 0) + 1)
    for (const c of adr.contracts) modCounts.set(c, (modCounts.get(c) ?? 0) + 1)
  }

  const modules: DecisionModuleSummary[] = [...modCounts.entries()]
    .map(([id, count]): DecisionModuleSummary => {
      const meta = MODULE_CATALOG[id]
      const repoPath = meta?.repoPath
      const exists = repoPath !== undefined ? existsSync(resolve(absRoot, repoPath)) : false
      return {
        id,
        label: meta?.label ?? id,
        shortLabel: meta?.shortLabel ?? id,
        group: meta?.group ?? 'code',
        exists,
        count,
        ...(repoPath !== undefined ? { repoPath } : {}),
      }
    })
    .sort((a, b) => b.count - a.count || compareText(a.id, b.id))

  // Aggregate monthly buckets in chronological order
  const monthBucketsMap = new Map<string, { count: number; byCategory: Record<DecisionCategory, number> }>()
  const byCategory = createEmptyCategoryCounts()
  let curatedCount = 0

  for (const adr of decisions) {
    byCategory[adr.category] += 1
    if (adr.portalRoute !== undefined) curatedCount += 1
    let bucket = monthBucketsMap.get(adr.month)
    if (bucket === undefined) {
      bucket = { count: 0, byCategory: createEmptyCategoryCounts() }
      monthBucketsMap.set(adr.month, bucket)
    }
    bucket.count += 1
    bucket.byCategory[adr.category] += 1
  }

  const months: DecisionMonthBucket[] = [...monthBucketsMap.entries()]
    .sort((a, b) => compareText(a[0], b[0]))
    .map(([id, bucket]) => {
      const [y, m] = id.split('-')
      return {
        id,
        label: `${y}年${Number.parseInt(m ?? '1', 10)}月`,
        count: bucket.count,
        byCategory: bucket.byCategory,
      }
    })

  return {
    decisions,
    modules,
    months,
    stats: {
      total: decisions.length,
      curatedCount,
      totalEdges,
      connectedCount: connectedIds.size,
      byCategory,
    },
  }
}
