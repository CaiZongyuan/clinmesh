import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { basename, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { fhirCapabilityRegistry } from '@clinmesh/contracts/fhir'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'

export type ArchitectureLayerId = 'L1' | 'L2' | 'L3' | 'L4' | 'L5'

export interface ArchitectureLayerDef {
  readonly id: ArchitectureLayerId
  readonly title: string
  readonly subtitle: string
}

export interface ArchitectureSubdirStat {
  readonly path: string
  readonly sourceFiles: number
  readonly testFiles: number
  readonly totalLines: number
}

export interface ArchitectureModuleNode {
  readonly id: string
  readonly name: string
  readonly kind: 'app' | 'package' | 'store' | 'external' | 'planned'
  readonly layer: 'client' | 'server' | 'shared' | 'data' | 'planned'
  readonly layerId: ArchitectureLayerId
  readonly status: 'implemented' | 'planned'
  readonly summary: string
  readonly packagePath?: string
  readonly docRoute?: string
  readonly dependencies: readonly string[]
  readonly handlerOwners?: readonly string[]
  readonly operationCount?: number
  readonly sourceFiles: number
  readonly testFiles: number
  readonly totalLines: number
  readonly exportCount: number
  readonly subdirs: readonly ArchitectureSubdirStat[]
}

export interface ArchitectureEdge {
  readonly from: string
  readonly to: string
  readonly label: string
  readonly kind: 'workspace' | 'workspace-dev' | 'runtime' | 'planned'
  readonly status: 'implemented' | 'planned'
}

export interface ArchitectureBoundaryRule {
  readonly id: string
  readonly title: string
  readonly shortRule: string
  readonly ruleSource: string
  readonly scopeLabel: string
  readonly description: string
  readonly governedModules: readonly string[]
  readonly scannedFiles: number
  readonly violations: readonly string[]
  readonly passed: boolean
  readonly sourcePaths: readonly string[]
}

export interface ArchitectureLayeredStats {
  readonly workspaceCount: number
  readonly totalSourceFiles: number
  readonly totalTestFiles: number
  readonly totalLines: number
  readonly operationCount: number
  readonly fhirVersion: string
  readonly fhirResourceCount: number
  readonly migrationCount: number
  readonly cliSkillCount: number
}

export interface ArchitectureLayeredProjection {
  readonly stats: ArchitectureLayeredStats
  readonly layers: readonly ArchitectureLayerDef[]
  readonly modules: readonly ArchitectureModuleNode[]
  readonly edges: readonly ArchitectureEdge[]
  readonly handlerOwnerCounts: readonly { readonly owner: string; readonly count: number }[]
  readonly boundaryRules: readonly ArchitectureBoundaryRule[]
}

const ARCHITECTURE_LAYERS: readonly ArchitectureLayerDef[] = [
  { id: 'L1', title: '接入与展示层', subtitle: 'Web 工作台 · CLI · 文档门户' },
  { id: 'L2', title: '协议与操作面', subtitle: 'HTTP · FHIR R5 · SSE/WS · Grant' },
  { id: 'L3', title: '共享核心与契约', subtitle: '单向 DAG 共享包（packages/*）' },
  { id: 'L4', title: '运行时与 Command 边界', subtitle: 'Hono 单进程应用服务与事务内核' },
  { id: 'L5', title: '持久化与仿真基础设施', subtitle: '单写者 SQLite · 只读目录 · 本体真源' },
]

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', '.turbo', '.generated', '.cache', 'prototypes'])
const EMPTY_STATS = { sourceFiles: 0, testFiles: 0, totalLines: 0, exportCount: 0, subdirs: [] as const }
const PLATFORM_IMPORT_RE =
  /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)['"](?:@hono\/[^'"]+|hono(?:\/[^'"]+)?|react(?:-dom|-native)?(?:\/[^'"]+)?|@libsql\/client|better-sqlite3|bun:sqlite|drizzle-orm\/(?:better-sqlite3|bun-sqlite|libsql|sqlite-core)|node:sqlite|sqlite3?|node:process|process)['"]/
const ENV_ACCESS_RE = /\b(?:(?:Bun|Deno|process)\.env|import\.meta\.env)\b/
const BARE_NODE_BUILTINS = [
  ...new Set(
    builtinModules
      .map(name => name.replace(/^node:/, ''))
      .filter(name => name.length > 0 && !name.startsWith('_'))
      .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  ),
]
const NODE_BUILTIN_IMPORT_RE = new RegExp(
  `(?:\\bfrom\\s+|\\bimport\\s*(?:\\(\\s*)?)['"](?:node:[^'"]+|(?:${BARE_NODE_BUILTINS.join('|')}))['"]`,
)
const PLATFORM_OR_ENV_RE = new RegExp(`(?:${PLATFORM_IMPORT_RE.source}|${ENV_ACCESS_RE.source})`)
const CORE_NODE_BUILTIN_EXEMPTIONS = new Set(['packages/ontology/src/node.ts'])
const DOM_GLOBAL_IDENTIFIERS = new Set(['window', 'document', 'localStorage'])

function hasForbiddenDomOrEnvReference(text: string): boolean {
  // 仅当源码含候选标识符时才分词，注释、字符串与成员访问仍交给下方扫描器判定。
  if (!text.includes('process') && ![...DOM_GLOBAL_IDENTIFIERS].some(name => text.includes(name))) return false
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.JSX, text)
  const tokens: Array<{ kind: ts.SyntaxKind; text: string }> = []
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    tokens.push({ kind, text: kind === ts.SyntaxKind.Identifier ? scanner.getTokenText() : '' })
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.kind !== ts.SyntaxKind.Identifier) continue
    const prev = i > 0 ? tokens[i - 1] : undefined
    const prevPrev = i > 1 ? tokens[i - 2] : undefined
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined
    const nextNext = i + 2 < tokens.length ? tokens[i + 2] : undefined
    const isMemberAccess = prev?.kind === ts.SyntaxKind.DotToken || prev?.kind === ts.SyntaxKind.QuestionDotToken
    const isGlobalThisQualified = isMemberAccess && prevPrev?.kind === ts.SyntaxKind.Identifier && prevPrev.text === 'globalThis'
    if (DOM_GLOBAL_IDENTIFIERS.has(token.text) && (!isMemberAccess || isGlobalThisQualified)) {
      if (
        next?.kind === ts.SyntaxKind.DotToken
        || next?.kind === ts.SyntaxKind.QuestionDotToken
        || next?.kind === ts.SyntaxKind.OpenBracketToken
        || next?.kind === ts.SyntaxKind.OpenParenToken
      ) {
        return true
      }
    }
    if (
      token.text === 'process'
      && (!isMemberAccess || isGlobalThisQualified)
      && (next?.kind === ts.SyntaxKind.DotToken || next?.kind === ts.SyntaxKind.QuestionDotToken)
      && nextNext?.kind === ts.SyntaxKind.Identifier
      && nextNext.text === 'env'
    ) {
      return true
    }
  }
  return false
}

const toPosix = (p: string): string => p.split(sep).join('/')
const isCodeFile = (name: string): boolean => /\.(ts|tsx|mts|css|sql)$/.test(name) && !name.endsWith('.d.ts')
const isTestFile = (rel: string): boolean => /\.(test|spec)\.(ts|tsx|mts|js|mjs)$/.test(rel) || rel.includes('/tests/')
const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const sortStr = (list: readonly string[]): string[] => [...list].sort(compareCodePoints)

function readWorkspacePackage(pkgDir: string) {
  const raw = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8')) as {
    name?: string; exports?: Record<string, unknown>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>
  }
  const ws = (deps?: Record<string, string>) =>
    sortStr(Object.entries(deps ?? {}).filter(([, v]) => v.startsWith('workspace:')).map(([k]) => k))
  return { name: raw.name ?? basename(pkgDir), prodDeps: ws(raw.dependencies), devDeps: ws(raw.devDependencies), exportCount: Object.keys(raw.exports ?? {}).length }
}

function scanModuleSources(rootDir: string, modId: string) {
  const roots = modId === 'apps/docs'
    ? [resolve(rootDir, 'apps/docs/src'), resolve(rootDir, 'apps/docs/scripts')]
    : [resolve(rootDir, modId, 'src'), resolve(rootDir, modId, 'tests'), ...(modId === 'apps/server' ? [resolve(rootDir, 'apps/server/drizzle')] : [])]
  const buckets = new Map<string, { sourceFiles: number; testFiles: number; totalLines: number }>()
  let sourceFiles = 0
  let testFiles = 0
  let totalLines = 0

  const visit = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodePoints(a.name, b.name))) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { visit(full); continue }
      if (!entry.isFile() || !isCodeFile(entry.name)) continue
      const rel = toPosix(relative(rootDir, full))
      const parts = rel.slice(`${modId}/`.length).split('/')
      const bucketPath = parts[0] === 'src'
        ? (modId === 'apps/web' && parts[1] === 'features' && parts.length >= 4
            ? `${modId}/src/features/${parts[2]}`
            : parts.length >= 3 ? `${modId}/src/${parts[1]}` : `${modId}/src`)
        : `${modId}/${parts[0] ?? ''}`
      const bucket = buckets.get(bucketPath) ?? { sourceFiles: 0, testFiles: 0, totalLines: 0 }
      if (isTestFile(rel)) {
        testFiles += 1
        bucket.testFiles += 1
      } else {
        const text = readFileSync(full, 'utf8')
        const lines = text.length === 0 ? 0 : text.split(/\r?\n/).length
        sourceFiles += 1
        totalLines += lines
        bucket.sourceFiles += 1
        bucket.totalLines += lines
      }
      buckets.set(bucketPath, bucket)
    }
  }
  for (const dir of roots) visit(dir)

  const subdirs: ArchitectureSubdirStat[] = [...buckets.entries()]
    .sort((a, b) => compareCodePoints(a[0], b[0]))
    .map(([path, stat]) => ({ path, ...stat }))
  return { sourceFiles, testFiles, totalLines, subdirs }
}

function computeBoundaryRules(
  rootDir: string,
  workspaceIds: readonly string[],
  wsDeps: ReadonlyMap<string, readonly string[]>,
): ArchitectureBoundaryRule[] {
  const defaultSource = 'packages/AGENTS.md + verify-package-boundaries.ts'
  const defaultPaths = ['packages/AGENTS.md', 'scripts/verify/verify-package-boundaries.ts']
  const isCoreNodeBuiltinExempt = (rel: string): boolean =>
    CORE_NODE_BUILTIN_EXEMPTIONS.has(rel) || isTestFile(rel)

  const scanScope = (spec: {
    id: string; title: string; shortRule: string; scopeLabel: string; description: string
    governedModules: readonly string[]; forbidden: RegExp; checkDomAndEnv?: boolean; glob?: string; ruleSource?: string
    sourcePaths?: readonly string[]; pkgDep?: { pkgId: string; allowed: readonly string[] }
    extraChecks?: readonly { readonly glob: string; readonly forbidden: RegExp; readonly exclude?: (rel: string) => boolean }[]
  }): ArchitectureBoundaryRule => {
    const matched = sortStr(
      globSync(spec.glob ?? spec.scopeLabel, { cwd: rootDir }).map(toPosix).filter(p => !p.includes('/node_modules/') && !p.includes('/dist/')),
    )
    const violationSet = new Set(
      matched.filter(rel => {
        const text = readFileSync(resolve(rootDir, rel), 'utf8')
        return spec.forbidden.test(text) || (spec.checkDomAndEnv === true && hasForbiddenDomOrEnvReference(text))
      }),
    )
    for (const extra of spec.extraChecks ?? []) {
      const extraMatched = sortStr(
        globSync(extra.glob, { cwd: rootDir })
          .map(toPosix)
          .filter(p => !p.includes('/node_modules/') && !p.includes('/dist/') && !(extra.exclude?.(p) ?? false)),
      )
      for (const rel of extraMatched) {
        if (extra.forbidden.test(readFileSync(resolve(rootDir, rel), 'utf8'))) {
          violationSet.add(rel)
        }
      }
    }
    if (spec.pkgDep !== undefined) {
      const allowed = new Set(spec.pkgDep.allowed)
      for (const dep of wsDeps.get(spec.pkgDep.pkgId) ?? []) {
        if (!allowed.has(dep)) violationSet.add(`package.json disallowed workspace dep: ${dep}`)
      }
    }
    const sorted = sortStr([...violationSet])
    return {
      id: spec.id,
      title: spec.title,
      shortRule: spec.shortRule,
      ruleSource: spec.ruleSource ?? defaultSource,
      scopeLabel: spec.scopeLabel,
      description: spec.description,
      governedModules: spec.governedModules,
      scannedFiles: matched.length,
      violations: sorted,
      passed: sorted.length === 0,
      sourcePaths: spec.sourcePaths ?? defaultPaths,
    }
  }

  const visited = new Set<string>()
  const stack = new Set<string>()
  const cycles: string[] = []
  const dfs = (node: string, path: string[]): void => {
    visited.add(node)
    stack.add(node)
    for (const dep of wsDeps.get(node) ?? []) {
      if (stack.has(dep)) cycles.push([...path, dep].join(' -> '))
      else if (!visited.has(dep)) dfs(dep, [...path, dep])
    }
    stack.delete(node)
  }
  for (const id of workspaceIds) if (!visited.has(id)) dfs(id, [id])
  const sortedCycles = sortStr(cycles)

  return [
    scanScope({
      id: 'rule-contracts-pure', title: 'contracts 零平台与零上游包依赖',
      shortRule: 'contracts → ∅（无 React / DOM / env / 上游包）', scopeLabel: 'packages/contracts/**/*.{ts,tsx}',
      forbidden: /from\s+['"](?:react|react-dom|react-native|electron)/,
      checkDomAndEnv: true,
      pkgDep: { pkgId: 'packages/contracts', allowed: [] }, governedModules: ['packages/contracts'],
      description: '跨 wire/runtime 的 Zod schema 与 Operation Catalog 是全仓最底层稳定内核，禁止依赖任何工作区包、React 或平台全局对象。',
    }),
    scanScope({
      id: 'rule-core-direction', title: 'core 仅单向依赖 contracts',
      shortRule: 'core → contracts（禁止 DOM / localStorage / env）', scopeLabel: 'packages/core/**/*.{ts,tsx}',
      forbidden: /from\s+['"](?:react-dom|react-native|electron)/,
      checkDomAndEnv: true,
      pkgDep: { pkgId: 'packages/core', allowed: ['packages/contracts'] }, governedModules: ['packages/core', 'packages/contracts'],
      description: '无平台领域纯函数只允许依赖 contracts 与无平台工具库，保障临床评分、质控与药事规则前后端同构执行。',
    }),
    scanScope({
      id: 'rule-ontology-direction', title: 'ontology 自包含且仅依赖 contracts',
      shortRule: 'ontology → contracts（核心 src 零 React / Hono / SQLite / node:*）', scopeLabel: 'packages/ontology/**/*.{ts,tsx}',
      forbidden: PLATFORM_OR_ENV_RE,
      extraChecks: [{
        glob: 'packages/ontology/src/**/*.{ts,tsx}',
        forbidden: NODE_BUILTIN_IMPORT_RE,
        exclude: isCoreNodeBuiltinExempt,
      }],
      pkgDep: { pkgId: 'packages/ontology', allowed: ['packages/contracts'] },
      governedModules: ['packages/ontology', 'packages/contracts'],
      description: '11 模型业务本体解析器与双层校验器独立于服务端数据库、前端框架与 Node 内置模块（仅显式 @clinmesh/ontology/node 子路径承担文件 I/O），支持 CI 离线门禁与文档门户静态投影。',
    }),
    scanScope({
      id: 'rule-ui-isolated', title: 'ui 原语层零医院业务依赖',
      shortRule: 'ui ⊥ {core, ontology, contracts, data-foundation, agent-mirage}', scopeLabel: 'packages/ui/**/*.{ts,tsx}',
      forbidden: /from\s+['"]@clinmesh\/(?:core|ontology|contracts|data-foundation|agent-mirage)(?:\/|['"])/,
      pkgDep: { pkgId: 'packages/ui', allowed: [] }, governedModules: ['packages/ui'],
      description: '基于 @ui-sdk/react 与 Tailwind 4 的临床 UI 原语与外观主题引擎保持独立，不得导入业务包或耦合医院实体。',
    }),
    scanScope({
      id: 'rule-runtime-isolation', title: '共享包与领域层零框架/驱动泄漏',
      shortRule: 'domain / shared ⊥ {Hono, React, SQLite, env, core node:*}', ruleSource: 'scripts/verify/verify-package-boundaries.ts',
      scopeLabel: '{server/modules/*/domain, contracts, core, ontology}',
      glob: '{apps/server/src/modules/*/domain,packages/contracts,packages/core,packages/ontology}/**/*.{ts,tsx}',
      forbidden: PLATFORM_OR_ENV_RE,
      extraChecks: [{
        glob: '{apps/server/src/domain,packages/contracts/src,packages/core/src,packages/ontology/src}/**/*.{ts,tsx}',
        forbidden: NODE_BUILTIN_IMPORT_RE,
        exclude: isCoreNodeBuiltinExempt,
      }],
      governedModules: ['packages/contracts', 'packages/core', 'packages/ontology', 'apps/server'],
      sourcePaths: ['scripts/verify/verify-package-boundaries.ts', 'docs/architecture/system.md'],
      description: '禁止 Hono、React、SQLite 驱动与 process.env 渗入共享包或服务端各模块纯领域代码，并禁止无平台核心 src/** 直接导入 node:*（测试与 packages/ontology/src/node.ts 显式豁免），确保运行时适配器边界清晰。',
    }),
    {
      id: 'rule-workspace-dag', title: 'Monorepo 工作区严格有向无环（DAG）',
      shortRule: `${workspaceIds.length} 个应用/包工作区依赖 0 环路`, ruleSource: 'pnpm-workspace + packages/AGENTS.md',
      scopeLabel: 'apps/*/package.json & packages/*/package.json',
      description: '全部工作区包依赖（含 devDependencies）构成严格有向无环图，不存在循环引用或反向层级耦合。',
      governedModules: [...workspaceIds], scannedFiles: workspaceIds.length,
      violations: sortedCycles, passed: sortedCycles.length === 0,
      sourcePaths: ['packages/AGENTS.md', 'docs/architecture/frontend-architecture.md'],
    },
  ]
}

export function extractArchitectureProjection(rootDir: string): ArchitectureLayeredProjection {
  const serverModulesDir = resolve(rootDir, 'apps/server/src/modules')
  const serverModuleCount = existsSync(serverModulesDir)
    ? readdirSync(serverModulesDir, { withFileTypes: true }).filter(
        entry => entry.isDirectory() && existsSync(resolve(serverModulesDir, entry.name, 'module.ts')),
      ).length
    : 17
  const pkgMeta: Record<string, { layer: ArchitectureModuleNode['layer']; layerId: ArchitectureLayerId; summary: string; docRoute: string }> = {
    'apps/web': { layer: 'client', layerId: 'L1', summary: '独立 HIS Web 工作台（React 19 + Tailwind 4 + @ui-sdk/react）：共享 shell + 11 个按域对齐的 features/* + 内置 pi-durable 临床助手、语音与模块/数据包设置', docRoute: '/architecture/frontend-architecture' },
    'apps/cli': { layer: 'client', layerId: 'L1', summary: '面向任务 Agent 与运维的 schema 驱动 CLI（含 HIS/FHIR 与 data 资产/Pack/远端分发命令），基于单岗位短期 Capability Grant 执行受控操作', docRoute: '/agent/capabilities' },
    'apps/docs': { layer: 'client', layerId: 'L1', summary: 'Rspress 静态交互式文档门户，从权威文档、本体与真实组件确定性投影构建', docRoute: '/architecture/decisions/interactive-docs-ontology-portal' },
    'apps/server': { layer: 'server', layerId: 'L4', summary: `Hono 单进程模块化单体服务端：薄 kernel（CommandExecutor/UnitOfWork/ModuleHost/EventBus）+ L1–L4 共 ${serverModuleCount} 个规范与可选模块 + 100% SQLite 表所有权门禁`, docRoute: '/architecture/system' },
    'packages/contracts': { layer: 'shared', layerId: 'L3', summary: `权威 Zod Schema、${hisOperationCatalog.length} 项 HIS Operation Catalog、数据治理契约、FHIR/业务 DTO 与共享风险分级定义`, docRoute: '/architecture/fhir-and-commands' },
    'packages/core': { layer: 'shared', layerId: 'L3', summary: '无平台领域纯函数（临床评分、专病组套预筛、用药安全、DRG/医保纯规则与文书差异计算）', docRoute: '/architecture/clinical-decision-support' },
    'packages/ui': { layer: 'shared', layerId: 'L3', summary: '基于 @ui-sdk/react 与 Tailwind 4 语义 Token 的高密度临床 UI 原语与外观主题引擎', docRoute: '/ui/design' },
    'packages/ontology': { layer: 'shared', layerId: 'L3', summary: '兼容 Ontology Plus 11 模型 YAML 的自包含解析、双层校验与业务对象中心投影包', docRoute: '/ontology/' },
    'packages/data-foundation': { layer: 'shared', layerId: 'L3', summary: '独立数据治理底座：clinmesh.asset.v1/contract.v1/pack.v1 Schema 与 Frictionless/ODCS 导出、Data Catalog SQLite、SQL on FHIR v2、可选 DuckLake 湖仓、Local/S3 Blob Store 与 HF/S3 离仓分发', docRoute: '/docs/data' },
    'packages/agent-mirage': { layer: 'shared', layerId: 'L3', summary: '可选 Mirage 只读 VFS 探索（6 个挂载点 + SessionProfile 硬隐藏 Case Truth）与虚拟 clinmesh CLI（写入严格经 OperationClient 路由回 CommandExecutor）', docRoute: '/agent/integration' },
  }

  const ownerCounts = new Map<string, number>()
  for (const op of hisOperationCatalog) ownerCounts.set(op.handlerOwner, (ownerCounts.get(op.handlerOwner) ?? 0) + 1)
  const handlerOwnerCounts = [...ownerCounts.entries()]
    .sort((a, b) => b[1] - a[1] || compareCodePoints(a[0], b[0]))
    .map(([owner, count]) => ({ owner, count }))

  const workspaceEntries: { relDir: string; kind: 'app' | 'package' }[] = []
  for (const group of ['apps', 'packages'] as const) {
    const baseDir = resolve(rootDir, group)
    if (!existsSync(baseDir)) continue
    for (const entry of readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => compareCodePoints(a.name, b.name))) {
      if (entry.isDirectory() && existsSync(resolve(baseDir, entry.name, 'package.json'))) {
        workspaceEntries.push({ relDir: `${group}/${entry.name}`, kind: group === 'apps' ? 'app' : 'package' })
      }
    }
  }

  const nameToId = new Map<string, string>()
  const parsedMap = new Map<string, ReturnType<typeof readWorkspacePackage>>()
  for (const item of workspaceEntries) {
    const parsed = readWorkspacePackage(resolve(rootDir, item.relDir))
    nameToId.set(parsed.name, item.relDir)
    parsedMap.set(item.relDir, parsed)
  }

  const modules: ArchitectureModuleNode[] = []
  const edges: ArchitectureEdge[] = []
  const allWsDeps = new Map<string, readonly string[]>()
  let totalSourceFiles = 0
  let totalTestFiles = 0
  let totalLines = 0

  for (const item of workspaceEntries) {
    const meta = pkgMeta[item.relDir]
    const parsed = parsedMap.get(item.relDir)!
    const prodIds = sortStr(parsed.prodDeps.map(d => nameToId.get(d) ?? d))
    const devIds = sortStr(parsed.devDeps.map(d => nameToId.get(d) ?? d))
    const combined = sortStr([...new Set([...prodIds, ...devIds])])
    allWsDeps.set(item.relDir, combined)

    const scanned = scanModuleSources(rootDir, item.relDir)
    totalSourceFiles += scanned.sourceFiles
    totalTestFiles += scanned.testFiles
    totalLines += scanned.totalLines

    modules.push({
      id: item.relDir,
      name: item.relDir,
      kind: item.kind,
      layer: meta?.layer ?? (item.kind === 'app' ? 'client' : 'shared'),
      layerId: meta?.layerId ?? (item.kind === 'app' ? 'L1' : 'L3'),
      status: 'implemented',
      summary: meta?.summary ?? `${item.relDir} 工作区模块`,
      packagePath: `${item.relDir}/package.json`,
      ...(meta?.docRoute !== undefined ? { docRoute: meta.docRoute } : {}),
      dependencies: combined,
      ...(item.relDir === 'apps/server' ? { handlerOwners: handlerOwnerCounts.map(x => x.owner) } : {}),
      ...(item.relDir === 'packages/contracts' ? { operationCount: hisOperationCatalog.length } : {}),
      exportCount: parsed.exportCount,
      ...scanned,
    })

    for (const dep of prodIds) edges.push({ from: item.relDir, to: dep, label: 'workspace', kind: 'workspace', status: 'implemented' })
    for (const dep of devIds) edges.push({ from: item.relDir, to: dep, label: 'devWorkspace (静态托管)', kind: 'workspace-dev', status: 'implemented' })
  }

  modules.push(
    { id: 'store/operational-sqlite', name: 'Operational SQLite', kind: 'store', layer: 'data', layerId: 'L5', status: 'implemented', summary: '单写入者业务库：FHIR Resource Store、100% 单主归属 HIS 领域表、审计、pi-durable 会话与持久 outbox', docRoute: '/architecture/storage', dependencies: [], ...EMPTY_STATS },
    { id: 'store/data-catalog-sqlite', name: 'Data Catalog SQLite', kind: 'store', layer: 'data', layerId: 'L5', status: 'implemented', summary: '统一数据目录库：登记 Asset Manifest、Data Contract、质量校验、上下游血缘与 Epoch 医院配置包冻结绑定', docRoute: '/docs/data', dependencies: [], ...EMPTY_STATS },
    { id: 'store/lakehouse-blob', name: 'Clinical Lakehouse (DuckDB/Parquet) & Blob Store', kind: 'store', layer: 'data', layerId: 'L5', status: 'implemented', summary: '按需懒加载 DuckLake Parquet 分析湖仓（SQL on FHIR v2 视图）与 Local/S3(R2) BlobStorePort（承载 Bronze 载荷与 clinmesh.pack.v1）', docRoute: '/docs/data', dependencies: [], ...EMPTY_STATS },
    { id: 'store/reference-guideline-sqlite', name: 'Reference & Guideline SQLite', kind: 'store', layer: 'data', layerId: 'L5', status: 'implemented', summary: '全局只读参考目录库（ICD-10/药品/检验）与临床指南全文检索库', docRoute: '/docs/data', dependencies: [], ...EMPTY_STATS },
    { id: 'docs/ontology/outpatient', name: 'docs/ontology/outpatient', kind: 'store', layer: 'data', layerId: 'L5', status: 'implemented', summary: 'Ontology Plus 兼容 11 模型现场普通门诊本体 YAML + 独立实现绑定与合同演练样例', packagePath: 'docs/ontology/outpatient/manifest.json', docRoute: '/ontology/', dependencies: [], ...EMPTY_STATS },
    { id: 'planned/stateless-mcp', name: '2026 Stateless MCP（Planned）', kind: 'planned', layer: 'planned', layerId: 'L2', status: 'planned', summary: '路线图规划：基于同一 Operation Catalog 的 3 元工具渐进式无状态远程 MCP 门面', docRoute: '/docs/roadmap', dependencies: ['apps/server', 'packages/contracts'], ...EMPTY_STATS },
    { id: 'planned/hospital-wide-ontology', name: '全院业务本体扩展（Planned）', kind: 'planned', layer: 'planned', layerId: 'L3', status: 'planned', summary: '路线图规划：将业务本体从普通门诊扩展至住院、手术、DRG 与专病插件包', docRoute: '/docs/roadmap', dependencies: ['packages/ontology'], ...EMPTY_STATS },
  )

  edges.push(
    { from: 'apps/web', to: 'apps/server', label: 'HTTP / SSE', kind: 'runtime', status: 'implemented' },
    { from: 'apps/cli', to: 'apps/server', label: 'Agent API', kind: 'runtime', status: 'implemented' },
    { from: 'apps/server', to: 'store/operational-sqlite', label: 'SQLite Tx', kind: 'runtime', status: 'implemented' },
    { from: 'apps/server', to: 'store/data-catalog-sqlite', label: '资产目录与血缘', kind: 'runtime', status: 'implemented' },
    { from: 'apps/server', to: 'store/lakehouse-blob', label: '可选湖仓 / Blob', kind: 'runtime', status: 'implemented' },
    { from: 'apps/server', to: 'store/reference-guideline-sqlite', label: '只读检索', kind: 'runtime', status: 'implemented' },
    { from: 'apps/docs', to: 'docs/ontology/outpatient', label: '静态投影', kind: 'runtime', status: 'implemented' },
    { from: 'planned/stateless-mcp', to: 'packages/contracts', label: '共享 Catalog', kind: 'planned', status: 'planned' },
    { from: 'planned/hospital-wide-ontology', to: 'packages/ontology', label: '校验/投影', kind: 'planned', status: 'planned' },
  )

  const drizzleDir = resolve(rootDir, 'apps/server/drizzle')
  const cliSkillsDir = resolve(rootDir, 'apps/cli/skills')
  const workspaceIds = workspaceEntries.map(item => item.relDir)

  return {
    stats: {
      workspaceCount: workspaceIds.length,
      totalSourceFiles,
      totalTestFiles,
      totalLines,
      operationCount: hisOperationCatalog.length,
      fhirVersion: fhirCapabilityRegistry.fhirVersion,
      fhirResourceCount: fhirCapabilityRegistry.resources.length,
      migrationCount: existsSync(drizzleDir) ? readdirSync(drizzleDir).filter(f => f.endsWith('.sql')).length : 0,
      cliSkillCount: existsSync(cliSkillsDir) ? readdirSync(cliSkillsDir, { withFileTypes: true }).filter(e => e.isDirectory()).length : 0,
    },
    layers: ARCHITECTURE_LAYERS,
    modules,
    edges,
    handlerOwnerCounts,
    boundaryRules: computeBoundaryRules(rootDir, workspaceIds, allWsDeps),
  }
}
