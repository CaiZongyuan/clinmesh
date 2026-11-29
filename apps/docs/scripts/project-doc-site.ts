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
import { basename, dirname, extname, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { hisOperationCatalog } from '../../../packages/contracts/src/his-operations.ts'
import { loadClinMeshOntologyPackage } from '../../../packages/ontology/src/bindings.ts'
import { projectClinMeshOntology } from '../../../packages/ontology/src/projection.ts'
import { validateClinMeshOntology } from '../../../packages/ontology/src/validator.ts'
import {
  INTERACTIVE_PORTAL_PAGES,
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
  type PublicDocPage,
} from '../public-manifest.ts'
import type { AgentSurfaceStats } from '../src/components/agent-surface-overview.tsx'
import type { ArchitectureModuleNode, ArchitectureProjection } from '../src/components/architecture-explorer.tsx'
import type { LandingMetrics } from '../src/components/landing-page.tsx'
import type { PortalBuildMeta } from '../src/components/source-link.tsx'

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
  const lookup = buildSourceLookup(options.pages)
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  const replacements: { start: number; end: number; value: string }[] = []

  const rewriteNode = (node: Extract<Nodes, { type: 'link' | 'image' | 'definition' }>): void => {
    if (isExternalOrSiteAbsolute(node.url)) return
    const { path, suffix } = splitTarget(node.url)
    if (path === '') return
    const { absPath, line } = resolveRepositoryTarget(sourceAbs, path, options.rootDir)
    const targetRel = repoRelative(absPath, options.rootDir)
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

function readWorkspacePackageDeps(pkgDir: string): { name: string; workspaceDeps: string[] } {
  const raw = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8')) as {
    name?: string
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const deps = { ...raw.dependencies, ...raw.devDependencies }
  const workspaceDeps = Object.entries(deps)
    .filter(([, version]) => version.startsWith('workspace:'))
    .map(([depName]) => depName)
    .sort()
  return { name: raw.name ?? basename(pkgDir), workspaceDeps }
}

export function deriveArchitectureProjection(rootDir = repoRoot): ArchitectureProjection {
  const pkgSummaries: Record<string, { layer: ArchitectureModuleNode['layer']; summary: string; docRoute?: string }> = {
    'apps/web': {
      layer: 'client',
      summary: '独立 HIS Web 工作台（React 19 + Tailwind 4 + @ui-sdk/react + 内置 pi-durable 临床助手与语音交互）',
      docRoute: '/architecture/frontend-architecture',
    },
    'apps/cli': {
      layer: 'client',
      summary: '面向任务 Agent 与运维的 schema 驱动 CLI，基于单岗位短期 Capability Grant 执行受控操作',
      docRoute: '/agent/capabilities',
    },
    'apps/docs': {
      layer: 'client',
      summary: 'Rspress 静态交互式文档门户，从权威文档、本体与真实组件确定性投影构建',
      docRoute: '/architecture/decisions/interactive-docs-ontology-portal',
    },
    'apps/server': {
      layer: 'server',
      summary: 'Hono 单进程模块化单体服务端：身份上下文、共享 CommandExecutor、FHIR R5 只读路由、持久 outbox 与仿真内核',
      docRoute: '/architecture/system',
    },
    'packages/contracts': {
      layer: 'shared',
      summary: `权威 Zod Schema、${hisOperationCatalog.length} 项 HIS Operation Catalog、FHIR/业务 DTO 与共享风险分级定义`,
      docRoute: '/architecture/fhir-and-commands',
    },
    'packages/core': {
      layer: 'shared',
      summary: '无平台领域纯函数（临床评分、专病组套预筛、用药安全、DRG/医保纯规则与文书差异计算）',
      docRoute: '/architecture/clinical-decision-support',
    },
    'packages/ui': {
      layer: 'shared',
      summary: '基于 @ui-sdk/react 与 Tailwind 4 语义 Token 的高密度临床 UI 原语与外观主题引擎',
      docRoute: '/ui/design',
    },
    'packages/ontology': {
      layer: 'shared',
      summary: '兼容 Ontology Plus 11 模型 YAML 的自包含解析、双层校验与业务对象中心投影包',
      docRoute: '/ontology/',
    },
  }

  const ownerCountMap = new Map<string, number>()
  for (const op of hisOperationCatalog) {
    ownerCountMap.set(op.handlerOwner, (ownerCountMap.get(op.handlerOwner) ?? 0) + 1)
  }
  const handlerOwnerCounts = [...ownerCountMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([owner, count]) => ({ owner, count }))

  const modules: ArchitectureModuleNode[] = []
  const edges: { from: string; to: string; label: string; status: 'implemented' | 'planned' }[] = []
  const nameToId = new Map<string, string>()

  const workspaceEntries: { relDir: string; kind: 'app' | 'package' }[] = []
  for (const group of ['apps', 'packages'] as const) {
    const baseDir = resolve(rootDir, group)
    if (!existsSync(baseDir)) continue
    for (const entry of readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue
      const pkgJson = resolve(baseDir, entry.name, 'package.json')
      if (!existsSync(pkgJson)) continue
      workspaceEntries.push({
        relDir: `${group}/${entry.name}`,
        kind: group === 'apps' ? 'app' : 'package',
      })
    }
  }

  const parsedDeps = new Map<string, string[]>()
  for (const item of workspaceEntries) {
    const info = readWorkspacePackageDeps(resolve(rootDir, item.relDir))
    nameToId.set(info.name, item.relDir)
    parsedDeps.set(item.relDir, info.workspaceDeps)
  }

  for (const item of workspaceEntries) {
    const info = pkgSummaries[item.relDir]
    const rawDeps = parsedDeps.get(item.relDir) ?? []
    const depIds = rawDeps.map(depName => nameToId.get(depName) ?? depName)
    modules.push({
      id: item.relDir,
      name: item.relDir,
      kind: item.kind,
      layer: info?.layer ?? (item.kind === 'app' ? 'client' : 'shared'),
      status: 'implemented',
      summary: info?.summary ?? `${item.relDir} 工作区模块`,
      packagePath: `${item.relDir}/package.json`,
      ...(info?.docRoute !== undefined ? { docRoute: info.docRoute } : {}),
      dependencies: depIds,
      ...(item.relDir === 'apps/server' ? { handlerOwners: handlerOwnerCounts.map(x => x.owner) } : {}),
      ...(item.relDir === 'packages/contracts' ? { operationCount: hisOperationCatalog.length } : {}),
    })
    for (const depId of depIds) {
      edges.push({ from: item.relDir, to: depId, label: 'workspace', status: 'implemented' })
    }
  }

  // Data & Simulation boundary nodes
  modules.push(
    {
      id: 'store/operational-sqlite',
      name: 'Operational SQLite',
      kind: 'store',
      layer: 'data',
      status: 'implemented',
      summary: '单写入者业务库：FHIR Resource Store、HIS 领域表、审计与持久 outbox',
      docRoute: '/architecture/storage',
      dependencies: [],
    },
    {
      id: 'store/reference-guideline-sqlite',
      name: 'Reference & Guideline SQLite',
      kind: 'store',
      layer: 'data',
      status: 'implemented',
      summary: '全局只读参考目录库（ICD-10/药品/检验）与临床指南全文检索库',
      docRoute: '/docs/data',
      dependencies: [],
    },
    {
      id: 'docs/ontology/outpatient',
      name: 'docs/ontology/outpatient',
      kind: 'store',
      layer: 'data',
      status: 'implemented',
      summary: 'Ontology Plus 兼容 11 模型现场普通门诊本体 YAML + 独立实现绑定与合同演练样例',
      packagePath: 'docs/ontology/outpatient/manifest.json',
      docRoute: '/ontology/',
      dependencies: [],
    },
    {
      id: 'planned/stateless-mcp',
      name: '2026 Stateless MCP（Planned）',
      kind: 'planned',
      layer: 'planned',
      status: 'planned',
      summary: '路线图规划：基于同一 Operation Catalog 的 3 元工具渐进式无状态远程 MCP 门面',
      docRoute: '/docs/roadmap',
      dependencies: ['packages/contracts', 'apps/server'],
    },
    {
      id: 'planned/hospital-wide-ontology',
      name: '全院业务本体扩展（Planned）',
      kind: 'planned',
      layer: 'planned',
      status: 'planned',
      summary: '路线图规划：将业务本体从普通门诊扩展至住院、手术、DRG 与专病插件包',
      docRoute: '/docs/roadmap',
      dependencies: ['packages/ontology'],
    },
  )

  edges.push(
    { from: 'apps/web', to: 'apps/server', label: 'HTTP / SSE', status: 'implemented' },
    { from: 'apps/cli', to: 'apps/server', label: 'Agent API', status: 'implemented' },
    { from: 'apps/server', to: 'store/operational-sqlite', label: 'SQLite Tx', status: 'implemented' },
    { from: 'apps/server', to: 'store/reference-guideline-sqlite', label: '只读检索', status: 'implemented' },
    { from: 'apps/docs', to: 'docs/ontology/outpatient', label: '静态投影', status: 'implemented' },
    { from: 'planned/stateless-mcp', to: 'packages/contracts', label: '共享 Catalog', status: 'planned' },
    { from: 'planned/hospital-wide-ontology', to: 'packages/ontology', label: '校验/投影', status: 'planned' },
  )

  return { modules, edges, handlerOwnerCounts }
}

export function deriveAgentSurfaceStats(): AgentSurfaceStats {
  let read = 0
  let write = 0
  let highRiskWrite = 0
  let query = 0
  let draft = 0
  let preview = 0
  let command = 0
  const skillCounts = new Map<string, number>()

  for (const op of hisOperationCatalog) {
    if (op.risk === 'read') read += 1
    else if (op.risk === 'write') write += 1
    else highRiskWrite += 1

    if (op.mode === 'query') query += 1
    else if (op.mode === 'draft') draft += 1
    else if (op.mode === 'preview') preview += 1
    else command += 1

    skillCounts.set(op.skill, (skillCounts.get(op.skill) ?? 0) + 1)
  }

  return {
    totalOperations: hisOperationCatalog.length,
    byRisk: { read, write, highRiskWrite },
    byMode: { query, draft, preview, command },
    skills: [...skillCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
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

function generateInteractiveShellPages(): void {
  const templates: Record<(typeof INTERACTIVE_PORTAL_PAGES)[number]['template'], string> = {
    landing: `---
pageType: custom
title: ClinMesh — 交互式系统蓝图与医疗业务本体门户
---

import portalMeta from '../data/portal-meta.json'
import { LandingPage } from '../../src/components/landing-page.tsx'

<LandingPage meta={portalMeta.buildMeta} metrics={portalMeta.metrics} />
`,
    'docs-index': `---
title: 文档指南总览
---

import portalMeta from '../../data/portal-meta.json'
import { SourceLink } from '../../../src/components/source-link.tsx'

# 文档指南总览

ClinMesh 采用 **Single Source, Multiple Views** 原则：仓库内每条产品、业务、架构与数据事实只保留唯一权威 owner，本门户由白名单确定性投影生成。

## 推荐阅读顺序

1. **[产品定位与架构概览](./overview)** — 一次读懂 ClinMesh 是什么、当前实现边界与核心原则。
2. **[医疗业务域与本体入口](./business)** — 了解医院业务全景、三上下文词汇表与门诊纵向切片。
3. **[领域词表上下文地图](./glossary-map)** — 区分「医院业务」「仿真评测」「系统与智能体协作」三层领域语言。
4. **[数据来源、素材与隐私边界](./data)** — 合成数据铁律、参考库与公开去标识影像/病理素材窄例外。
5. **[部署与运行指南](./deployment)** 与 **[PCI 黄金病例演示](./pci-demo)** — 从零启动并体验完整跨岗位流程。
6. **[演进路线图（Planned）](./roadmap)** — 明确与现状隔离的后续阶段规划与 GitHub Issue 链接。

## 门户公开投影来源

<SourceLink label="查看公开白名单 apps/docs/public-manifest.ts" meta={portalMeta.buildMeta} path="apps/docs/public-manifest.ts" />
`,
    'workflows-outpatient': `---
title: 现场普通门诊工作流
---

import portalMeta from '../../data/portal-meta.json'
import outpatientOntology from '../../data/outpatient-ontology.json'
import { WorkflowViewer } from '../../../src/components/workflow-viewer.tsx'

# 现场普通门诊全链路工作流

从「管理员准备合成病例」到「现场挂号 → 分诊 → 接诊问诊 → 12 字段病历签署 → 主诊断确认 → 医技/处方 → 七项完诊门禁 → 收费与发药收敛」的跨岗位交互式演练。

<WorkflowViewer meta={portalMeta.buildMeta} projection={outpatientOntology} />
`,
    'ontology-objects': `---
title: 业务对象浏览器（ObjectExplorer）
---

import portalMeta from '../../data/portal-meta.json'
import outpatientOntology from '../../data/outpatient-ontology.json'
import { ObjectExplorer } from '../../../src/components/object-explorer.tsx'

# 业务对象浏览器（ObjectExplorer）

以 **Business Object（M1）** 为中心，把属性、跨对象关联、生命周期、真实 Operation Catalog 业务动作、业务规则（M3）、业务事件（ME）、业务联动（M4 Automation）、岗位与授权（M5）、工作台界面（MU）与源码绑定汇聚在统一视图中。

<ObjectExplorer meta={portalMeta.buildMeta} projection={outpatientOntology} />
`,
    'ontology-actions': `---
title: 业务动作演练场（ActionPlayground）
---

import portalMeta from '../../data/portal-meta.json'
import outpatientOntology from '../../data/outpatient-ontology.json'
import { ActionPlayground } from '../../../src/components/action-playground.tsx'

# 业务动作演练场（ActionPlayground）

所有演练样例均经过真实的 \`@clinmesh/contracts\` Operation Catalog Zod Schema 与合同回归测试校验，覆盖成功执行、门禁阻断、权限拒绝、并发冲突与未知结果回执恢复。

<ActionPlayground meta={portalMeta.buildMeta} projection={outpatientOntology} />
`,
    'ontology-models': `---
title: 11 模型全景与映射索引
---

import portalMeta from '../../data/portal-meta.json'
import outpatientOntology from '../../data/outpatient-ontology.json'
import { OntologyModelsExplorer } from '../../../src/components/ontology-models-explorer.tsx'

# 11 模型全景与映射索引

ClinMesh 业务本体与 \`ontology-plus\` 的 11 模型 YAML 格式保持 100% 往返兼容，同时在展示层遵循 ClinMesh 领域母语（\`M4 -> 业务联动 Automation\`，\`M5 -> 岗位与授权 Practitioner Role & Authorization Policy\`），并通过独立 \`bindings.yaml\` 解耦实现路径。

<OntologyModelsExplorer meta={portalMeta.buildMeta} projection={outpatientOntology} />
`,
    'architecture-explorer': `---
title: 交互式架构探索器
---

import portalMeta from '../../data/portal-meta.json'
import architectureData from '../../data/architecture.json'
import { ArchitectureExplorer } from '../../../src/components/architecture-explorer.tsx'

# 交互式系统架构探索器

本视图的模块节点、包依赖边与后端 Handler 归属统计均由仓库真实 \`package.json\` 与 \`his-operations.ts\` 在构建期确定性派生，并与路线图规划项严格分离。

<ArchitectureExplorer meta={portalMeta.buildMeta} projection={architectureData} />
`,
    'ui-preview': `---
title: 真实 UI 组件画廊
---

import portalMeta from '../../data/portal-meta.json'
import { ComponentPreviewGallery } from '../../../src/components/component-preview.tsx'

# 真实 UI 组件画廊（ComponentPreview）

以下组件直接从工作区 \`@clinmesh/ui\` 与 \`@clinmesh/web\` 源码导入运行，与生产工作台共用同一实现，支持亮暗主题切换、临床门禁状态演练与无网络交互验证。

<ComponentPreviewGallery meta={portalMeta.buildMeta} />
`,
    'agent-overview': `---
title: Agent 操作面与安全边界
---

import portalMeta from '../../data/portal-meta.json'
import agentStats from '../../data/agent-surface.json'
import { AgentSurfaceOverview } from '../../../src/components/agent-surface-overview.tsx'

# Agent 操作面与安全边界

ClinMesh 为院内交互式 \`Clinician Assistant\` 与受限任务 Agent（\`clinmesh\` CLI）提供统一业务内核与唯一 \`Clinical Risk Tier\`，严禁绕过受控 Command 与人工确认红线。

<AgentSurfaceOverview meta={portalMeta.buildMeta} stats={agentStats} />
`,
  }

  for (const page of INTERACTIVE_PORTAL_PAGES) {
    const content = templates[page.template]
    writeUtf8Lf(resolve(generatedDocsRoot, page.route), content)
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

  // 3. Derive architecture & agent surface stats deterministically
  const architectureProjection = deriveArchitectureProjection(rootDir)
  const agentSurfaceStats = deriveAgentSurfaceStats()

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
  writeUtf8Lf(resolve(generatedDataRoot, 'architecture.json'), JSON.stringify(architectureProjection))
  writeUtf8Lf(resolve(generatedDataRoot, 'agent-surface.json'), JSON.stringify(agentSurfaceStats))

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
    const frontmatter = `---\ntitle: ${JSON.stringify(page.title)}\n---\n\n`
    const provenanceFooter = `\n\n---\n\n> **权威来源**：[${page.source}](${sourceCommitUrl}) · 状态：${statusBadge} · 锁定提交 \`${repositoryRef.slice(0, 12)}\`\n`
    writeUtf8Lf(resolve(generatedDocsRoot, page.route), `${frontmatter}${safeMdxBody}${provenanceFooter}`)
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
