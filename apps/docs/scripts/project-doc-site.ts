import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, extname, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { hisOperationCatalog } from '../../../packages/contracts/src/his-operations.ts'
import {
  loadClinMeshOntologyPackage,
  validateClinMeshOntology,
} from '../../../packages/ontology/src/node.ts'
import { projectClinMeshOntology } from '../../../packages/ontology/src/projection.ts'
import {
  INTERACTIVE_PORTAL_PAGES,
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
  type InteractiveTemplateId,
  type PublicDocPage,
} from '../public-manifest.ts'
import type { AgentSurfaceStats } from '../src/components/agent-surface-overview.tsx'
import type { LandingMetrics } from '../src/components/landing-page.tsx'
import { validateLandingFixtures } from '../src/components/landing/landing-fixtures.ts'
import type { PortalBuildMeta } from '../src/components/source-link.tsx'
import { compactDecisions } from '../src/lib/decisions-projection.ts'
import {
  extractAllPortalProjections,
  extractArchitectureProjection,
} from './extractors/index.ts'

const repoRoot = resolve(import.meta.dirname, '../../..')
const docsPackageRoot = resolve(repoRoot, 'apps/docs')
const generatedRoot = resolve(docsPackageRoot, '.generated')
const generatedDocsRoot = resolve(generatedRoot, 'docs')
const generatedDataRoot = resolve(generatedRoot, 'data')

const LEADING_FRONTMATTER = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/

export function resolveRepositoryRef(environment: NodeJS.ProcessEnv, cwd = repoRoot): string {
  const fromEnv = environment.DOCS_REPOSITORY_REF?.trim()
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
  } catch {
    return 'main'
  }
}

export function resolveRepositoryUrl(environment: NodeJS.ProcessEnv): string {
  return (environment.DOCS_REPOSITORY_URL ?? 'https://github.com/CaiZongyuan/clinmesh').replace(/\/$/, '')
}

function repoRelative(absPath: string, rootDir: string): string {
  return relative(rootDir, absPath).split(sep).join('/')
}

function isExternalOrSiteAbsolute(url: string): boolean {
  return url.startsWith('#')
    || url.startsWith('//')
    || url.startsWith('/')
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)
}

/**
 * 通用公开 Markdown 投影中严禁对外生成链接的非公开目标前缀（尤其阻断 `proposed/` 与 `rejected/` 提案外泄）。
 * Zone 1 已入库且有意由公开文档指向 GitHub 源码／清单的路径（如 `packages/`、`apps/`、`data/`）不受此限。
 */
const FORBIDDEN_PUBLIC_LINK_PREFIXES: readonly string[] = [
  'docs/decisions/proposed/',
  'docs/decisions/rejected/',
  'docs/postmortem/',
  'docs/benchmarks/',
  'imaging-assets/',
  'pathology-assets/',
  'references/',
  '.data/',
  '.env',
  '.agents/',
  '.claude/',
  '.prototypes/',
]

const FORBIDDEN_PUBLIC_URL_PATH_PATTERN = /(?:^|\/)(?:docs\/decisions|architecture\/decisions|decisions)\/(?:proposed|rejected)(?:\/|$)/i

function decodeUrlSafely(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function isForbiddenPublicLinkTarget(repoRelativePath: string): boolean {
  const normalized = repoRelativePath.replaceAll('\\', '/').replace(/^\.\//, '')
  return FORBIDDEN_PUBLIC_LINK_PREFIXES.some((prefix) => {
    const cleanPrefix = prefix.replace(/\/$/, '')
    if (cleanPrefix === '.env') {
      return normalized === '.env'
        || normalized.startsWith('.env.')
        || normalized.startsWith('.env/')
        || normalized.includes('/.env')
    }
    return normalized === cleanPrefix || normalized.startsWith(prefix)
  })
}

function isForbiddenExternalOrSiteAbsoluteUrl(rawUrl: string): boolean {
  const { path } = splitTarget(rawUrl)
  if (path === '') return false
  const decoded = decodeUrlSafely(path).replaceAll('\\', '/')
  return FORBIDDEN_PUBLIC_URL_PATH_PATTERN.test(decoded)
}

function skipWhitespace(source: string, start: number): number {
  let index = start
  while (/\s/.test(source[index] ?? '')) index += 1
  return index
}

function labelEnd(source: string): number {
  const first = source.indexOf('[')
  if (first === -1) return -1
  let depth = 0
  for (let index = first; index < source.length; index += 1) {
    const char = source[index]
    if (char === '\\') index += 1
    else if (char === '[') depth += 1
    else if (char === ']') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function destinationRange(rawNode: string, type: 'link' | 'image' | 'definition'): { start: number; end: number } {
  const endOfLabel = labelEnd(rawNode)
  if (endOfLabel === -1) throw new Error(`project-doc-site: cannot locate label end in ${JSON.stringify(rawNode)}`)

  let start: number
  if (type === 'definition') {
    const colon = rawNode.indexOf(':', endOfLabel + 1)
    if (colon === -1) throw new Error(`project-doc-site: cannot locate definition separator in ${JSON.stringify(rawNode)}`)
    start = skipWhitespace(rawNode, colon + 1)
  } else {
    if (rawNode[endOfLabel + 1] !== '(') throw new Error(`project-doc-site: cannot locate inline destination in ${JSON.stringify(rawNode)}`)
    start = skipWhitespace(rawNode, endOfLabel + 2)
  }

  if (rawNode[start] === '<') {
    for (let index = start + 1; index < rawNode.length; index += 1) {
      if (rawNode[index] === '\\') index += 1
      else if (rawNode[index] === '>') return { start: start + 1, end: index }
    }
    throw new Error(`project-doc-site: cannot locate angle-bracket destination end in ${JSON.stringify(rawNode)}`)
  }

  let depth = 0
  for (let index = start; index < rawNode.length; index += 1) {
    const char = rawNode[index]
    if (char === '\\') index += 1
    else if (char === '(') depth += 1
    else if (char === ')') {
      if (depth === 0) return { start, end: index }
      depth -= 1
    } else if (/\s/.test(char ?? '') && depth === 0) return { start, end: index }
  }
  return { start, end: rawNode.length }
}

function splitTarget(url: string): { path: string; suffix: string } {
  const boundary = url.search(/[?#]/)
  if (boundary === -1) return { path: url, suffix: '' }
  return { path: url.slice(0, boundary), suffix: url.slice(boundary) }
}

function buildSourceLookup(pages: readonly PublicDocPage[]): Map<string, PublicDocPage> {
  const lookup = new Map<string, PublicDocPage>()
  for (const page of pages) {
    for (const source of [page.source, ...(page.sourceAliases ?? [])]) {
      if (lookup.has(source)) {
        throw new Error(`project-doc-site: duplicate public source or alias ${JSON.stringify(source)}`)
      }
      lookup.set(source, page)
    }
  }
  return lookup
}

function resolveRepositoryTarget(
  sourceAbs: string,
  rawPath: string,
  rootDir: string,
): { absPath: string; line?: number } {
  const decoded = decodeURIComponent(rawPath)
  let absPath = resolve(dirname(sourceAbs), decoded)
  if (existsSync(absPath)) return { absPath }

  const lineMatch = decoded.match(/:(\d+)$/)
  if (lineMatch?.[1] !== undefined) {
    absPath = resolve(dirname(sourceAbs), decoded.slice(0, -lineMatch[0].length))
    if (existsSync(absPath)) return { absPath, line: Number.parseInt(lineMatch[1], 10) }
  }

  if (extname(decoded) === '') {
    const markdown = resolve(dirname(sourceAbs), `${decoded}.md`)
    if (existsSync(markdown)) return { absPath: markdown }
    const index = resolve(dirname(sourceAbs), decoded, 'index.md')
    if (existsSync(index)) return { absPath: index }
  }

  throw new Error(`project-doc-site: ${repoRelative(sourceAbs, rootDir)} links to missing path ${JSON.stringify(rawPath)}`)
}

function repositoryCommitUrl(
  absPath: string,
  line: number | undefined,
  suffix: string,
  repositoryRef: string,
  repositoryUrl: string,
  rootDir: string,
): string {
  const path = repoRelative(absPath, rootDir)
  const kind = lstatSync(absPath).isDirectory() ? 'tree' : 'blob'
  const targetSuffix = line === undefined ? suffix : `#L${line}`
  return `${repositoryUrl}/${kind}/${repositoryRef}/${path}${targetSuffix}`
}

function routeRelativeTarget(fromRoute: string, toRoute: string, suffix: string): string {
  const fromDir = posix.dirname(fromRoute)
  const rel = posix.relative(fromDir, toRoute)
  return `${rel.startsWith('.') ? rel : `./${rel}`}${suffix}`
}

/**
 * Escapes bare `<` / `{` / `}` in prose lines (outside fenced code blocks and inline code)
 * that would otherwise trigger MDX JSX parse errors in Rspress v2, while preserving safe `<a id="..."></a>` anchors.
 */
export function sanitizeMarkdownForMdx(markdown: string): string {
  const lines = markdown.split('\n')
  const out: string[] = []
  let inFence = false
  let fenceMarker = ''

  for (const line of lines) {
    const trimmed = line.trimStart()
    if (!inFence && (trimmed.startsWith('```') || trimmed.startsWith('~~~'))) {
      inFence = true
      fenceMarker = trimmed.slice(0, 3)
      out.push(line)
      continue
    }
    if (inFence) {
      if (trimmed.startsWith(fenceMarker)) {
        inFence = false
        fenceMarker = ''
      }
      out.push(line)
      continue
    }

    // Split line by inline code spans so we never touch code inside backticks
    const parts = line.split(/(`+[^`]*`+)/g)
    const sanitized = parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part
        return part
          // Preserve explicit HTML anchor tags `<a id="..."></a>`, escape stray `<` before digits/Chinese/uppercase/punctuation
          .replace(/<(?!\/?a(?:\s+id="[^"]*"|\s+name="[^"]*")?\s*>|br\s*\/?>)/gi, '&lt;')
          .replace(/\{/g, '&#123;')
          .replace(/\}/g, '&#125;')
      })
      .join('')
    out.push(sanitized)
  }

  return out.join('\n')
}

export interface RewriteOptions {
  readonly sourcePath: string
  readonly route: string
  readonly pages: readonly PublicDocPage[]
  readonly rootDir: string
  readonly repositoryRef: string
  readonly repositoryUrl: string
  readonly placeImage?: (absPath: string) => string
}

export function rewriteMarkdownLinks(source: string, options: RewriteOptions): string {
  const sourceAbs = resolve(options.rootDir, options.sourcePath)
  const repoRealRoot = realpathSync(options.rootDir)
  const lookup = buildSourceLookup(options.pages)
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  const replacements: { start: number; end: number; value: string }[] = []

  const rewriteNode = (node: Extract<Nodes, { type: 'link' | 'image' | 'definition' }>): void => {
    if (isExternalOrSiteAbsolute(node.url)) {
      if (isForbiddenExternalOrSiteAbsoluteUrl(node.url)) {
        throw new Error(
          `project-doc-site: ${options.sourcePath} links to forbidden non-public target ${JSON.stringify(node.url)}`,
        )
      }
      return
    }
    const { path, suffix } = splitTarget(node.url)
    if (path === '') return
    const decodedPath = decodeUrlSafely(path).replace(/:\d+$/, '')
    const candidateRel = repoRelative(resolve(dirname(sourceAbs), decodedPath), options.rootDir)
    if (isForbiddenPublicLinkTarget(candidateRel)) {
      throw new Error(
        `project-doc-site: ${options.sourcePath} links to forbidden non-public target ${JSON.stringify(candidateRel)} (via ${JSON.stringify(node.url)})`,
      )
    }
    const { absPath, line } = resolveRepositoryTarget(sourceAbs, path, options.rootDir)
    const targetRel = repoRelative(absPath, options.rootDir)
    if (isForbiddenPublicLinkTarget(targetRel)) {
      throw new Error(
        `project-doc-site: ${options.sourcePath} links to forbidden non-public target ${JSON.stringify(targetRel)} (via ${JSON.stringify(node.url)})`,
      )
    }
    const resolvedRealRel = repoRelative(realpathSync(absPath), repoRealRoot)
    if (isForbiddenPublicLinkTarget(resolvedRealRel)) {
      throw new Error(
        `project-doc-site: ${options.sourcePath} links to forbidden non-public target ${JSON.stringify(resolvedRealRel)} (via ${JSON.stringify(node.url)})`,
      )
    }
    const published = lookup.get(targetRel)

    const nextUrl = published !== undefined
      ? routeRelativeTarget(options.route, published.route, suffix)
      : node.type === 'image' && options.placeImage !== undefined
        ? `${options.placeImage(absPath)}${suffix}`
        : repositoryCommitUrl(absPath, line, suffix, options.repositoryRef, options.repositoryUrl, options.rootDir)

    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) return
    const range = destinationRange(source.slice(start, end), node.type)
    replacements.push({ start: start + range.start, end: start + range.end, value: nextUrl })
  }

  const visit = (node: Nodes): void => {
    if ((node.type === 'link' || node.type === 'image' || node.type === 'definition') && 'url' in node) {
      rewriteNode(node)
    }
    if ('children' in node) {
      for (const child of node.children) visit(child)
    }
  }
  visit(tree)

  replacements.sort((a, b) => b.start - a.start)
  let rewritten = source
  for (const item of replacements) {
    rewritten = `${rewritten.slice(0, item.start)}${item.value}${rewritten.slice(item.end)}`
  }
  return rewritten
}

const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function deriveArchitectureProjection(rootDir = repoRoot) {
  return extractArchitectureProjection(rootDir)
}

export function deriveAgentSurfaceStats(): AgentSurfaceStats {
  let read = 0
  let write = 0
  let highRiskWrite = 0
  let query = 0
  let draft = 0
  let preview = 0
  let propose = 0
  let command = 0
  const skillCounts = new Map<string, number>()

  for (const op of hisOperationCatalog) {
    if (op.risk === 'read') read += 1
    else if (op.risk === 'write') write += 1
    else highRiskWrite += 1

    if (op.mode === 'query') query += 1
    else if (op.mode === 'draft') draft += 1
    else if (op.mode === 'preview') preview += 1
    else if (op.mode === 'propose') propose += 1
    else command += 1

    skillCounts.set(op.skill, (skillCounts.get(op.skill) ?? 0) + 1)
  }

  return {
    totalOperations: hisOperationCatalog.length,
    byRisk: { read, write, highRiskWrite },
    byMode: { query, draft, preview, propose, command },
    skills: [...skillCounts.entries()]
      .sort((a, b) => b[1] - a[1] || compareCodePoints(a[0], b[0]))
      .map(([skill, count]) => ({ skill, count })),
  }
}

function writeUtf8Lf(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const normalized = content.replace(/\r\n/g, '\n')
  writeFileSync(filePath, normalized.endsWith('\n') ? normalized : `${normalized}\n`, 'utf8')
}

function copyPublicAssets(): void {
  const sourcePublic = resolve(docsPackageRoot, 'public')
  const targetPublic = resolve(generatedDocsRoot, 'public')
  if (!existsSync(sourcePublic)) return
  mkdirSync(targetPublic, { recursive: true })
  for (const entry of readdirSync(sourcePublic, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    copyFileSync(resolve(sourcePublic, entry.name), resolve(targetPublic, entry.name))
  }
}

function relativeImportFromRoute(route: string, targetFromDocsPkg: string): string {
  const fromDir = posix.dirname(posix.join('.generated/docs', route))
  const rel = posix.relative(fromDir, targetFromDocsPkg)
  return rel.startsWith('.') ? rel : `./${rel}`
}

interface InteractiveTemplateSpec {
  readonly pageType?: 'custom' | 'blank'
  readonly heading?: string
  readonly lead?: string
  readonly dataFile?: string
  readonly dataProp?: string
  readonly componentPath: string
  readonly componentName: string
  readonly extraProps?: string
}

const INTERACTIVE_TEMPLATE_SPECS: Readonly<Record<InteractiveTemplateId, InteractiveTemplateSpec>> = {
  landing: {
    pageType: 'custom',
    dataFile: '.generated/data/landing-summary.json',
    dataProp: 'summary',
    componentPath: 'src/components/landing-page.tsx',
    componentName: 'LandingPage',
    extraProps: 'metrics={portalMeta.metrics}',
  },
  'live-sandbox': {
    pageType: 'blank',
    componentPath: 'src/components/sandbox/live-sandbox-page.tsx',
    componentName: 'LiveSandboxPage',
  },
  'docs-system-map': {
    heading: 'ClinMesh 系统地图与文档入口',
    lead: '以分层架构拓扑与门诊业务主干作为研发首页：点选任意区块直达合同文档、业务对象、上下游依赖与锁定提交源码。',
    dataFile: '.generated/data/home-map.json',
    dataProp: 'data',
    componentPath: 'src/components/views/system-map-home.tsx',
    componentName: 'SystemMapHome',
  },
  'entity-hub': {
    heading: '统一实体枢纽与双向反链',
    lead: '以统一实体索引串联术语、业务对象、动作、规则、Operation、代码模块、已落地 ADR 与公开文档页，支持一跳局部图与面包屑回溯。',
    dataFile: '.generated/data/entities.json',
    dataProp: 'data',
    componentPath: 'src/components/views/entity-hub.tsx',
    componentName: 'EntityHubView',
  },
  'glossary-directory': {
    heading: '四上下文领域词典索引',
    lead: '覆盖医院业务域（Clinical HIS）、数据资产与治理域（Data Assets & Governance）、仿真评测域（Simulation）与系统智能体域（System & Agent），高亮易混反模式（Avoid）与公开文档反链。',
    dataFile: '.generated/data/glossaries.json',
    dataProp: 'data',
    componentPath: 'src/components/views/glossary-directory.tsx',
    componentName: 'GlossaryDirectory',
  },
  'workflows-blueprint': {
    heading: '现场普通门诊全链路服务蓝图',
    lead: '以 8 门诊阶段 × 5 层架构泳道对齐岗位操作、工作台界面（MU）、受控 Operation、对象状态与拦截门禁，清晰区分 Encounter 完诊与 Scenario Run 收敛。',
    dataFile: '.generated/data/workflow-blueprint.json',
    dataProp: 'data',
    componentPath: 'src/components/views/workflow-blueprint.tsx',
    componentName: 'WorkflowBlueprintView',
  },
  'ontology-objects': {
    heading: '业务对象与生命周期状态机',
    lead: '默认以交互状态机呈现业务对象（M1）流转、M5 授权、M3 门禁、ME 事件与 Operation 绑定，并可一键切换全域对象关系图。',
    dataFile: '.generated/data/outpatient-ontology.json',
    dataProp: 'projection',
    componentPath: 'src/components/views/object-lifecycle-view.tsx',
    componentName: 'ObjectLifecycleView',
  },
  'ontology-actions': {
    heading: '业务动作演练场（ActionPlayground）',
    lead: '所有演练样例均经过真实的 `@clinmesh/contracts` Operation Catalog Zod Schema 与合同回归测试校验，覆盖成功执行、门禁阻断、权限拒绝、并发冲突与未知结果回执恢复。',
    dataFile: '.generated/data/outpatient-ontology.json',
    dataProp: 'projection',
    componentPath: 'src/components/action-playground.tsx',
    componentName: 'ActionPlayground',
  },
  'ontology-models': {
    heading: '11 模型全景与映射索引',
    lead: 'ClinMesh 业务本体与 `ontology-plus` 的 11 模型 YAML 格式保持 100% 往返兼容，同时在展示层遵循 ClinMesh 领域母语（`M4 -> 业务联动 Automation`，`M5 -> 岗位与授权 Practitioner Role & Authorization Policy`），并通过独立 `bindings.yaml` 解耦实现路径。',
    dataFile: '.generated/data/outpatient-ontology.json',
    dataProp: 'projection',
    componentPath: 'src/components/ontology-models-explorer.tsx',
    componentName: 'OntologyModelsExplorer',
  },
  'architecture-layered': {
    heading: '分层系统架构剖面与边界校验',
    lead: '五层建筑纵剖面实时叠加工作区跨层依赖穿越线，并对照 `packages/AGENTS.md` 与边界门禁脚本展示 6 条架构规则扫描结果，与路线图规划项严格分离。',
    dataFile: '.generated/data/architecture.json',
    dataProp: 'data',
    componentPath: 'src/components/views/architecture-layered.tsx',
    componentName: 'ArchitectureLayeredView',
  },
  'mechanism-command-pipeline': {
    heading: '受控 Command 写入链路五维拆解',
    lead: '从概念架构、端到端 Mermaid 时序、真实 Drizzle SQLite 表结构、六类失败与恢复决策矩阵及源码测试地图 5 个正交视角拆解写入可靠性合同。',
    dataFile: '.generated/data/mechanism-command.json',
    dataProp: 'data',
    componentPath: 'src/components/views/command-mechanism-view.tsx',
    componentName: 'CommandMechanismView',
  },
  'decisions-timeline': {
    heading: '架构决策演进时间线（Implemented ADRs）',
    lead: '聚合全部已落地 Agent Notes（严禁投影 `proposed/` 与 `rejected/`），按月度里程碑展开问题、核心决议、备选取舍与后果并反链受影响模块。',
    dataFile: '.generated/data/decisions.json',
    dataProp: 'data',
    componentPath: 'src/components/views/decisions-timeline.tsx',
    componentName: 'DecisionsTimeline',
  },
  'ui-storybook': {
    heading: '临床组件交互工作台（Storybook）',
    lead: '直接扫描并运行工作区 `@clinmesh/ui` 与 `@clinmesh/web` 源码组件，支持亮暗画布、多视口、三档字号、实时 Props 调参、临床门禁联动与实时 JSX 导出。',
    dataFile: '.generated/data/design-system.json',
    dataProp: 'data',
    componentPath: 'src/components/views/design-workbench.tsx',
    componentName: 'DesignWorkbench',
  },
  'agent-overview': {
    heading: 'Agent 操作面与安全边界',
    lead: 'ClinMesh 为院内交互式 `Clinician Assistant` 与受限任务 Agent（`clinmesh` CLI）提供统一业务内核与唯一 `Clinical Risk Tier`，严禁绕过受控 Command 与人工确认红线。',
    dataFile: '.generated/data/agent-surface.json',
    dataProp: 'stats',
    componentPath: 'src/components/agent-surface-overview.tsx',
    componentName: 'AgentSurfaceOverview',
  },
  'operations-reference': {
    heading: 'HIS Operation 分面树与契约参考',
    lead: '基于 `@clinmesh/contracts` 权威 Operation Catalog 确定性派生，提供三层分面导航树、防护契约、授权岗位、Zod 输入输出字段树与 CLI 调用参考。',
    dataFile: '.generated/data/operations.json',
    dataProp: 'data',
    componentPath: 'src/components/views/operations-reference.tsx',
    componentName: 'OperationsReference',
  },
  'agent-traces': {
    heading: 'Agent 评测轨迹瀑布分析（Waterfall）',
    lead: '基于脱敏后的受控评测轨迹，以嵌套瀑布流解剖每轮 TTFT、工具调用、QuickJS 编排、Oracle 真值断言与安全边界。',
    dataFile: '.generated/data/benchmarks.json',
    dataProp: 'data',
    componentPath: 'src/components/views/benchmark-waterfall.tsx',
    componentName: 'BenchmarkWaterfallView',
  },
}

const MECHANISM_CALLOUT_SOURCES = new Set<string>([
  'docs/architecture/fhir-and-commands.md',
  'docs/architecture/storage.md',
  'docs/architecture/security-and-reliability.md',
])

function generateInteractiveShellPages(): void {
  for (const page of INTERACTIVE_PORTAL_PAGES) {
    const spec = INTERACTIVE_TEMPLATE_SPECS[page.template]
    const frontmatterLines = ['---']
    if (spec.pageType !== undefined) frontmatterLines.push(`pageType: ${spec.pageType}`)
    frontmatterLines.push(`title: ${JSON.stringify(page.title)}`)
    if (page.wide === true) frontmatterLines.push('outline: false')
    frontmatterLines.push('---')

    const portalMetaImport = relativeImportFromRoute(page.route, '.generated/data/portal-meta.json')
    const componentImport = relativeImportFromRoute(page.route, spec.componentPath)
    const lines: string[] = [
      ...frontmatterLines,
      '',
      `import portalMeta from ${JSON.stringify(portalMetaImport)}`,
    ]

    const propList: string[] = ['meta={portalMeta.buildMeta}']
    if (spec.dataFile !== undefined && spec.dataProp !== undefined) {
      const dataImport = relativeImportFromRoute(page.route, spec.dataFile)
      lines.push(`import viewData from ${JSON.stringify(dataImport)}`)
      propList.push(`${spec.dataProp}={viewData}`)
    }
    if (spec.extraProps !== undefined) propList.push(spec.extraProps)
    lines.push(`import { ${spec.componentName} } from ${JSON.stringify(componentImport)}`)
    lines.push('')
    if (spec.heading !== undefined) {
      lines.push(`# ${spec.heading}`)
      lines.push('')
    }
    if (spec.lead !== undefined) {
      lines.push(spec.lead)
      lines.push('')
    }
    lines.push(`<${spec.componentName} ${propList.join(' ')} />`)

    writeUtf8Lf(resolve(generatedDocsRoot, page.route), lines.join('\n'))
  }
}

export function projectDocSite(options?: {
  readonly rootDir?: string
  readonly env?: NodeJS.ProcessEnv
}): {
  readonly publicPagesProjected: number
  readonly interactivePagesGenerated: number
  readonly imagesCopied: number
  readonly ontologyObjects: number
} {
  const rootDir = options?.rootDir ?? repoRoot
  const env = options?.env ?? process.env
  const repositoryRef = resolveRepositoryRef(env, rootDir)
  const repositoryUrl = resolveRepositoryUrl(env)

  // 1. Strict allowlist safety guard
  for (const page of PUBLIC_DOC_PAGES) {
    if (isForbiddenPublicSource(page.source)) {
      throw new Error(`project-doc-site: forbidden private source in allowlist: ${page.source}`)
    }
    const sourceAbs = resolve(rootDir, page.source)
    if (!existsSync(sourceAbs)) {
      throw new Error(`project-doc-site: allowlisted source does not exist: ${page.source}`)
    }
  }

  // 2. Load, validate, and deterministically project outpatient ontology
  const ontologyDir = resolve(rootDir, 'docs/ontology/outpatient')
  const loadedOntology = loadClinMeshOntologyPackage(ontologyDir)
  const validation = validateClinMeshOntology({
    suite: loadedOntology.suite,
    bindings: loadedOntology.bindings,
    actionFixtures: loadedOntology.actionFixtures,
    operationCatalog: hisOperationCatalog,
    repoRoot: rootDir,
    parseErrors: loadedOntology.parseErrors,
    bindingParseErrors: loadedOntology.bindingParseErrors,
  })
  if (!validation.valid) {
    const details = validation.diagnostics
      .filter(item => item.tier === 'ERROR')
      .map(item => `  [${item.scope}][${item.code}] ${item.messageZh}`)
      .join('\n')
    throw new Error(`project-doc-site: ontology validation failed:\n${details}`)
  }
  const ontologyProjection = projectClinMeshOntology(
    loadedOntology.suite,
    loadedOntology.bindings,
    hisOperationCatalog,
    loadedOntology.actionFixtures,
  )

  // 3. Validate static landing fixtures and run single-pass deterministic extractors
  validateLandingFixtures()
  const agentSurfaceStats = deriveAgentSurfaceStats()
  const projections = extractAllPortalProjections({
    rootDir,
    ontology: ontologyProjection,
    agentSurface: agentSurfaceStats,
  })
  const architectureProjection = projections.architecture

  const buildMeta: PortalBuildMeta = {
    repositoryUrl,
    repositoryRef,
    generatedAtRef: repositoryRef.slice(0, 12),
    branchHint: env.GITHUB_REF_NAME ?? 'local',
  }

  const metrics: LandingMetrics = {
    objectCount: ontologyProjection.meta.counts.businessObjects,
    actionCount: ontologyProjection.meta.counts.actions,
    ruleCount: ontologyProjection.meta.counts.rules,
    catalogOperationCount: hisOperationCatalog.length,
    workspacePackageCount: architectureProjection.modules.filter(m => m.kind === 'app' || m.kind === 'package').length,
    publicDocCount: PUBLIC_DOC_PAGES.length,
  }

  // 4. Clean & recreate .generated deterministically
  rmSync(generatedRoot, { recursive: true, force: true })
  mkdirSync(generatedDocsRoot, { recursive: true })
  mkdirSync(generatedDataRoot, { recursive: true })

  writeUtf8Lf(resolve(generatedDataRoot, 'portal-meta.json'), JSON.stringify({ buildMeta, metrics }, null, 2))
  writeUtf8Lf(resolve(generatedDataRoot, 'outpatient-ontology.json'), JSON.stringify(ontologyProjection))
  writeUtf8Lf(resolve(generatedDataRoot, 'architecture.json'), JSON.stringify(projections.architecture))
  writeUtf8Lf(resolve(generatedDataRoot, 'agent-surface.json'), JSON.stringify(agentSurfaceStats))
  writeUtf8Lf(resolve(generatedDataRoot, 'glossaries.json'), JSON.stringify(projections.glossaries))
  writeUtf8Lf(resolve(generatedDataRoot, 'decisions.json'), JSON.stringify(compactDecisions(projections.decisions)))
  writeUtf8Lf(resolve(generatedDataRoot, 'operations.json'), JSON.stringify(projections.operations))
  writeUtf8Lf(resolve(generatedDataRoot, 'mechanism-command.json'), JSON.stringify(projections.commandMechanism))
  writeUtf8Lf(resolve(generatedDataRoot, 'design-system.json'), JSON.stringify(projections.designSystem))
  writeUtf8Lf(resolve(generatedDataRoot, 'benchmarks.json'), JSON.stringify(projections.benchmarks))
  writeUtf8Lf(resolve(generatedDataRoot, 'workflow-blueprint.json'), JSON.stringify(projections.workflowBlueprint))
  writeUtf8Lf(resolve(generatedDataRoot, 'roadmap.json'), JSON.stringify(projections.roadmap))
  writeUtf8Lf(resolve(generatedDataRoot, 'home-map.json'), JSON.stringify(projections.homeMap))
  writeUtf8Lf(resolve(generatedDataRoot, 'entities.json'), JSON.stringify(projections.entities))
  writeUtf8Lf(resolve(generatedDataRoot, 'landing-summary.json'), JSON.stringify(projections.landingSummary))

  // 5. Project all allowlisted Markdown pages with commit-pinned source links & MDX safety
  const repoRealRoot = realpathSync(rootDir)
  const copiedImages = new Map<string, string>()

  const placeImageForRoute = (route: string) => (absPath: string): string => {
    const real = realpathSync(absPath)
    if (!real.startsWith(`${repoRealRoot}${sep}`) && real !== repoRealRoot) {
      throw new Error(`project-doc-site: image escapes repository root: ${absPath}`)
    }
    const relSource = repoRelative(real, repoRealRoot)
    if (isForbiddenPublicSource(relSource)) {
      throw new Error(`project-doc-site: image resides in forbidden private directory: ${relSource}`)
    }
    let assetRoute = copiedImages.get(real)
    if (assetRoute === undefined) {
      assetRoute = `assets/${relSource.replaceAll('/', '__')}`
      const targetAbs = resolve(generatedDocsRoot, assetRoute)
      mkdirSync(dirname(targetAbs), { recursive: true })
      copyFileSync(real, targetAbs)
      copiedImages.set(real, assetRoute)
    }
    return routeRelativeTarget(route, assetRoute, '')
  }

  for (const page of PUBLIC_DOC_PAGES) {
    const raw = readFileSync(resolve(rootDir, page.source), 'utf8').replace(/\r\n/g, '\n')
    const strippedBody = raw.replace(LEADING_FRONTMATTER, '')
    const rewritten = rewriteMarkdownLinks(strippedBody, {
      sourcePath: page.source,
      route: page.route,
      pages: PUBLIC_DOC_PAGES,
      rootDir,
      repositoryRef,
      repositoryUrl,
      placeImage: placeImageForRoute(page.route),
    })
    const safeMdxBody = sanitizeMarkdownForMdx(rewritten)
    const sourceCommitUrl = `${repositoryUrl}/blob/${repositoryRef}/${page.source}`
    const statusBadge = page.status === 'planned' ? '规划方向（Planned）' : '已核实现状（Implemented）'
    const isRoadmapPage = page.source === 'docs/ROADMAP.md'
    const frontmatter = isRoadmapPage
      ? `---\ntitle: ${JSON.stringify(page.title)}\noutline: false\n---\n\n`
      : `---\ntitle: ${JSON.stringify(page.title)}\n---\n\n`

    let topProjectionBlock = ''
    if (isRoadmapPage) {
      const portalMetaImport = relativeImportFromRoute(page.route, '.generated/data/portal-meta.json')
      const roadmapDataImport = relativeImportFromRoute(page.route, '.generated/data/roadmap.json')
      const roadmapCompImport = relativeImportFromRoute(page.route, 'src/components/views/roadmap-timeline.tsx')
      topProjectionBlock = [
        `import portalMeta from ${JSON.stringify(portalMetaImport)}`,
        `import roadmapData from ${JSON.stringify(roadmapDataImport)}`,
        `import { RoadmapTimelineView } from ${JSON.stringify(roadmapCompImport)}`,
        '',
        '<RoadmapTimelineView data={roadmapData} meta={portalMeta.buildMeta} />',
        '',
        '---',
        '',
      ].join('\n')
    } else if (MECHANISM_CALLOUT_SOURCES.has(page.source)) {
      const mechRel = routeRelativeTarget(page.route, 'architecture/mechanisms/command-pipeline.mdx', '')
      topProjectionBlock = `> **交互机制图解**：推荐先打开 [受控 Command 写入链路五维拆解](${mechRel})，从概念架构、Mermaid 时序、真实 SQLite DDL、六类失败恢复矩阵与源码地图快速建立心智模型，再回读下方权威文本合同。\n\n`
    }

    const provenanceFooter = `\n\n---\n\n> **权威来源**：[${page.source}](${sourceCommitUrl}) · 状态：${statusBadge} · 锁定提交 \`${repositoryRef.slice(0, 12)}\`\n`
    writeUtf8Lf(resolve(generatedDocsRoot, page.route), `${frontmatter}${topProjectionBlock}${safeMdxBody}${provenanceFooter}`)
  }

  // 6. Generate thin interactive shell MDX pages and copy public assets
  generateInteractiveShellPages()
  copyPublicAssets()

  return {
    publicPagesProjected: PUBLIC_DOC_PAGES.length,
    interactivePagesGenerated: INTERACTIVE_PORTAL_PAGES.length,
    imagesCopied: copiedImages.size,
    ontologyObjects: ontologyProjection.meta.counts.businessObjects,
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = projectDocSite()
  console.log(
    `project-doc-site: projected ${result.publicPagesProjected} public doc(s), `
    + `${result.interactivePagesGenerated} interactive page(s), `
    + `${result.ontologyObjects} ontology business object(s), `
    + `${result.imagesCopied} image asset(s).`,
  )
}
