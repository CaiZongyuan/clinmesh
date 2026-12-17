import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export interface ChangedFile {
  status: string
  path: string
}

export interface CiPlan {
  mode: 'full' | 'docs' | 'tests' | 'frontend' | 'backend-packages'
  tests: string[]
  packages?: string[]
  docs: boolean
  docsPortal: boolean
  reason: string
}

/** 与 `.github/workflows/docs.yml` `on.pull_request.paths` 保持单一口径（由 `scripts/ci/ci.spec.ts` 严格校验一致）。 */
export const DOCS_PORTAL_TRIGGER_PATHS = [
  'README.md',
  'AGENTS.md',
  'GLOSSARY-MAP.md',
  'docs/**',
  'packages/ontology/**',
  'packages/contracts/src/**',
  'packages/core/src/**',
  'packages/ui/**',
  'apps/docs/**',
  'apps/docs/scripts/**',
  'apps/web/package.json',
  'apps/web/src/features/outpatient/**',
  'apps/web/src/shell/workspace-i18n.ts',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'scripts/verify/verify-docs.ts',
  'scripts/verify/verify-ontology.ts',
  'scripts/verify/verify-agent-note-format.ts',
  'scripts/verify/agent-note-tree.ts',
  'scripts/ci/ci.ts',
  '.github/actions/playwright-cache/**',
  '.github/workflows/docs.yml',
] as const

function globToRegExp(pattern: string): RegExp {
  let source = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern.startsWith('/**/', i)) {
      source += '(?:/|/.+/)'
      i += 3
    } else if (i === 0 && pattern.startsWith('**/', i)) {
      source += '(?:.+/)?'
      i += 2
    } else if (pattern.startsWith('/**', i) && i + 3 === pattern.length) {
      source += '/.+'
      i += 2
    } else if (pattern.startsWith('**', i)) {
      source += '.*'
      i += 1
    } else if (pattern[i] === '*') {
      source += '[^/]*'
    } else if (pattern[i] === '?') {
      source += '[^/]'
    } else {
      source += pattern[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${source}$`)
}

const docsPortalTriggerMatchers = DOCS_PORTAL_TRIGGER_PATHS.map(globToRegExp)

function matchesDocsPortalTriggerPath(path: string): boolean {
  if (!isSafePath(path)) return true
  return docsPortalTriggerMatchers.some(matcher => matcher.test(path))
}

const stages = ['checks', 'boot-matrix', 'unit-server', 'unit', 'browser', 'e2e'] as const
export type CiStage = typeof stages[number]

const testPackages = [
  ['apps/server', '@clinmesh/server', /^(src|tests)\/.*\.(test|spec)\.ts$/],
  ['apps/web', '@clinmesh/web', /^src\/.*\.(test|spec)\.tsx?$/],
  ['apps/cli', '@clinmesh/cli', /^(src|tests)\/.*\.(test|spec)\.ts$/],
  ['apps/docs', '@clinmesh/docs', /^src\/.*\.(test|spec)\.tsx?$/],
  ['packages/contracts', '@clinmesh/contracts', /^(src|tests)\/.*\.(test|spec)\.ts$/],
  ['packages/core', '@clinmesh/core', /^(src|tests)\/.*\.(test|spec)\.ts$/],
  ['packages/data-foundation', '@clinmesh/data-foundation', /^(src|tests)\/.*\.(test|spec)\.ts$/],
  ['packages/agent-mirage', '@clinmesh/agent-mirage', /^(src|tests)\/.*\.(test|spec)\.ts$/],
  ['packages/ontology', '@clinmesh/ontology', /^(src|tests)\/.*\.(test|spec)\.ts$/],
  ['packages/ui', '@clinmesh/ui', /^(src|tests)\/.*\.(test|spec)\.tsx?$/],
] as const

const backendPackageSpecs = [
  {
    directory: 'packages/data-foundation',
    name: '@clinmesh/data-foundation',
    dependents: [],
    e2eTests: ['apps/web/e2e/settings-data-governance.spec.ts'],
  },
  {
    directory: 'packages/agent-mirage',
    name: '@clinmesh/agent-mirage',
    dependents: [],
    e2eTests: [],
  },
] as const

type BackendPackageName = (typeof backendPackageSpecs)[number]['name']
const allowedBackendPackages = new Set<string>(backendPackageSpecs.map(spec => spec.name))

const PLAYWRIGHT_INSTALL_ARGS = ['exec', 'playwright', 'install', '--with-deps', 'chromium'] as const
const PLAYWRIGHT_INSTALL_DEPS_ARGS = ['exec', 'playwright', 'install-deps', 'chromium'] as const

function testOwner(path: string) {
  return testPackages.find(([directory]) => path.startsWith(`${directory}/`))
}

function testStage(path: string): Exclude<CiStage, 'checks' | 'boot-matrix'> | undefined {
  if (!isSafePath(path)) return
  if (/^apps\/web\/src\/.*\.browser\.test\.ts$/.test(path)) return 'browser'
  if (/^apps\/web\/e2e\/[^/]+\.spec\.ts$/.test(path)) return 'e2e'
  if (path.includes('/e2e/') || path.includes('.browser.test.')) return
  const owner = testOwner(path)
  if (owner?.[2].test(path.slice(owner[0].length + 1))) {
    return owner[0] === 'apps/server' ? 'unit-server' : 'unit'
  }
}

function isSafePath(path: string): boolean {
  return /^[\w./-]+$/.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function isDocumentation(path: string): boolean {
  return (path === 'README.md' || path.startsWith('docs/') && path.endsWith('.md'))
    && !path.startsWith('docs/engineering/agents/')
    && !path.startsWith('docs/ontology/')
    && !/(^|\/)(AGENTS|CLAUDE)\.md$/.test(path)
}

function isFrontendSource(path: string): boolean {
  if (!isSafePath(path) || path.endsWith('.d.ts')
    || /(^|[./_-])(test|spec|fixture|fixtures|stub|setup|journey)([./_-]|$)/.test(path)
    || /(^|[./_-])(auth|agent|api|bridge|proof|session|binding|permission|runtime|recovery|receipt|adapter|controller)([./_-]|$)/.test(path)
    || ['apps/web/src/shell/web-app.tsx', 'apps/web/src/shell/inpatient-write-intent.ts'].includes(path)) return false
  return /^apps\/web\/src\/(?:shell|features)\/.*\.(tsx?|css)$/.test(path)
    || /^packages\/ui\/src\/.*\.(tsx?|css)$/.test(path)
}

function backendPackageOwner(path: string) {
  if (!isSafePath(path) || path.endsWith('.d.ts')) return undefined
  return backendPackageSpecs.find(spec =>
    path.startsWith(`${spec.directory}/src/`) && path.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(path),
  )
}

function isPureBackendSource(path: string): boolean {
  return /^(apps\/(server|cli)|packages\/(data-foundation|agent-mirage))\/src\/.*\.ts$/.test(path)
    && !path.endsWith('.d.ts')
}

function backendE2eTests(packages: readonly string[] | undefined): string[] {
  if (!packages?.length) return []
  const selected = new Set<string>()
  for (const spec of backendPackageSpecs) {
    if (packages.includes(spec.name)) {
      for (const e2eTest of spec.e2eTests) selected.add(e2eTest)
    }
  }
  return [...selected]
}

export function createCiPlan(event: string, changes?: ChangedFile[]): CiPlan {
  if (event === 'pull_request' && changes?.length) {
    const docsPortal = changes.some(
      file => !['A', 'M', 'D'].includes(file.status) || matchesDocsPortalTriggerPath(file.path),
    )
    const tests: string[] = []
    const backendPackages = new Set<BackendPackageName>()
    let docs = false
    let frontend = false
    for (const file of changes) {
      const backendOwner = ['A', 'M'].includes(file.status) ? backendPackageOwner(file.path) : undefined
      if (isSafePath(file.path) && ['A', 'M', 'D'].includes(file.status) && isDocumentation(file.path)) docs = true
      else if (testStage(file.path)) {
        if (file.status !== 'M') return { mode: 'full', tests: [], docs: true, docsPortal, reason: '测试入口新增、删除或重命名' }
        tests.push(file.path)
      }
      else if (['A', 'M'].includes(file.status) && isFrontendSource(file.path)) frontend = true
      else if (backendOwner !== undefined) {
        backendPackages.add(backendOwner.name)
        for (const dep of backendOwner.dependents) backendPackages.add(dep)
      }
      else return { mode: 'full', tests: [], docs: true, docsPortal, reason: '包含关键、共享或未知改动' }
    }
    if (frontend && backendPackages.size > 0) {
      return { mode: 'full', tests: [], docs: true, docsPortal, reason: '混合前端与后端包改动' }
    }
    if (frontend) {
      if (tests.some(path => !/^(apps\/web|packages\/ui)\//.test(path))) {
        return { mode: 'full', tests: [], docs: true, docsPortal, reason: '前端与非前端测试的混合改动' }
      }
      return { mode: 'frontend', tests: [], docs: true, docsPortal, reason: '普通前端代码变化，保留全部浏览器合同及 Web E2E' }
    }
    if (backendPackages.size > 0) {
      for (const path of tests) {
        if (path.startsWith('apps/server/')) continue
        const matchingSpec = backendPackageSpecs.find(spec => path.startsWith(`${spec.directory}/`))
        if (matchingSpec === undefined) {
          return { mode: 'full', tests: [], docs: true, docsPortal, reason: '后端包与非相关测试的混合改动' }
        }
        backendPackages.add(matchingSpec.name)
        for (const dep of matchingSpec.dependents) backendPackages.add(dep)
      }
      const packages = backendPackageSpecs
        .map(spec => spec.name)
        .filter(name => backendPackages.has(name))
      return {
        mode: 'backend-packages',
        tests: [],
        packages,
        docs: true,
        docsPortal,
        reason: '纯后端数据或探索包变化，运行全局检查、受影响包、服务端单测及关联 E2E',
      }
    }
    if (tests.length) return { mode: 'tests', tests: [...new Set(tests)], docs, docsPortal, reason: '只有已有独立测试及普通文档变化' }
    return { mode: 'docs', tests: [], docs: true, docsPortal: true, reason: '只有普通说明文档变化' }
  }
  return { mode: 'full', tests: [], docs: true, docsPortal: true, reason: '无法可靠缩小检查范围' }
}

export function requiredStages(plan: CiPlan): CiStage[] {
  if (plan.mode === 'docs') return ['checks', 'boot-matrix']
  if (plan.mode === 'tests') return stages
    .filter(stage => stage === 'checks' || stage === 'boot-matrix' || plan.tests.some(path => testStage(path) === stage))
  if (plan.mode === 'frontend') return ['checks', 'boot-matrix', 'unit', 'browser', 'e2e']
  if (plan.mode === 'backend-packages') {
    return [
      'checks',
      'boot-matrix',
      'unit-server',
      'unit',
      ...(backendE2eTests(plan.packages).length > 0 ? (['e2e'] as const) : []),
    ]
  }
  return [...stages]
}

export function stageShards(plan: CiPlan, stage: CiStage): string[] {
  if (stage === 'unit-server') {
    return plan.mode === 'full' || plan.mode === 'backend-packages'
      ? ['1/4', '2/4', '3/4', '4/4']
      : ['1/1']
  }
  if (stage === 'unit') {
    return plan.mode === 'full' || plan.mode === 'frontend'
      ? ['1/4', '2/4', '3/4', '4/4']
      : ['1/1']
  }
  if (stage === 'browser') {
    return plan.mode === 'full' || plan.mode === 'frontend'
      ? ['1/2', '2/2']
      : ['1/1']
  }
  if (stage === 'e2e') {
    return plan.mode === 'full' || plan.mode === 'frontend'
      ? ['1/13', '2/13', '3/13', '4/13', '5/13', '6/13', '7/13', '8/13', '9/13', '10/13', '11/13', '12/13', '13/13']
      : ['1/1']
  }
  return ['1/1']
}

export function ciCommands(plan: CiPlan, stage: CiStage, shard = '1/1'): string[][] {
  if (!requiredStages(plan).includes(stage)) throw new Error(`不应执行未选中的 ${stage}`)
  if (!stageShards(plan, stage).includes(shard)) throw new Error(`${stage} 不应执行分片 ${shard}`)
  const shardArgs = shard === '1/1' ? [] : [`--shard=${shard}`]
  if (stage === 'checks') {
    if (plan.mode === 'docs') return [['doc-sync']]
    if (plan.mode === 'tests') {
      const packages = [...new Set(plan.tests.map(path => testOwner(path)?.[1]))]
      if (packages.includes(undefined)) throw new Error('测试所属包不明')
      const commands = packages.map(name => ['--filter', name!, 'typecheck'])
      if (plan.tests.some(path => testStage(path) === 'e2e')) commands.push(['exec', 'tsc', '--noEmit', '-p', 'tsconfig.browser.json'])
      commands.push(['exec', 'oxlint', '--deny-warnings', ...plan.tests])
      if (plan.docs) commands.push(['doc-sync'])
      return commands
    }
    const buildCommand = plan.docsPortal
      ? ['build']
      : ['exec', 'turbo', 'run', 'build', '--filter=!@clinmesh/docs', '--filter=!@clinmesh/ontology']
    return [['verify:boundaries'], ['typecheck'], ['lint'], ['lint:ui-consistency'], ['perf:ci'], ['--filter', '@clinmesh/server', 'guidelines:anchors', '--check'],
      ['doc-sync'], buildCommand, ['verify:prod-artifacts']]
  }
  if (stage === 'boot-matrix') {
    return [['test:boot-matrix']]
  }
  if (stage === 'unit-server') {
    if (plan.mode === 'tests') return plan.tests.filter(path => testStage(path) === 'unit-server').map(path => {
      const owner = testOwner(path)
      if (!owner) throw new Error('测试所属包不明')
      return ['--filter', owner[1], 'exec', 'vitest', 'run', path.slice(owner[0].length + 1)]
    })
    return [['exec', 'turbo', 'run', 'test', '--filter=@clinmesh/server', '--', ...shardArgs]]
  }
  if (stage === 'unit') {
    if (plan.mode === 'tests') return plan.tests.filter(path => testStage(path) === 'unit').map(path => {
      const owner = testOwner(path)
      if (!owner) throw new Error('测试所属包不明')
      return ['--filter', owner[1], 'exec', 'vitest', 'run', path.slice(owner[0].length + 1)]
    })
    // Turbo 和 Vitest 分别控制包间与包内并发，避免同机多个 jsdom 任务争用 CPU。
    const turbo = ['exec', 'turbo', 'run', 'test', '--concurrency=1']
    const workers = '--maxWorkers=1'
    if (plan.mode === 'frontend') {
      const filters = ['--filter=@clinmesh/ui', '--filter=@clinmesh/web',
        ...(plan.docsPortal ? ['--filter=@clinmesh/docs'] : [])]
      return [
        [...turbo, ...filters, '--', workers, ...shardArgs],
        ...(plan.docsPortal && shard === '1/4' ? [['test:scripts:docs', workers]] : []),
      ]
    }
    if (plan.mode === 'backend-packages') {
      const filters = [
        ...(plan.packages ?? []).map(name => `--filter=${name}`),
        ...(plan.docsPortal ? ['--filter=@clinmesh/docs'] : []),
      ]
      return [
        ['exec', 'turbo', 'run', 'test', '--concurrency=2', ...filters],
        ...(plan.docsPortal ? [['test:scripts:docs']] : []),
      ]
    }
    // Vitest 拒绝分片数大于文件数的套件，两个小包在末片各完整运行一次。
    const smallPackages = ['@clinmesh/agent-mirage', '@clinmesh/ontology']
    const filters = ['--filter=!@clinmesh/server', ...smallPackages.map(name => `--filter=!${name}`),
      ...(plan.docsPortal ? [] : ['--filter=!@clinmesh/docs'])]
    const scriptsTask = plan.docsPortal ? 'test:scripts' : 'test:scripts:core'
    return [
      [...turbo, ...filters, '--', workers, ...shardArgs],
      ...(shard === '4/4' ? [[...turbo, ...smallPackages.map(name => `--filter=${name}`), '--', workers]] : []),
      [scriptsTask, workers, ...shardArgs],
    ]
  }
  if (plan.mode === 'tests') return [
    [...PLAYWRIGHT_INSTALL_ARGS],
    ...plan.tests.filter(path => testStage(path) === stage).map(path =>
      ['exec', 'playwright', 'test', stage === 'browser' ? '--project=contracts' : '--project=web', path.replaceAll('.', '\\.') + '$']),
  ]
  if (stage === 'browser') {
    return [[...PLAYWRIGHT_INSTALL_ARGS], ['test:browser', ...shardArgs]]
  }
  if (plan.mode === 'backend-packages') {
    return [
      [...PLAYWRIGHT_INSTALL_ARGS],
      ...backendE2eTests(plan.packages).map(path =>
        ['exec', 'playwright', 'test', '--project=web', path.replaceAll('.', '\\.') + '$']),
    ]
  }
  if (shard === '1/1') {
    return [
      [...PLAYWRIGHT_INSTALL_ARGS],
      ['test:e2e', '--grep-invert=@dedicated-e2e'],
      ['test:e2e', '--grep=@dedicated-e2e'],
    ]
  }
  const [shardIndex, shardTotal] = shard.split('/')
  if (shardIndex === shardTotal) {
    return [
      [...PLAYWRIGHT_INSTALL_ARGS],
      ['test:e2e', '--grep=@dedicated-e2e'],
    ]
  }
  const regularTotal = Number(shardTotal) - 1
  return [
    [...PLAYWRIGHT_INSTALL_ARGS],
    ['test:e2e', `--shard=${shardIndex}/${regularTotal}`, '--grep-invert=@dedicated-e2e'],
  ]
}

export function readPlaywrightVersion(directory = process.cwd()): string {
  const pkg: unknown = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  const version = isObject(pkg) && isObject(pkg.devDependencies) ? pkg.devDependencies['@playwright/test'] : undefined
  if (typeof version !== 'string' || !/^[0-9A-Za-z._-]+$/.test(version)) {
    throw new Error('无法读取有效的 @playwright/test 版本')
  }
  return version
}

export function resolvePlaywrightInstallArgs(
  args: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): { args: string[]; cached: boolean } {
  if (
    args.length !== PLAYWRIGHT_INSTALL_ARGS.length
    || !PLAYWRIGHT_INSTALL_ARGS.every((part, index) => args[index] === part)
  ) {
    return { args: [...args], cached: false }
  }
  if (environment.CI_PLAYWRIGHT_CACHE_HIT !== 'true') {
    return { args: [...args], cached: false }
  }
  const configuredPath = environment.PLAYWRIGHT_BROWSERS_PATH
  const cacheDirectory = configuredPath && configuredPath !== '0'
    ? configuredPath
    : join(homedir(), '.cache', 'ms-playwright')
  try {
    if (existsSync(cacheDirectory) && readdirSync(cacheDirectory).some(entry => entry.startsWith('chromium'))) {
      return { args: [...PLAYWRIGHT_INSTALL_DEPS_ARGS], cached: true }
    }
  } catch {
    // 缓存目录不可读时安全回退到完整安装。
  }
  return { args: [...args], cached: false }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function verifyResults(plan: CiPlan, results: unknown): void {
  if (!isObject(results) || !isObject(results.plan) || results.plan.result !== 'success') {
    throw new Error('检查计划没有成功完成')
  }
  const requiredJobs = new Set<string>(requiredStages(plan))
  requiredJobs.add('acceptance-cases')
  if (plan.mode === 'full') {
    requiredJobs.add('offline-smoke')
    requiredJobs.add('release-artifacts')
  }
  for (const stage of [...stages, 'acceptance-cases', 'offline-smoke', 'release-artifacts']) {
    const job = results[stage]
    const allowed = requiredJobs.has(stage) ? ['success'] : ['success', 'skipped']
    if (!isObject(job) || typeof job.result !== 'string' || !allowed.includes(job.result)) {
      throw new Error(`${stage} 缺失、未通过或被意外跳过`)
    }
  }
}

function parsePlan(encoded: string | undefined): CiPlan {
  if (!encoded || Buffer.byteLength(encoded) > 60_000) throw new Error('缺少或过大的 CI 计划')
  const value: unknown = JSON.parse(encoded)
  if (!isObject(value) || typeof value.docs !== 'boolean' || typeof value.docsPortal !== 'boolean'
    || typeof value.reason !== 'string' || value.reason.length > 512 || !Array.isArray(value.tests)) {
    throw new Error('无效的 CI 计划')
  }
  const mode = (['full', 'docs', 'tests', 'frontend', 'backend-packages'] as const).find(mode => mode === value.mode)
  const tests: unknown[] = value.tests
  if (!mode || !tests.every((path): path is string => typeof path === 'string' && testStage(path) !== undefined)
    || (mode === 'tests' ? tests.length === 0 : tests.length !== 0 || !value.docs)
    || (mode === 'docs' && !value.docsPortal)
    || new Set(tests).size !== tests.length) throw new Error('无效的 CI 计划范围')
  if (mode === 'backend-packages') {
    const packages: unknown = value.packages
    if (!Array.isArray(packages) || packages.length === 0
      || !packages.every((name): name is string => typeof name === 'string' && allowedBackendPackages.has(name))
      || new Set(packages).size !== packages.length) {
      throw new Error('无效的 CI 后端包范围')
    }
    return { mode, tests, packages, docs: value.docs, docsPortal: value.docsPortal, reason: value.reason }
  }
  if (value.packages !== undefined) throw new Error('无效的 CI 后端包范围')
  return { mode, tests, docs: value.docs, docsPortal: value.docsPortal, reason: value.reason }
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function sharedEntries(paths: string[]): Set<string> {
  const shared = new Set<string>()
  if (!paths.length) return shared
  const stems = new Map(paths.map(path => [path, basename(path).replace(/\.[cm]?[jt]sx?$/, '')]))
  const share = (referenced: (stem: string) => boolean) => {
    for (const [path, stem] of stems) if (referenced(stem)) shared.add(path)
  }
  for (const path of paths) {
    if (!lstatSync(path).isFile() || /\bexports?\b/.test(readFileSync(path, 'utf8'))) shared.add(path)
  }
  let references: string
  try {
    references = git(['grep', '-l', '-z', '-F', ...[...new Set(stems.values())].flatMap(stem => ['-e', stem]),
      '--', '*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs', '*.json'])
  } catch (error) {
    if (isObject(error) && error.status === 1) return shared
    throw error
  }
  for (const path of references.split('\0').filter(Boolean)) {
    if (!lstatSync(path).isFile()) return new Set(paths)
    const source = readFileSync(path, 'utf8')
    if (path.endsWith('.json')) share(stem => source.includes(stem))
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const specifier = basename(match[1]?.split(/[?#]/)[0] ?? '').replace(/\.[cm]?[jt]sx?$/, '')
      share(stem => stem === specifier)
    }
  }
  return shared
}

function independentEntries(paths: string[]): boolean {
  return sharedEntries(paths).size === 0
}

export function planFromCheckout(environment: NodeJS.ProcessEnv = process.env): CiPlan {
  if (environment.GITHUB_EVENT_NAME !== 'pull_request') return createCiPlan(environment.GITHUB_EVENT_NAME ?? '')
  try {
    const event: unknown = JSON.parse(readFileSync(environment.GITHUB_EVENT_PATH ?? '', 'utf8'))
    if (!isObject(event) || !isObject(event.pull_request) || !isObject(event.pull_request.base)
      || !isObject(event.pull_request.head)) throw new Error('缺少 PR 提交身份')
    const base = event.pull_request.base.sha
    const head = event.pull_request.head.sha
    if (typeof base !== 'string' || typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(base)
      || !/^[a-f0-9]{40}$/.test(head)) throw new Error('无效的 PR 提交身份')
    const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/)
    if (parents.length !== 3 || parents[0] !== environment.GITHUB_SHA || parents[1] !== base || parents[2] !== head) {
      throw new Error('检出结果与 PR 事件不一致')
    }
    const diff = git(['diff', '--name-status', '-z', '--no-renames', 'HEAD^1', 'HEAD', '--'])
    if (diff && !diff.endsWith('\0')) throw new Error('改动列表不完整')
    const fields = diff ? diff.slice(0, -1).split('\0') : []
    if (fields.length % 2 !== 0) throw new Error('改动列表不完整')
    const changes: ChangedFile[] = []
    for (let i = 0; i < fields.length; i += 2) {
      changes.push({ status: fields[i]!, path: fields[i + 1]! })
    }
    const plan = createCiPlan('pull_request', changes)
    const entries = changes.map(file => file.path).filter(path => testStage(path) !== undefined)
    if (plan.mode !== 'full' && entries.length && !independentEntries(entries)) {
      return { mode: 'full', tests: [], docs: true, docsPortal: true, reason: '测试入口被共享或无法证明独立' }
    }
    if (Buffer.byteLength(JSON.stringify(plan)) > 60_000) throw new Error('计划过大')
    return plan
  } catch {
    return { mode: 'full', tests: [], docs: true, docsPortal: true, reason: 'PR 事件、完整差异或检出快照无法核验' }
  }
}

const runnerIdentity = ['GITHUB_REPOSITORY', 'RUNNER_OS', 'RUNNER_ARCH', 'ImageOS', 'ImageVersion'] as const
const successRecordFile = 'record.json'
const successRecordVersion = 2

interface SuccessIdentity {
  key: string
  fingerprint: string
}

interface Scanner {
  scanFiles(input: Array<{ content: string; extension: string }>): unknown
}

function tailwindCandidates(paths: string[]): string[] {
  const vite = createRequire(new URL('../../apps/web/package.json', import.meta.url)).resolve('@tailwindcss/vite')
  const load = createRequire(vite)
  const oxide: unknown = load(load.resolve('@tailwindcss/oxide'))
  if (!isObject(oxide) || typeof oxide.Scanner !== 'function') throw new Error('Tailwind 扫描器不可用')
  const scanner = new (oxide.Scanner as new (options: object) => Scanner)({})
  const candidates = scanner.scanFiles(paths.map(path => ({ content: readFileSync(path, 'utf8'), extension: extname(path).slice(1) })))
  if (!Array.isArray(candidates) || !candidates.every(candidate => typeof candidate === 'string')) {
    throw new Error('Tailwind 扫描结果无效')
  }
  return [...new Set(candidates)].sort()
}

function stageInputs(stage: CiStage): { tree: string[]; candidates: string[] } {
  const entries = git(['ls-tree', '-r', '-z', '--full-tree', 'HEAD']).split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t')
    return { meta: line.slice(0, tab), path: line.slice(tab + 1) }
  })
  if (stage === 'checks') return { tree: entries.map(({ meta, path }) => `${meta}\t${path}`), candidates: [] }
  const others = entries.map(({ path }) => path).filter(path => {
    const owner = testStage(path)
    return owner !== undefined && owner !== stage
  })
  const shared = sharedEntries(others)
  const excluded = new Set(others.filter(path => !shared.has(path)))
  // browser 合同套件仅编译 Web/UI 样式与组件，不加载后端实现；仍保留路径模式并扫描 Tailwind 候选类。
  if (stage === 'browser') {
    for (const { path } of entries) {
      if (isPureBackendSource(path)) excluded.add(path)
    }
  }
  // 测试组只依赖其他组专属测试的路径与模式；这些文件和普通文档仍经仓库根 Tailwind 扫描影响生成样式（纯服务端单测不编译 CSS）。
  const tree = entries.filter(({ path }) => !isDocumentation(path)).map(({ meta, path }) =>
    excluded.has(path) ? `${meta.split(' ')[0]}\t${path}` : `${meta}\t${path}`)
  if (stage === 'unit-server') return { tree, candidates: [] }
  const documents = entries.map(({ path }) => path).filter(isDocumentation)
  return { tree, candidates: tailwindCandidates([...documents, ...excluded]) }
}

function successIdentity(plan: CiPlan, stage: CiStage, shard: string,
  environment: NodeJS.ProcessEnv = process.env): SuccessIdentity | { reason: string } {
  if (stage === 'boot-matrix') return { reason: '启动矩阵每次合入必跑，不复用成功记录' }
  if (environment.GITHUB_EVENT_NAME !== 'pull_request') return { reason: '主线 push 不复用成功记录' }
  const runner = runnerIdentity.map(name => environment[name])
  if (runner.some(value => !value)) return { reason: '运行环境无法识别' }
  try {
    const event: unknown = JSON.parse(readFileSync(environment.GITHUB_EVENT_PATH ?? '', 'utf8'))
    const number = isObject(event) && isObject(event.pull_request) ? event.pull_request.number : undefined
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) return { reason: '无法识别 PR' }
    if (git(['rev-parse', 'HEAD']).trim() !== environment.GITHUB_SHA) return { reason: '检出结果与本次事件不一致' }
    if (git(['status', '--porcelain', '--untracked-files=no'])) return { reason: '工作区与候选提交不一致' }
    const { tree, candidates } = stageInputs(stage)
    const fingerprint = createHash('sha256').update(JSON.stringify({
      version: successRecordVersion, pr: number, stage, shard, commands: ciCommands(plan, stage, shard),
      runner: [...runner, process.version, process.platform, process.arch],
      tree, candidates,
    })).digest('hex')
    return { fingerprint, key: `ci-success-v${successRecordVersion}-pr${number}-${stage}-${shard.replace('/', 'of')}-${fingerprint}` }
  } catch (error) {
    return { reason: `无法计算检查输入：${(error instanceof Error ? error.message : String(error)).split('\n')[0]}` }
  }
}

function sourceRun(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = environment
  if (!server?.startsWith('https://') || !repository || !id || !attempt) return undefined
  return `${server}/${repository}/actions/runs/${id}/attempts/${attempt}`
}

function recordedSuccess(directory: string, identity: SuccessIdentity, stage: CiStage, shard: string): { run: string } | { reason: string } {
  const path = join(directory, successRecordFile)
  if (!existsSync(path)) return { reason: '未找到匹配的成功记录' }
  try {
    const record: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (isObject(record) && record.version === successRecordVersion && record.fingerprint === identity.fingerprint && record.stage === stage
      && record.shard === shard && typeof record.run === 'string' && record.run.length <= 512 && /^https:\/\/\S+$/.test(record.run)) {
      return { run: record.run }
    }
  } catch {
    // 损坏的记录按不匹配处理，继续正常执行。
  }
  return { reason: '成功记录无效或与本次输入不一致' }
}

function report(label: string, result: string): void {
  console.log(`${label}：${result}`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${label}：${result}\n`)
}

interface AptSystem {
  platform: string
  readFile(path: string): string
  sourceFiles(): string[]
  run(command: string, args: string[], input?: string): void
}

const aptSystem: AptSystem = {
  platform: process.platform,
  readFile: path => readFileSync(path, 'utf8'),
  sourceFiles: () => [
    ...(existsSync('/etc/apt/sources.list') ? ['/etc/apt/sources.list'] : []),
    ...(!existsSync('/etc/apt/sources.list.d') ? [] : readdirSync('/etc/apt/sources.list.d')
      .filter(name => /^[\w.-]+\.(list|sources)$/.test(name)).map(name => `/etc/apt/sources.list.d/${name}`)),
  ],
  run: (command, args, input) => { execFileSync(command, args, { input, stdio: ['pipe', 'inherit', 'inherit'] }) },
}

function isUbuntuArchive(uri: string, system: AptSystem): boolean {
  const mirrorList = /^(?:mirror\+)?file:(\/etc\/apt\/[\w./-]+)$/.exec(uri)
  if (mirrorList) {
    try {
      return system.readFile(mirrorList[1]!).split('\n').some(line =>
        /^https?:\/\//.test(line.trim()) && isUbuntuArchive(line.trim().split(/\s+/)[0]!, system))
    } catch { return false }
  }
  try {
    const url = new URL(uri)
    return ['http:', 'https:', 'mirror+http:', 'mirror+https:'].includes(url.protocol)
      && /^(?:([\w-]+\.)?archive|security|ports)\.ubuntu\.com$/.test(url.hostname)
      && /^\/ubuntu(?:-ports)?\/?$/.test(url.pathname)
  } catch { return false }
}

function deb822Fields(paragraph: string): Map<string, string> {
  const fields = new Map<string, string>()
  let key = ''
  for (const line of paragraph.replace(/#.*$/gm, '').split('\n')) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line)
    if (field) {
      key = field[1]!.toLowerCase()
      fields.set(key, field[2]!)
    } else if (/^\s+\S/.test(line) && key) fields.set(key, `${fields.get(key)} ${line.trim()}`)
  }
  return fields
}

function disabledUbuntuMirrorlistSources(codename: string, system: AptSystem): Array<{ path: string; content: string }> {
  const unavailable = (uri: string) => {
    const mirrorList = /^(?:mirror\+)?file:(\/etc\/apt\/[\w./-]+)$/.exec(uri)
    if (!mirrorList) return false
    try { return !system.readFile(mirrorList[1]!).replace(/#.*$/gm, '').trim() }
    catch { return true }
  }
  const brokenUbuntuEntry = (uris: string[], suites: string[], components: string[], signedBy: string) => {
    const ubuntu = signedBy ? signedBy.split(/\s+/).includes('/usr/share/keyrings/ubuntu-archive-keyring.gpg')
      : suites.every(suite => [codename, `${codename}-updates`, `${codename}-security`, `${codename}-backports`].includes(suite))
        && (suites.some(suite => suite !== codename) || components.some(component => ['universe', 'restricted', 'multiverse'].includes(component)))
    return ubuntu && uris.some(unavailable) && uris.every(uri => unavailable(uri) || isUbuntuArchive(uri, system))
  }
  return system.sourceFiles().flatMap(path => {
    const original = system.readFile(path)
    const content = path.endsWith('.list') ? original.replace(/^.*$/gm, line => {
      const entry = /^\s*deb(?:-src)?\s+(?:\[([^\]]*)\]\s+)?(\S+)\s+(\S+)\s+(.+)$/.exec(line.replace(/#.*$/, ''))
      if (!entry) return line
      const signedBy = /(?:^|\s)signed-by=(\S+)/i.exec(entry[1] ?? '')?.[1] ?? ''
      return brokenUbuntuEntry([entry[2]!], [entry[3]!], entry[4]!.trim().split(/\s+/), signedBy) ? `# ${line}` : line
    }) : original.split(/(\n[\t ]*\n)/).map(paragraph => {
      const fields = deb822Fields(paragraph)
      const values = (name: string) => (fields.get(name) ?? '').trim().split(/\s+/)
      if (fields.get('enabled')?.trim().toLowerCase() === 'no'
        || !values('types').some(type => ['deb', 'deb-src'].includes(type))
        || !brokenUbuntuEntry(values('uris'), values('suites'), values('components'), fields.get('signed-by')?.trim() ?? '')) return paragraph
      return /^Enabled:/im.test(paragraph)
        ? paragraph.replace(/^Enabled:[^\n]*(?:\n[\t ]+[^\n]*)*/im, 'Enabled: no')
        : paragraph.replace(/^(?:[\t ]*\n)*/, '$&Enabled: no\n')
    }).join('')
    return content === original ? [] : [{ path, content }]
  })
}

function hasUbuntuAptSources(codename: string, system: AptSystem): boolean {
  const coverage = new Set<string>()
  const add = (uris: string[], suites: string[], components: string[]) => {
    if (!uris.some(uri => isUbuntuArchive(uri, system))) return
    for (const suite of suites) for (const component of components) coverage.add(`${suite}/${component}`)
  }
  for (const path of system.sourceFiles()) {
    const content = system.readFile(path).replace(/#.*$/gm, '')
    if (path.endsWith('.list')) {
      for (const line of content.split('\n')) {
        const entry = /^\s*deb\s+(?:\[[^\]]*\]\s+)?(\S+)\s+(\S+)\s+(.+)$/.exec(line)
        if (entry) add([entry[1]!], [entry[2]!], entry[3]!.trim().split(/\s+/))
      }
    } else {
      for (const paragraph of content.split(/\n\s*\n/)) {
        const fields = deb822Fields(paragraph)
        const values = (name: string) => (fields.get(name) ?? '').trim().split(/\s+/)
        if (fields.get('enabled')?.trim().toLowerCase() !== 'no' && values('types').includes('deb')) {
          add(values('uris'), values('suites'), values('components'))
        }
      }
    }
  }
  return [codename, `${codename}-updates`, `${codename}-security`].every(suite =>
    ['main', 'universe'].every(component => coverage.has(`${suite}/${component}`)))
}

export function ensureUbuntuAptSources(refresh = false, system: AptSystem = aptSystem): void {
  if (system.platform !== 'linux') {
    console.log('Playwright apt 源自检：非 Linux，跳过')
    return
  }
  const release = new Map(system.readFile('/etc/os-release').split('\n').map(line => {
    const equals = line.indexOf('=')
    return [line.slice(0, equals), line.slice(equals + 1).replace(/^(["'])(.*)\1$/, '$2')]
  }))
  if (release.get('ID') !== 'ubuntu') {
    console.log('Playwright apt 源自检：非 Ubuntu，跳过')
    return
  }
  const codename = release.get('VERSION_CODENAME')
  if (!codename || !/^[a-z][a-z0-9]*$/.test(codename)) throw new Error('无效的 Ubuntu VERSION_CODENAME')
  const disabledSources = disabledUbuntuMirrorlistSources(codename, system)
  const complete = hasUbuntuAptSources(codename, system) && disabledSources.length === 0
  if (complete) {
    console.log(`Playwright apt 源自检：${codename} 官方 main/universe、updates/security 源齐全，保留现有配置`)
  } else {
    console.log(`Playwright apt 源自检：${codename} 官方源缺失或不完整，补齐 deb822 源`)
    const mirror = ['http://azure.archive.ubuntu.com/ubuntu', 'http://archive.ubuntu.com/ubuntu'].find(uri => {
      try {
        system.run('curl', ['--fail', '--silent', '--show-error', '--location', '--connect-timeout', '5',
          '--max-time', '15', '--output', '/dev/null', `${uri}/dists/${codename}/InRelease`])
        return true
      } catch {
        console.warn(`Playwright apt 源自检：${uri} 不可达，尝试下一镜像`)
        return false
      }
    })
    if (!mirror) throw new Error('Ubuntu 归档镜像均不可达，停止安装 Playwright 系统依赖')
    const source = (uri: string, suites: string) => `Types: deb\nURIs: ${uri}\nSuites: ${suites}\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n`
    for (const { path, content } of disabledSources) {
      system.run('sudo', ['-n', 'cp', '--backup=numbered', '--', path, `${path}.clinmesh-backup`])
      system.run('sudo', ['-n', 'tee', path], content)
      console.log(`Playwright apt 源自检：已备份 ${path} 并停用不可用的 Ubuntu Mirrorlist 条目`)
    }
    system.run('sudo', ['-n', 'tee', '/etc/apt/sources.list.d/clinmesh-ubuntu.sources'],
      `${source(mirror, `${codename} ${codename}-updates ${codename}-backports`)}\n${source('http://security.ubuntu.com/ubuntu', `${codename}-security`)}`)
    console.log(`Playwright apt 源自检：已补齐 ${mirror} 与 security.ubuntu.com（${codename}）`)
  }
  if (!complete || refresh) {
    console.log('Playwright apt 源自检：刷新 apt 索引')
    system.run('sudo', ['-n', 'apt-get', 'update'])
  }
}

function isPlaywrightInstallation(args: readonly string[]): boolean {
  return [PLAYWRIGHT_INSTALL_ARGS, PLAYWRIGHT_INSTALL_DEPS_ARGS].some(installArgs =>
    args.length === installArgs.length && installArgs.every((part, index) => args[index] === part))
}

async function execute(args: string[]): Promise<void> {
  const { default: spawn } = await import('cross-spawn')
  const installation = isPlaywrightInstallation(args)
  if (!installation) {
    const result = spawn.sync('pnpm', args, { stdio: 'inherit' })
    if (result.error || result.status !== 0) throw new Error(`pnpm ${args.join(' ')} 未通过`)
    return
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn('pnpm', args, { stdio: ['inherit', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
    let missingPackage = false
    for (const [stream, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
      let tail = ''
      stream?.on('data', (chunk: Buffer) => {
        output.write(chunk)
        tail += chunk.toString()
        missingPackage ||= /Unable to locate package/i.test(tail)
        tail = tail.slice(-256)
      })
    }
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve()
      else reject(new Error(`pnpm ${args.join(' ')} 未通过（退出码 ${code}）${missingPackage ? '：Unable to locate package' : ''}`))
    })
  })
}

export async function executeCiCommand(
  args: string[],
  run: (args: string[]) => Promise<void> = execute,
  wait: (milliseconds: number) => Promise<unknown> = delay,
  preflight: (refresh?: boolean) => void = ensureUbuntuAptSources,
): Promise<void> {
  const isInstallation = isPlaywrightInstallation(args)
  if (isInstallation) preflight()
  for (let attempt = 1; ; attempt += 1) {
    try { return await run(args) }
    catch (error) {
      if (!isInstallation || attempt === 3) throw error
      if (error instanceof Error && /Unable to locate package/i.test(error.message)) {
        console.warn('Playwright 安装缺少 apt 包，重试前重新自检 Ubuntu 源并刷新索引')
        preflight(true)
      }
      console.warn(`Playwright 安装失败（${attempt}/3），10 秒后重试`)
      await wait(10_000)
    }
  }
}

const usage = '用法：ci.ts plan | prepare | playwright-version | install-playwright | fingerprint <阶段> [<序号>/<总数>] | run <阶段> [<序号>/<总数>] | verify'

async function main(): Promise<void> {
  const [command, stage, shardArg, ...extra] = process.argv.slice(2)
  const staged = command === 'run' || command === 'fingerprint'
  if (extra.length || !staged && shardArg !== undefined) throw new Error(usage)
  if (command === 'plan' && stage === undefined) {
    const plan = planFromCheckout()
    console.log(JSON.stringify(plan, null, 2))
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
      `selection=${JSON.stringify(plan)}\n` + stages
        .map(name => `${name.replace('-', '_')}=${requiredStages(plan).includes(name)}\n`).join('')
        + `offline_smoke=${plan.mode === 'full'}\n`
        + `release_artifacts=${plan.mode === 'full'}\n`
        + `unit_server_shards=${JSON.stringify(stageShards(plan, 'unit-server'))}\n`
        + `unit_shards=${JSON.stringify(stageShards(plan, 'unit'))}\n`
        + `browser_shards=${JSON.stringify(stageShards(plan, 'browser'))}\n`
        + `e2e_shards=${JSON.stringify(stageShards(plan, 'e2e'))}\n`)
    return
  }
  if (command === 'playwright-version' && stage === undefined) {
    const version = readPlaywrightVersion()
    console.log(version)
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`)
    return
  }
  if (command === 'install-playwright' && stage === undefined) {
    const resolved = resolvePlaywrightInstallArgs(PLAYWRIGHT_INSTALL_ARGS)
    await executeCiCommand(resolved.args)
    return
  }
  const plan = parsePlan(process.env.CI_PLAN)
  if (command === 'prepare' && stage === undefined) {
    return
  }
  if (command === 'verify' && stage === undefined) {
    verifyResults(plan, JSON.parse(process.env.CI_RESULTS ?? 'null'))
    console.log('verify: 所有必需检查组已通过')
    return
  }
  const selected = stages.find(name => name === stage)
  if (!selected || !staged) throw new Error(usage)
  const shard = shardArg ?? '1/1'
  const commands = ciCommands(plan, selected, shard)
  const label = `${selected} ${shard}`
  if (command === 'fingerprint') {
    const identity = successIdentity(plan, selected, shard)
    console.log(`${label}：${'key' in identity ? identity.key : identity.reason}`)
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `key=${'key' in identity ? identity.key : ''}\n`)
    return
  }
  const directory = process.env.CI_SUCCESS_DIR
  const source = sourceRun()
  const identity = !directory ? { reason: '未启用成功记录' } : !source ? { reason: '缺少来源运行身份' }
    : successIdentity(plan, selected, shard)
  const recorded = !('key' in identity) ? identity : directory ? recordedSuccess(directory, identity, selected, shard)
    : { reason: '未启用成功记录' }
  if ('run' in recorded) return report(label, `复用，来源 ${recorded.run}`)
  report(label, `执行（${recorded.reason}）`)
  for (const plannedArgs of commands) {
    const resolved = resolvePlaywrightInstallArgs(plannedArgs)
    if (resolved.cached) {
      report(label, 'Playwright Chromium 缓存命中，跳过浏览器下载，仅校验系统依赖')
    }
    console.log(`::group::pnpm ${resolved.args.join(' ')}`)
    try { await executeCiCommand(resolved.args) }
    finally { console.log('::endgroup::') }
  }
  if (!directory || !source || !('key' in identity)) return
  try {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, successRecordFile), `${JSON.stringify({
      version: successRecordVersion, fingerprint: identity.fingerprint, stage: selected, shard, run: source })}\n`)
  } catch (error) {
    // 记录写入失败只放弃本次复用，不改变已经通过的检查结果。
    return report(label, `成功记录未保存：${error instanceof Error ? error.message : String(error)}`)
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `saved=true\nkey=${identity.key}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'CI 执行失败')
    process.exitCode = 1
  })
}
