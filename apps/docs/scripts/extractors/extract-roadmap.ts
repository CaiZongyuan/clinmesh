import { isForbiddenPublicSource } from '../../public-manifest.ts'
import type {
  DecisionCategory,
  DecisionRecord,
  DecisionsProjection,
} from './extract-decisions.ts'
import type { DocSourcesProjection } from './extract-doc-sources.ts'

export type RoadmapThemeId =
  | 'clinical-his'
  | 'docs-ontology'
  | 'agent-ops'
  | 'sim-eval-platform'

export type RoadmapHorizon = 'next' | 'later'

export interface RoadmapThemeMeta {
  readonly id: RoadmapThemeId
  readonly label: string
  readonly shortLabel: string
  readonly description: string
}

export interface RoadmapDocRef {
  readonly label: string
  /** Repo-relative POSIX path, strictly verified as public and existing. */
  readonly path: string
  readonly anchor?: string
  /** Internal portal URL (base-relative) when the target is listed in `PUBLIC_DOC_PAGES`. */
  readonly portalRoute?: string
}

export interface RoadmapImplementedMilestone {
  /** Canonical `DecisionRecord.id` (filename stem), compatible with `toDecisionUrl` & `toEntityHubUrl('adr:' + id)`. */
  readonly id: string
  readonly date: string
  readonly month: string
  readonly eraId: string
  readonly category: DecisionCategory
  readonly status: 'implemented'
  readonly theme: RoadmapThemeId
  readonly title: string
  /** Repo-relative POSIX path strictly under `docs/decisions/implemented/`. */
  readonly path: string
  /** Curated full-text portal route if listed in `PUBLIC_DOC_PAGES`. */
  readonly portalRoute?: string
  readonly excerpt: string
  readonly highlights: readonly string[]
  readonly problemSummary?: string
  readonly consequencesSummary?: string
  readonly modules: readonly string[]
  readonly issues: readonly number[]
  readonly isKeyMilestone: boolean
}

export interface RoadmapPlannedTrack {
  readonly id: string
  readonly order: number
  readonly title: string
  readonly status: 'planned'
  readonly horizon: RoadmapHorizon
  readonly theme: RoadmapThemeId
  readonly summary: string
  readonly trackingLabel: string
  readonly isUnassigned: boolean
  readonly issues: readonly number[]
  /** Strictly public, verified repo doc references (never includes `proposed/`, `research/`, or other forbidden paths). */
  readonly docs: readonly RoadmapDocRef[]
  /** Implemented ADR ids explicitly cited by this ROADMAP row (verified against `decisions`). */
  readonly relatedAdrIds: readonly string[]
  /** Explicit scope & governance boundaries derived strictly from public ROADMAP/PRODUCT contracts. */
  readonly scopeBoundaries: readonly string[]
}

export interface RoadmapMacroEra {
  readonly id: string
  readonly label: string
  readonly rangeLabel: string
  readonly status: 'complete' | 'current' | 'upcoming'
  readonly summary: string
  readonly adrCount: number
  readonly plannedCount: number
  readonly dateStart?: string
  readonly dateEnd?: string
  readonly horizon?: RoadmapHorizon
  readonly highlightAdrIds: readonly string[]
  readonly linkedTrackIds: readonly string[]
}

export interface RoadmapProductCapability {
  readonly line: string
  readonly roles: string
  readonly summary: string
  readonly docs: readonly RoadmapDocRef[]
}

export interface RoadmapProductEntrySurface {
  readonly surface: string
  readonly consumer: string
  readonly commitOwner: string
}

export interface RoadmapProductBaseline {
  readonly positioning: string
  readonly capabilities: readonly RoadmapProductCapability[]
  readonly entrySurfaces: readonly RoadmapProductEntrySurface[]
}

export interface RoadmapBaselineStats {
  readonly implementedAdrCount: number
  readonly keyMilestoneCount: number
  readonly curatedAdrCount: number
  readonly productCapabilityCount: number
  readonly entrySurfaceCount: number
  readonly plannedTrackCount: number
  readonly plannedNextCount: number
  readonly plannedLaterCount: number
  readonly earliestImplementedDate: string
  readonly latestImplementedDate: string
  readonly byCategory: Readonly<Record<DecisionCategory, number>>
}

export interface RoadmapTimelineProjection {
  readonly themes: readonly RoadmapThemeMeta[]
  readonly eras: readonly RoadmapMacroEra[]
  /** Implemented ADRs projected from `DecisionsProjection`, sorted chronologically (`date ASC`, `id ASC`). */
  readonly milestones: readonly RoadmapImplementedMilestone[]
  /** Planned evolution directions parsed strictly from `docs/ROADMAP.md` (`status: 'planned'`). */
  readonly plannedTracks: readonly RoadmapPlannedTrack[]
  /** Governance boundary bullets parsed from `docs/ROADMAP.md`. */
  readonly roadmapBoundaries: readonly string[]
  /** Implemented baseline summary parsed from `docs/PRODUCT.md`. */
  readonly productBaseline: RoadmapProductBaseline
  readonly stats: RoadmapBaselineStats
}

export const CURRENT_MAINLINE_ERA_ID = 'era-current-mainline'

const IMPLEMENTED_DECISIONS_PREFIX = 'docs/decisions/implemented/'

const THEMES: readonly RoadmapThemeMeta[] = [
  {
    id: 'clinical-his',
    label: '临床 HIS 与业务本体',
    shortLabel: '临床与本体',
    description: '从已落地的门诊、住院手术、医技、药事、医保与 CHS-DRG 闭环，推进全院业务本体横向建模。',
  },
  {
    id: 'docs-ontology',
    label: '交互式文档门户与开发者体验',
    shortLabel: '文档门户',
    description: '基于一期四上下文词汇表、门诊本体、Agent 评测轨迹视图与 Rspress 门户，向中英双语与接口试玩演进。',
  },
  {
    id: 'agent-ops',
    label: 'Agent 协作内核与操作面投影',
    shortLabel: 'Agent 与协议',
    description: '围绕统一 hisOperationCatalog、跨语言操作面投影、Agent-First CLI 与无状态渐进式 MCP。',
  },
  {
    id: 'sim-eval-platform',
    label: '仿真评测、多地域基线与多端扩展',
    shortLabel: '评测与多端',
    description: '在 Case Truth 单向隔离基线上建设标准化无头评测 Runner，并做多地域医院包与多端远期探索。',
  },
]

const KEY_MILESTONE_IDS = new Set<string>([
  '2026-08-23-node-sqlite-web-foundation',
  '2026-08-25-encounter-completion-policy',
  '2026-08-30-synthea-case-source-and-replay',
  '2026-08-31-agent-native-his-cli',
  '2026-09-16-patient-persona-dialogue',
  '2026-10-01-chest-imaging-reading-loop',
  '2026-10-02-pathology-slide-ingest',
  '2026-10-21-inpatient-closed-loop-model',
  '2026-10-25-drg-condition-program',
  '2026-11-17-deterministic-clinical-risk-scores',
  '2026-11-18-two-tier-clinical-quality-gates',
  '2026-11-19-authored-case-pack-compiler',
  '2026-11-23-outpatient-initial-document-signing-order-gate',
  '2026-11-25-ad-hoc-pci-same-session-conversion',
  '2026-11-28-app-shell-rail-and-appearance-system',
  '2026-11-29-agent-ux-motion-and-lightweight-genui-artifacts',
  '2026-11-29-interactive-docs-ontology-portal',
  '2026-12-01-modular-monolith-boundaries-and-package-loading',
  '2026-12-01-data-foundation-and-golden-case-governance',
])

interface KnownHistoricalEraSpec {
  readonly id: string
  readonly label: string
  readonly rangeLabel: string
  readonly dateStart: string
  readonly dateEnd: string
  readonly summary: string
}

const KNOWN_HISTORICAL_ERAS: readonly KnownHistoricalEraSpec[] = [
  {
    id: 'era-2026-08',
    label: '底座与门诊原型',
    rangeLabel: '2026-08',
    dateStart: '2026-08-01',
    dateEnd: '2026-08-31',
    summary: '确立 Node.js + SQLite 单体、FHIR R5 边界、Synthea 病例重放、门诊七项完诊门禁与 Agent HIS CLI。',
  },
  {
    id: 'era-2026-09',
    label: '检验与患者对话',
    rangeLabel: '2026-09',
    dateStart: '2026-09-01',
    dateEnd: '2026-09-30',
    summary: '打通检验参考库同步发布、Patient Persona 自由对话问诊与 Agent 页面柔光反馈边界。',
  },
  {
    id: 'era-2026-10',
    label: '影像病理与住院 DRG',
    rangeLabel: '2026-10',
    dateStart: '2026-10-01',
    dateEnd: '2026-10-31',
    summary: '交付胸片/CT 与乳腺病理切片阅片、住院医嘱与耗材闭环、患者医保待遇与 CHS-DRG 3.0 条件程序。',
  },
  {
    id: 'era-2026-11-early',
    label: '专病循证与双层质控',
    rangeLabel: '2026-11 上旬',
    dateStart: '2026-11-01',
    dateEnd: '2026-11-20',
    summary: '落地 6 项确定性临床算子、心血管医嘱组套预筛、四关口双层质控、甲乙丙混合处方医保与五例心肾专病病例包。',
  },
  {
    id: 'era-2026-11-late',
    label: 'PCI 手术与文档门户一期',
    rangeLabel: '2026-11 下旬',
    dateStart: '2026-11-21',
    dateEnd: '2026-11-30',
    summary: '完成同台造影转 PCI 与合管送检、AppRail 多空间与 @ui-sdk/react 外观引擎、四上下文词表、门诊本体与 Rspress 门户一期。',
  },
  {
    id: 'era-2026-12',
    label: '模块化单体与统一数据底座',
    rangeLabel: '2026-12',
    dateStart: '2026-12-01',
    dateEnd: '2026-12-31',
    summary: '确立 7 共享包 + 薄内核 + 23 服务端模块与前端 13 功能模块及 4 插件边界，落地 @clinmesh/data-foundation、黄金病例体系、DuckLake/离仓分发与可选 Mirage VFS。',
  },
]

interface TrackClassificationRule {
  readonly id: string
  readonly match: RegExp
  readonly theme: RoadmapThemeId
  readonly defaultHorizon: RoadmapHorizon
}

const TRACK_CLASSIFICATION_RULES: readonly TrackClassificationRule[] = [
  {
    id: 'plan-docs-v2',
    match: /交互式文档门户/,
    theme: 'docs-ontology',
    defaultHorizon: 'next',
  },
  {
    id: 'plan-hospital-ontology',
    match: /全院业务本体/,
    theme: 'clinical-his',
    defaultHorizon: 'next',
  },
  {
    id: 'plan-modular-ops-mcp',
    match: /模块化(?:\s*HIS|单体)|操作面投影/,
    theme: 'agent-ops',
    defaultHorizon: 'next',
  },
  {
    id: 'plan-data-foundation-governance',
    match: /数据底座|数据治理|黄金病例/,
    theme: 'sim-eval-platform',
    defaultHorizon: 'next',
  },
  {
    id: 'plan-global-baseline',
    match: /全球化|多地域医院(?:基线|配置)/,
    theme: 'sim-eval-platform',
    defaultHorizon: 'later',
  },
  {
    id: 'plan-headless-eval',
    match: /评测基准|无头\s*Runner/,
    theme: 'sim-eval-platform',
    defaultHorizon: 'next',
  },
  {
    id: 'plan-multi-client-im',
    match: /多端形态|IM\s*协同/,
    theme: 'sim-eval-platform',
    defaultHorizon: 'later',
  },
]

const SANITIZE_PATTERNS: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bghp_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/g, replacement: '[REDACTED]' },
  { pattern: /CLINMESH_AUTH_SECRET\s*=\s*[^\s"'`]{8,}/g, replacement: 'CLINMESH_AUTH_SECRET=[REDACTED]' },
  { pattern: /[A-Z]:\\(?:Users|Projects)\\[^\s`'")]+/g, replacement: '[LOCAL_PATH]' },
  { pattern: /(?:docs\/)?decisions\/(?:proposed|rejected)\/[^\s`'")]+/g, replacement: '[INTERNAL_PATH]' },
  { pattern: /(?:docs\/)?(?:research|memory|postmortem)\/[^\s`'")]+/g, replacement: '[INTERNAL_PATH]' },
]

function compareText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function sanitizeText(input: string): string {
  let out = input
  for (const rule of SANITIZE_PATTERNS) {
    out = out.replace(rule.pattern, rule.replacement)
  }
  return out
}

function stripInlineMarkdown(input: string): string {
  const codeSpans: string[] = []
  const withoutLinks = input.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  let sentinel = '\u0000'
  while (withoutLinks.includes(sentinel)) {
    sentinel += '\u0000'
  }
  const masked = withoutLinks.replace(/`([^`]+)`/g, (_match, code: string) => {
    const index = codeSpans.push(code) - 1
    return `${sentinel}${index}${sentinel}`
  })
  const stripped = masked
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
  const restored = stripped.replace(
    new RegExp(`${sentinel}(\\d+)${sentinel}`, 'g'),
    (_match, indexText: string) => codeSpans[Number.parseInt(indexText, 10)] ?? '',
  )
  return sanitizeText(restored.replace(/\s+/g, ' ').trim())
}

function normalizePosixRelativePath(fromRepoFile: string, relTarget: string): string {
  const cleanFrom = fromRepoFile.replaceAll('\\', '/')
  const lastSlash = cleanFrom.lastIndexOf('/')
  const baseSegments = lastSlash === -1 ? [] : cleanFrom.slice(0, lastSlash).split('/').filter(Boolean)
  const targetClean = relTarget.replaceAll('\\', '/')
  const combined = targetClean.startsWith('/')
    ? targetClean.slice(1).split('/')
    : [...baseSegments, ...targetClean.split('/')]
  const stack: string[] = []
  for (const segment of combined) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop()
      } else {
        stack.push('..')
      }
    } else {
      stack.push(segment)
    }
  }
  return stack.join('/')
}

function extractSection(markdown: string, headingRegex: RegExp): string {
  const lines = markdown.split('\n')
  let start = -1
  let level = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const match = line.match(/^(#{1,6})\s+(.*)$/)
    if (match !== null && headingRegex.test((match[2] ?? '').trim())) {
      start = i + 1
      level = (match[1] ?? '').length
      break
    }
  }
  if (start === -1) return ''
  let end = lines.length
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const match = line.match(/^(#{1,6})\s+/)
    if (match !== null && (match[1] ?? '').length <= level) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n').trim()
}

function parseMarkdownTable(sectionText: string): string[][] {
  const rows: string[][] = []
  for (const rawLine of sectionText.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('|') || !line.endsWith('|')) continue
    const cells = line
      .slice(1, -1)
      .split('|')
      .map(cell => cell.trim())
    if (cells.every(cell => /^:?-{2,}:?$/.test(cell))) continue
    rows.push(cells)
  }
  return rows.slice(1)
}

function parseBullets(sectionText: string): string[] {
  const bullets: string[] = []
  for (const rawLine of sectionText.split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('- ')) continue
    const plain = stripInlineMarkdown(line.slice(2))
    if (plain !== '') bullets.push(plain)
  }
  return bullets
}

function extractFirstParagraph(sectionText: string): string {
  const blocks = sectionText
    .split(/\n\s*\n/)
    .map(block => block.trim())
    .filter(block => block !== '' && !block.startsWith('|') && !block.startsWith('```') && !block.startsWith('>'))
  const first = blocks[0] ?? ''
  return stripInlineMarkdown(first)
}

function extractIssueNumbers(text: string): number[] {
  const seen = new Set<number>()
  for (const match of text.matchAll(/(?:issues\/|Issue\s*#|#)(\d{2,6})\b/gi)) {
    const num = Number.parseInt(match[1] ?? '', 10)
    if (Number.isFinite(num) && num > 0) seen.add(num)
  }
  return [...seen].sort((a, b) => a - b)
}

function resolvePublicRepoDocRefs(
  docSources: DocSourcesProjection,
  fromRepoFile: string,
  markdown: string,
): RoadmapDocRef[] {
  const refs: RoadmapDocRef[] = []
  const seen = new Set<string>()

  for (const match of markdown.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
    const rawLabel = match[1]?.trim() ?? ''
    const rawTarget = match[2]?.trim() ?? ''
    if (rawTarget === '' || /^https?:\/\//i.test(rawTarget) || rawTarget.startsWith('#')) {
      continue
    }

    const [relPathRaw, anchorRaw] = rawTarget.split('#')
    if (relPathRaw === undefined || relPathRaw === '' || /^[A-Za-z]:/.test(relPathRaw)) continue

    const normalizedPath = normalizePosixRelativePath(fromRepoFile, relPathRaw)
    if (
      normalizedPath === ''
      || normalizedPath.startsWith('..')
      || /^[A-Za-z]:/.test(normalizedPath)
      || isForbiddenPublicSource(normalizedPath)
    ) {
      // Strictly drop forbidden sources (`docs/decisions/proposed/`, `docs/research/`, `docs/memory/`, etc.)
      continue
    }

    if (!docSources.pathExists(normalizedPath)) {
      continue
    }

    const anchor = anchorRaw !== undefined && anchorRaw.trim() !== '' ? anchorRaw.trim() : undefined
    const dedupeKey = `${normalizedPath}#${anchor ?? ''}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    const portalRoute = docSources.publicRouteBySource.get(normalizedPath)
    refs.push({
      label: stripInlineMarkdown(rawLabel) || normalizedPath,
      path: normalizedPath,
      ...(anchor !== undefined ? { anchor } : {}),
      ...(portalRoute !== undefined ? { portalRoute } : {}),
    })
  }

  return refs.sort(
    (a, b) => compareText(a.path, b.path) || compareText(a.anchor ?? '', b.anchor ?? '') || compareText(a.label, b.label),
  )
}

function classifyAdrTheme(adr: DecisionRecord): RoadmapThemeId {
  const hay = `${adr.id} ${adr.title}`.toLowerCase()
  if (/(docs|ontology|portal|documentation|landing-page|context-consolidation|glossary)/.test(hay)) {
    return 'docs-ontology'
  }
  if (
    /(agent|cli|ui-sdk|appearance|app-shell|genui|artifact|model-request|model-usage|action-feedback|park-bridge|mcp|operation-projections)/.test(
      hay,
    )
  ) {
    return 'agent-ops'
  }
  if (
    /(synthea|persona|case-pack|replay|playwright|performance|selective-parallel|worktree|issue-canonical|preview|pci-from-zero|harness)/.test(
      hay,
    )
  ) {
    return 'sim-eval-platform'
  }
  if (adr.category === 'process' || adr.category === 'testing') {
    return 'sim-eval-platform'
  }
  return 'clinical-his'
}

function resolveHistoricalEraId(date: string): string {
  for (const spec of KNOWN_HISTORICAL_ERAS) {
    if (date >= spec.dateStart && date <= spec.dateEnd) {
      return spec.id
    }
  }
  const month = date.slice(0, 7)
  return `era-${month}`
}

function buildTrackScopeBoundaries(
  summary: string,
  isUnassigned: boolean,
  issues: readonly number[],
): string[] {
  const boundaries: string[] = [
    '状态为 planned（规划中），尚未实施合入主干；正式实施规格与验收标准须由立项后的 GitHub spec Issue 维护。',
  ]

  if (isUnassigned) {
    boundaries.push('当前处于待立项探索阶段，须待核心前置合同收敛后再评估排期与拆票。')
  } else if (issues.length > 0) {
    const issueTags = issues.map(num => `#${num}`).join(' / ')
    boundaries.push(`当前关联追踪 ${issueTags}，交付合入主干后将从 docs/ROADMAP.md 移出并转交对应架构合同 owner。`)
  } else {
    boundaries.push('进入实施前须先建立正式 spec Issue（或父子票），不可逆架构取舍须同步沉淀为 implemented Agent Note。')
  }

  // Surface any explicit negative boundary clause already stated in ROADMAP.md (e.g. "不在单端合同未收敛前复制第二套界面")
  for (const clause of summary.split(/[；;。]/)) {
    const trimmed = clause.trim()
    if (trimmed !== '' && /(?:不在|严格保持|单向隔离|按需演进|按需评估)/.test(trimmed)) {
      boundaries.push(`路线图边界声明：${trimmed}。`)
      break
    }
  }

  return boundaries
}

function classifyTrackRule(title: string): TrackClassificationRule | undefined {
  return TRACK_CLASSIFICATION_RULES.find(rule => rule.match.test(title))
}

function fallbackTrackTheme(title: string, summary: string): RoadmapThemeId {
  const hay = `${title} ${summary}`
  if (/文档|门户|词表|i18n|双语/.test(hay)) return 'docs-ontology'
  if (/本体|门诊|住院|药事|医技|收费|医保|DRG/.test(hay) && !/评测|多地域|全球化/.test(hay)) {
    return 'clinical-his'
  }
  if (/助手|操作面|MCP|CLI|协同/.test(hay) && !/多端|IM/.test(hay)) return 'agent-ops'
  return 'sim-eval-platform'
}

function parsePlannedTracks(
  docSources: DocSourcesProjection,
  implementedAdrIdByPath: ReadonlyMap<string, string>,
): RoadmapPlannedTrack[] {
  const overviewSection = extractSection(docSources.roadmapMarkdown, /^规划方向总览/)
  const tableRows = parseMarkdownTable(overviewSection)
  const tracks: RoadmapPlannedTrack[] = []

  tableRows.forEach((cells, index) => {
    const title = stripInlineMarkdown(cells[0] ?? '')
    const statusRaw = stripInlineMarkdown(cells[1] ?? '').toLowerCase()
    const summary = stripInlineMarkdown(cells[2] ?? '')
    const trackingCell = cells[3] ?? ''
    if (title === '') return
    // Only project `planned` rows from ROADMAP.md (never silently turn non-planned rows into planned)
    if (statusRaw !== '' && statusRaw !== 'planned') return

    const rule = classifyTrackRule(title)
    const isUnassigned = /待立项/.test(trackingCell)
    const horizon: RoadmapHorizon = isUnassigned
      ? 'later'
      : (rule?.defaultHorizon ?? 'next')
    const theme = rule?.theme ?? fallbackTrackTheme(title, summary)
    const issues = extractIssueNumbers(trackingCell)
    const docs = resolvePublicRepoDocRefs(docSources, 'docs/ROADMAP.md', trackingCell)

    const relatedAdrIdsSet = new Set<string>()
    for (const ref of docs) {
      const adrId = implementedAdrIdByPath.get(ref.path)
      if (adrId !== undefined) relatedAdrIdsSet.add(adrId)
    }

    tracks.push({
      id: rule?.id ?? `plan-track-${index + 1}`,
      order: index + 1,
      title,
      status: 'planned',
      horizon,
      theme,
      summary,
      trackingLabel: stripInlineMarkdown(trackingCell),
      isUnassigned,
      issues,
      docs,
      relatedAdrIds: [...relatedAdrIdsSet].sort(compareText),
      scopeBoundaries: buildTrackScopeBoundaries(summary, isUnassigned, issues),
    })
  })

  return tracks
}

function parseProductBaseline(
  docSources: DocSourcesProjection,
): RoadmapProductBaseline {
  const whatSection = extractSection(docSources.productMarkdown, /^ClinMesh\s*是什么/)
  const positioning = extractFirstParagraph(whatSection)
    || 'ClinMesh 是面向 Agent 的中国公立医院仿真 HIS，让人类岗位与 Agent 在同一套业务内核上完成可审计的院内交接。'

  const capabilitiesSection = extractSection(docSources.productMarkdown, /^能做什么/)
  const capabilities: RoadmapProductCapability[] = parseMarkdownTable(capabilitiesSection)
    .map(cells => ({
      line: stripInlineMarkdown(cells[0] ?? ''),
      roles: stripInlineMarkdown(cells[1] ?? ''),
      summary: stripInlineMarkdown(cells[2] ?? ''),
      docs: resolvePublicRepoDocRefs(docSources, 'docs/PRODUCT.md', cells[2] ?? ''),
    }))
    .filter(item => item.line !== '')

  const surfacesSection = extractSection(docSources.productMarkdown, /^使用入口与协作形态/)
  const entrySurfaces: RoadmapProductEntrySurface[] = parseMarkdownTable(surfacesSection)
    .map(cells => ({
      surface: stripInlineMarkdown(cells[0] ?? ''),
      consumer: stripInlineMarkdown(cells[1] ?? ''),
      commitOwner: stripInlineMarkdown(cells[2] ?? ''),
    }))
    .filter(item => item.surface !== '')

  return {
    positioning,
    capabilities,
    entrySurfaces,
  }
}

function buildMacroEras(
  milestones: readonly RoadmapImplementedMilestone[],
  plannedTracks: readonly RoadmapPlannedTrack[],
): RoadmapMacroEra[] {
  const milestonesByEra = new Map<string, RoadmapImplementedMilestone[]>()
  for (const milestone of milestones) {
    const bucket = milestonesByEra.get(milestone.eraId)
    if (bucket !== undefined) bucket.push(milestone)
    else milestonesByEra.set(milestone.eraId, [milestone])
  }

  const pickHighlights = (list: readonly RoadmapImplementedMilestone[]): string[] => {
    const keys = list.filter(m => m.isKeyMilestone).map(m => m.id)
    return keys.length > 0 ? keys : list.slice(0, 3).map(m => m.id)
  }

  const knownIds = new Set(KNOWN_HISTORICAL_ERAS.map(spec => spec.id))
  const historicalEras: RoadmapMacroEra[] = []

  // Any historical months earlier than the known range
  const dynamicEarlyIds = [...milestonesByEra.keys()]
    .filter(id => !knownIds.has(id) && id < 'era-2026-08')
    .sort(compareText)
  for (const eraId of dynamicEarlyIds) {
    const list = milestonesByEra.get(eraId) ?? []
    const month = eraId.replace(/^era-/, '')
    historicalEras.push({
      id: eraId,
      label: `${month} 早期演进`,
      rangeLabel: month,
      status: 'complete',
      summary: `${month} 阶段已合入主干的架构与业务决策演进记录。`,
      adrCount: list.length,
      plannedCount: 0,
      dateStart: `${month}-01`,
      dateEnd: `${month}-31`,
      highlightAdrIds: pickHighlights(list),
      linkedTrackIds: [],
    })
  }

  // Known curated historical eras (only emit non-empty eras)
  for (const spec of KNOWN_HISTORICAL_ERAS) {
    const list = milestonesByEra.get(spec.id) ?? []
    if (list.length === 0) continue
    historicalEras.push({
      id: spec.id,
      label: spec.label,
      rangeLabel: spec.rangeLabel,
      status: 'complete',
      summary: spec.summary,
      adrCount: list.length,
      plannedCount: 0,
      dateStart: spec.dateStart,
      dateEnd: spec.dateEnd,
      highlightAdrIds: pickHighlights(list),
      linkedTrackIds: [],
    })
  }

  // Any future implemented months beyond 2026-11
  const dynamicLateIds = [...milestonesByEra.keys()]
    .filter(id => !knownIds.has(id) && id > 'era-2026-11-late')
    .sort(compareText)
  for (const eraId of dynamicLateIds) {
    const list = milestonesByEra.get(eraId) ?? []
    const month = eraId.replace(/^era-/, '')
    historicalEras.push({
      id: eraId,
      label: `${month} 持续演进`,
      rangeLabel: month,
      status: 'complete',
      summary: `${month} 阶段新合入主干的架构与业务能力决策。`,
      adrCount: list.length,
      plannedCount: 0,
      dateStart: `${month}-01`,
      dateEnd: `${month}-31`,
      highlightAdrIds: pickHighlights(list),
      linkedTrackIds: [],
    })
  }

  const nextTracks = plannedTracks.filter(track => track.horizon === 'next')
  const laterTracks = plannedTracks.filter(track => track.horizon === 'later')

  const eras: RoadmapMacroEra[] = [
    ...historicalEras,
    {
      id: CURRENT_MAINLINE_ERA_ID,
      label: '当前主干基线',
      rangeLabel: 'Current Mainline',
      status: 'current',
      summary:
        '严格分界线：左侧全部 ADR 已合入主干并由验证门禁守卫；右侧全部条目仅登记于 docs/ROADMAP.md（planned），绝不混同已实现能力。',
      adrCount: milestones.length,
      plannedCount: plannedTracks.length,
      highlightAdrIds: [],
      linkedTrackIds: [],
    },
  ]

  if (nextTracks.length > 0) {
    eras.push({
      id: 'era-planned-next',
      label: '近期规划轨道（Next）',
      rangeLabel: 'Planned · Next',
      status: 'upcoming',
      horizon: 'next',
      summary:
        '在 docs/ROADMAP.md 中已有追踪 Issue 或明确推进脉络的规划方向，正式实施规格由对应 GitHub Issue 维护。',
      adrCount: 0,
      plannedCount: nextTracks.length,
      highlightAdrIds: [],
      linkedTrackIds: nextTracks.map(track => track.id),
    })
  }

  if (laterTracks.length > 0) {
    eras.push({
      id: 'era-planned-later',
      label: '远期探索轨道（Later）',
      rangeLabel: 'Planned · Later',
      status: 'upcoming',
      horizon: 'later',
      summary:
        '在 docs/ROADMAP.md 中明确标记为待立项的远期方向，严格后置于核心合同与单端能力收敛。',
      adrCount: 0,
      plannedCount: laterTracks.length,
      highlightAdrIds: [],
      linkedTrackIds: laterTracks.map(track => track.id),
    })
  }

  return eras
}

/**
 * Projects the Roadmap Evolution Timeline (12B) with zero direct disk I/O.
 *
 * Consumes `docSources: DocSourcesProjection` (from `extract-doc-sources.ts`) and
 * `decisions: DecisionsProjection` (from `extract-decisions.ts`) directly.
 *
 * Security invariant: `docs/decisions/proposed/`, `docs/decisions/rejected/`, `docs/research/`,
 * and all other `FORBIDDEN_PUBLIC_PREFIXES` are never scanned and stripped from every reference.
 */
export function extractRoadmapTimelineProjection(
  docSources: DocSourcesProjection,
  decisions: DecisionsProjection,
): RoadmapTimelineProjection {
  // Defensively filter to strictly public, implemented decisions (zero re-scanning of disk)
  const safeDecisions = decisions.decisions.filter(
    adr =>
      adr.status === 'implemented'
      && adr.path.startsWith(IMPLEMENTED_DECISIONS_PREFIX)
      && !isForbiddenPublicSource(adr.path),
  )

  const implementedAdrIdByPath = new Map<string, string>()
  for (const adr of safeDecisions) {
    implementedAdrIdByPath.set(adr.path, adr.id)
  }

  const milestones: RoadmapImplementedMilestone[] = safeDecisions
    .map((adr): RoadmapImplementedMilestone => {
      const excerpt = sanitizeText(
        adr.sections.decision?.summary
          || adr.sections.problem?.summary
          || adr.title,
      )
      const highlights = (adr.sections.decision?.points ?? []).slice(0, 4).map(sanitizeText)
      const problemSummary = adr.sections.problem?.summary !== undefined && adr.sections.problem.summary !== ''
        ? sanitizeText(adr.sections.problem.summary)
        : undefined
      const consequencesSummary = adr.sections.consequences?.summary !== undefined && adr.sections.consequences.summary !== ''
        ? sanitizeText(adr.sections.consequences.summary)
        : undefined

      return {
        id: adr.id,
        date: adr.date,
        month: adr.month,
        eraId: resolveHistoricalEraId(adr.date),
        category: adr.category,
        status: 'implemented',
        theme: classifyAdrTheme(adr),
        title: sanitizeText(adr.title),
        path: adr.path,
        ...(adr.portalRoute !== undefined ? { portalRoute: adr.portalRoute } : {}),
        excerpt,
        highlights,
        ...(problemSummary !== undefined ? { problemSummary } : {}),
        ...(consequencesSummary !== undefined ? { consequencesSummary } : {}),
        modules: [...adr.modules].sort(compareText),
        issues: [...adr.issues].sort((a, b) => a - b),
        isKeyMilestone: KEY_MILESTONE_IDS.has(adr.id),
      }
    })
    .sort((a, b) => compareText(a.date, b.date) || compareText(a.id, b.id))

  const plannedTracks = parsePlannedTracks(
    docSources,
    implementedAdrIdByPath,
  )

  const boundariesSection = extractSection(docSources.roadmapMarkdown, /^路线图与正式规格的边界/)
  const roadmapBoundaries = parseBullets(boundariesSection)

  const productBaseline = parseProductBaseline(docSources)
  const eras = buildMacroEras(milestones, plannedTracks)

  const byCategory: Record<DecisionCategory, number> = {
    architecture: 0,
    feature: 0,
    'bug-fix': 0,
    simplification: 0,
    process: 0,
    testing: 0,
  }
  let keyMilestoneCount = 0
  let curatedAdrCount = 0
  for (const milestone of milestones) {
    byCategory[milestone.category] += 1
    if (milestone.isKeyMilestone) keyMilestoneCount += 1
    if (milestone.portalRoute !== undefined) curatedAdrCount += 1
  }

  const earliestImplementedDate = milestones[0]?.date ?? ''
  const latestImplementedDate = milestones[milestones.length - 1]?.date ?? ''

  return {
    themes: THEMES,
    eras,
    milestones,
    plannedTracks,
    roadmapBoundaries,
    productBaseline,
    stats: {
      implementedAdrCount: milestones.length,
      keyMilestoneCount,
      curatedAdrCount,
      productCapabilityCount: productBaseline.capabilities.length,
      entrySurfaceCount: productBaseline.entrySurfaces.length,
      plannedTrackCount: plannedTracks.length,
      plannedNextCount: plannedTracks.filter(t => t.horizon === 'next').length,
      plannedLaterCount: plannedTracks.filter(t => t.horizon === 'later').length,
      earliestImplementedDate,
      latestImplementedDate,
      byCategory,
    },
  }
}
