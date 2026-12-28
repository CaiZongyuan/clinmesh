import { acceptPatientEntry } from './accept-patient-entry.ts'
import { acceptStaffEntry } from './accept-staff-entry.ts'
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { platformOperatorQuantityResultSchema } from '../../packages/contracts/src/disease-pack-operators.ts'
import {
  DiseasePackRegistry,
  OFFICIAL_OPERATOR_LOCK_FILENAME,
  discoverDefaultDiseasePackDirs,
  officialOperatorLockFileSchema,
  readDiseasePackDirectory,
  verifyDeclaredOperatorsAgainstLocks,
  type LoadedDiseasePackArtifact,
} from '../../apps/server/src/modules/clinical-evidence/index.ts'

import { OFFLINE_RUNTIME_ASSET_PATHS } from '../../apps/server/src/runtime-asset-paths.ts'

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../..')

const SCANNABLE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
  '.json',
  '.map',
])

export interface ArtifactRule {
  readonly category: string
  readonly description: string
  readonly targets: readonly ('server' | 'web')[]
  readonly filenamePatterns: readonly RegExp[]
  readonly contentPatterns: readonly RegExp[]
}

export const PRODUCTION_ARTIFACT_RULES: readonly ArtifactRule[] = [
  {
    category: 'pack-authoring',
    description: 'Offline pack compilation and private-key signing stay outside production runtime',
    targets: ['server', 'web'],
    filenamePatterns: [/disease-pack-author\.[cm]?js$/],
    contentPatterns: [/clinmesh-pack-author-/, /private-key-file/, /function compileOperator\(/, /function signArtifact\(/],
  },
  {
    category: 'repository-pack-exam',
    description: 'Repository-only source scans and frozen baseline comparisons stay outside runtime bundles',
    targets: ['server', 'web'],
    filenamePatterns: [/(?:disease-pack-check|disease-pack-repository-exam)\.[cm]?js$/],
    contentPatterns: [/collectPackIdScanViolations/, /loadManifestKnownSourceCaseIds/, /冻结基线实时对比执行失败/],
  },
  {
    category: 'dev-component-catalog',
    description: 'Dev-only UI Component Catalog must not enter production bundles',
    targets: ['web', 'server'],
    filenamePatterns: [
      /(?:^|\/)component[-_]?catalog/i,
    ],
    contentPatterns: [
      /component-catalog-sink/,
      /component-catalog-form/,
      /ComponentCatalogSink/,
      /\/settings\/developer\/components/,
      /开发者 UI 组件目录/,
      /Developer UI Component Catalog/,
      /catalog-buttons-heading/,
      /交互组件工作坊/,
      /\bpath\s*:\s*["']\/components["']/,
    ],
  },
  {
    category: 'dev-reflection',
    description: 'Dev-only Tool Reflection routes, UI, and disk-writer must not enter production bundles',
    targets: ['server', 'web'],
    filenamePatterns: [
      /(?:^|\/)(?:agent-)?dev[-_]?reflection/i,
    ],
    contentPatterns: [
      /\/api\/agents\/dev-reflections/,
      /\/settings\/developer\/reflections/,
      /\bdev_reflect_friction\b/,
      /\[DEV-WATCHDOG\]/,
      /\bDEV-WATCHDOG\b/,
      /\bpersistDevReflectionToDisk\b/,
      /\bresolveDevReflectionDir\b/,
      /\bClinMeshDevReflectionsDoc\b/,
      /\bClinMeshDevReflectionConfigDoc\b/,
      /dev-reflections\.index\.jsonl/,
      /clinmesh-dev-reflections\.index\.jsonl/,
      /dev-reflections-settings-page/,
      /assistant-dev-reflection-card/,
      /assistant-dev-reflections-stack/,
      /dev-reflection-save-settings-btn/,
      /工具调用反思与摩擦探针/,
      /工具调用反思/,
    ],
  },
  {
    category: 'placeholder-notifications',
    description: 'Removed placeholder Notifications UI must not appear in web production bundles',
    targets: ['web'],
    filenamePatterns: [],
    contentPatterns: [
      /待办通知/,
      /当前无待处理通知/,
      /Pending notifications/,
      /No pending notifications/,
      /\bNotificationsMenu\b/,
    ],
  },
  {
    category: 'agent-benchmarks',
    description: 'Agent benchmarks (apps/server/benchmarks) must not be imported or bundled into production artifacts',
    targets: ['server', 'web'],
    filenamePatterns: [
      /(?:^|\/)(?:magpie-runner|run-benchmark|backend-arms|backend-tasks|clinical-fixture|frontend-suite)[^/]*\./i,
    ],
    contentPatterns: [
      /apps\/server\/benchmarks/,
      /agent-harness\/magpie/,
      /\bmagpie-runner\b/,
      /\brun-benchmark\b/,
      /\bbackend-arms\b/,
      /\bbackend-tasks\b/,
      /\bclinical-fixture\b/,
      /\bfrontend-suite\b/,
    ],
  },
  {
    category: 'docs-portal',
    description: 'Documentation portal (apps/docs / @clinmesh/docs) must not be imported or bundled into production artifacts',
    targets: ['server', 'web'],
    filenamePatterns: [
      /(?:^|\/)(?:project-doc-site|verify-docs-dist)[^/]*\./i,
    ],
    contentPatterns: [
      /@clinmesh\/docs/,
      /apps\/docs\//,
      /\bproject-doc-site\b/,
      /\bdecisions-timeline\b/,
    ],
  },
  {
    category: 'local-dev-launcher',
    description: 'Local dev launcher (scripts/dev) must not be imported or bundled into production artifacts',
    targets: ['server', 'web'],
    filenamePatterns: [
      /(?:^|\/)(?:dev-lan|development-processes|windows-process-bootstrap)[^/]*\./i,
    ],
    contentPatterns: [
      /scripts\/dev\//,
      /\bdev-lan\.ts\b/,
      /\bdevelopment-processes\b/,
      /\bwindows-process-bootstrap\b/,
    ],
  },
] as const

export interface ProductionArtifactViolation {
  readonly target: 'server' | 'web' | 'package-manifest'
  readonly file: string
  readonly category: string
  readonly detail: string
}

export interface ProductionArtifactVerificationResult {
  readonly violations: ProductionArtifactViolation[]
  readonly scannedFiles: {
    readonly server: number
    readonly web: number
  }
}

function toPosix(filePath: string): string {
  return filePath.split(sep).join('/')
}

function walkFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(full))
    } else if (entry.isFile()) {
      results.push(full)
    }
  }
  return results.sort()
}

function checkPackageManifestForbiddenDeps(
  rootDir: string,
  relManifestPath: string,
  violations: ProductionArtifactViolation[],
): void {
  const fullPath = resolve(rootDir, relManifestPath)
  if (!existsSync(fullPath)) return
  const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }
  const allDepNames = [
    ...Object.keys(parsed.dependencies ?? {}),
    ...Object.keys(parsed.devDependencies ?? {}),
    ...Object.keys(parsed.optionalDependencies ?? {}),
  ]
  for (const dep of allDepNames) {
    if (dep === '@clinmesh/docs' || dep.startsWith('@clinmesh/docs/')) {
      violations.push({
        target: 'package-manifest',
        file: relManifestPath,
        category: 'docs-portal',
        detail: `forbidden workspace dependency "${dep}"`,
      })
    }
  }
}

function scanDistTarget(
  rootDir: string,
  target: 'server' | 'web',
  distRelDir: string,
  requiredFiles: readonly string[],
  violations: ProductionArtifactViolation[],
): number {
  const distDir = resolve(rootDir, distRelDir)
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    violations.push({
      target,
      file: distRelDir,
      category: 'missing-build-artifact',
      detail: `production build directory "${distRelDir}" does not exist (run pnpm build first)`,
    })
    return 0
  }

  for (const requiredRel of requiredFiles) {
    const requiredAbs = resolve(distDir, requiredRel)
    if (!existsSync(requiredAbs)) {
      violations.push({
        target,
        file: toPosix(join(distRelDir, requiredRel)),
        category: 'missing-build-artifact',
        detail: `expected production build entrypoint "${toPosix(join(distRelDir, requiredRel))}" is missing`,
      })
    }
  }

  const files = walkFiles(distDir)
  const jsAssetCount = files.filter(file => ['.js', '.mjs', '.cjs'].includes(extname(file))).length
  if (jsAssetCount === 0) {
    violations.push({
      target,
      file: distRelDir,
      category: 'missing-build-artifact',
      detail: `no JavaScript bundle files found under "${distRelDir}"`,
    })
  }

  const activeRules = PRODUCTION_ARTIFACT_RULES.filter(rule => rule.targets.includes(target))
  let scannedCount = 0

  for (const absFile of files) {
    const relFromRoot = toPosix(relative(rootDir, absFile))
    const relFromDist = toPosix(relative(distDir, absFile))

    for (const rule of activeRules) {
      for (const pattern of rule.filenamePatterns) {
        if (pattern.test(relFromDist)) {
          violations.push({
            target,
            file: relFromRoot,
            category: rule.category,
            detail: `forbidden bundle filename matches ${pattern.toString()}`,
          })
        }
      }
    }

    if (!SCANNABLE_EXTENSIONS.has(extname(absFile))) continue
    scannedCount += 1
    const content = readFileSync(absFile, 'utf8')

    for (const rule of activeRules) {
      for (const pattern of rule.contentPatterns) {
        const match = pattern.exec(content)
        if (match !== null) {
          violations.push({
            target,
            file: relFromRoot,
            category: rule.category,
            detail: `forbidden production marker matched ${pattern.toString()} ("${match[0]}")`,
          })
        }
      }
    }
  }

  return scannedCount
}

const PRIVATE_KEY_FILENAME_RE = /\.(?:pem|key|p8|p12|pfx)$/i
const INLINED_QUICKJS_INTERNALS_RE = /\bqjs_init2\b|\bqjs_eval_bytecode\b/
const BARE_CJS_REQUIRE_RE = /(?<![.\w$])require\(\s*['"]([^'"]+)['"]\s*\)/
const BARE_CJS_PATH_GLOBAL_RE = /(?<![.\w$])__(?:dirname|filename)\b/
const INLINED_SERVER_EXTERNAL_PATTERNS: ReadonlyArray<{
  readonly pkg: string
  readonly pattern: RegExp
}> = [
  { pkg: 'undici', pattern: /\bclass\s+ProxyAgent\s+extends\s+DispatcherBase\b/ },
  { pkg: 'pdfjs-dist', pattern: /\bGlobalWorkerOptions\.workerSrc\b/ },
  { pkg: '@cornerstonejs/codec-openjpeg', pattern: /\bvar\s+OpenJPEGWASM\s*=/ },
  { pkg: 'typescript', pattern: /\bfunction\s+isFileSystemCaseSensitive\b/ },
]

function verifyServerExternalRuntimeDeps(
  rootDir: string,
  violations: ProductionArtifactViolation[],
): void {
  const distDir = resolve(rootDir, 'apps/server/dist')
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) return

  for (const absFile of walkFiles(distDir)) {
    if (!['.js', '.mjs'].includes(extname(absFile))) continue
    const relFromDist = toPosix(relative(distDir, absFile))
    if (relFromDist.startsWith('disease-packs/')) continue
    const relFromRoot = toPosix(relative(rootDir, absFile))
    const content = readFileSync(absFile, 'utf8')

    const reqMatch = BARE_CJS_REQUIRE_RE.exec(content)
    if (reqMatch !== null) {
      violations.push({
        target: 'server',
        file: relFromRoot,
        category: 'esm-cjs-leak',
        detail: `server ESM bundle contains bare require("${reqMatch[1]}"); externalize the originating CJS dependency in apps/server/vite.config.ts`,
      })
    }

    const dirMatch = BARE_CJS_PATH_GLOBAL_RE.exec(content)
    if (dirMatch !== null) {
      violations.push({
        target: 'server',
        file: relFromRoot,
        category: 'esm-cjs-leak',
        detail: `server ESM bundle contains bare "${dirMatch[0]}"; externalize the originating CJS dependency in apps/server/vite.config.ts`,
      })
    }

    for (const rule of INLINED_SERVER_EXTERNAL_PATTERNS) {
      const match = rule.pattern.exec(content)
      if (match !== null) {
        violations.push({
          target: 'server',
          file: relFromRoot,
          category: 'inlined-runtime-dependency',
          detail: `${rule.pkg} must stay externalized in server production bundles (found "${match[0]}")`,
        })
      }
    }
  }
}

const PROD_SANDBOX_SMOKE_OPERATOR = `
function evaluate(inputJson) {
  const input = JSON.parse(inputJson);
  const val = input.facts[0]?.value?.normalizedValue?.value ?? 0;
  return JSON.stringify({
    kind: 'quantity',
    unit: 'mmol/L',
    value: Number((val - input.params.targetMmolL).toFixed(4)),
  });
}
`

const PROD_SANDBOX_SMOKE_INPUT = {
  asOf: '2026-12-09T10:00:00+08:00',
  facts: [
    {
      category: 'laboratory' as const,
      effectiveAt: '2026-12-01T08:00:00+08:00',
      eligibleForScoringAndRedLine: true as const,
      factId: 'prod-smoke-fact-1',
      ingestedAt: '2026-12-01T08:05:00+08:00',
      institutionScope: 'local' as const,
      itemCode: { code: '13457-7', display: 'LDL-C', system: 'http://loinc.org' },
      presence: 'present' as const,
      recordStatus: 'final' as const,
      reportedAt: '2026-12-01T08:02:00+08:00',
      specimenOrSite: null,
      value: {
        normalizedValue: { unit: 'mmol/L', value: 2.6 },
        rawText: '2.6 mmol/L',
      },
    },
  ],
  params: { targetMmolL: 1.8 },
  subject: { ageYears: 60, sex: 'male' as const },
}

async function verifyShippedOperatorSandbox(
  rootDir: string,
  violations: ProductionArtifactViolation[],
): Promise<void> {
  const distDir = resolve(rootDir, 'apps/server/dist')
  const wasmFile = resolve(distDir, 'quickjs.wasm')
  const builtSandboxEntry = resolve(distDir, 'operator-sandbox.js')
  let missingRequiredArtifact = false

  if (!existsSync(wasmFile) || !statSync(wasmFile).isFile()) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/quickjs.wasm',
      category: 'missing-operator-sandbox',
      detail: 'shipped QuickJS WASM binary "apps/server/dist/quickjs.wasm" is missing',
    })
    missingRequiredArtifact = true
  }

  if (!existsSync(builtSandboxEntry) || !statSync(builtSandboxEntry).isFile()) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/operator-sandbox.js',
      category: 'missing-operator-sandbox',
      detail: 'shipped QuickJS sandbox production entrypoint "apps/server/dist/operator-sandbox.js" is missing',
    })
    missingRequiredArtifact = true
  }

  if (missingRequiredArtifact) {
    return
  }

  const wasmHeader = readFileSync(wasmFile).subarray(0, 4)
  if (
    wasmHeader.byteLength < 4
    || wasmHeader[0] !== 0x00
    || wasmHeader[1] !== 0x61
    || wasmHeader[2] !== 0x73
    || wasmHeader[3] !== 0x6d
  ) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/quickjs.wasm',
      category: 'invalid-operator-sandbox',
      detail: 'shipped QuickJS WASM file does not have a valid WebAssembly magic header',
    })
    return
  }

  // 确认生产构建外置 quickjs-wasi，未将其内部实现打入 dist/*.js
  for (const absFile of walkFiles(distDir)) {
    if (!['.js', '.mjs', '.cjs'].includes(extname(absFile))) continue
    const relFromDist = toPosix(relative(distDir, absFile))
    if (relFromDist.startsWith('disease-packs/')) continue
    const content = readFileSync(absFile, 'utf8')
    const match = INLINED_QUICKJS_INTERNALS_RE.exec(content)
    if (match !== null) {
      violations.push({
        target: 'server',
        file: toPosix(relative(rootDir, absFile)),
        category: 'inlined-operator-sandbox',
        detail: `quickjs-wasi must stay externalized in server production bundles (found "${match[0]}")`,
      })
    }
  }

  // 在无源码树祖先的隔离临时目录中，仅通过构建产物入口 + 独立外置依赖副本加载沙箱并执行夹具算子（绝不回退源码执行器）
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'clinmesh-prod-sandbox-verify-'))
  try {
    const isolatedDistDir = join(isolatedRoot, 'dist')
    mkdirSync(isolatedDistDir, { recursive: true })
    copyFileSync(wasmFile, join(isolatedDistDir, 'quickjs.wasm'))

    for (const entry of readdirSync(distDir, { withFileTypes: true })) {
      if (entry.name === 'disease-packs' || entry.name === 'hospital-overlays' || entry.name === 'quickjs.wasm') continue
      const src = join(distDir, entry.name)
      const dst = join(isolatedDistDir, entry.name)
      if (entry.isDirectory()) {
        cpSync(src, dst, { dereference: false, recursive: true })
      } else if (entry.isFile() && ['.js', '.mjs', '.cjs'].includes(extname(entry.name))) {
        copyFileSync(src, dst)
      }
    }

    // 复制独立生产依赖副本（仅携带 package.json 与 dist/，故意不复制包内 quickjs.wasm，强制验证加载 dist/quickjs.wasm）
    const serverReq = createRequire(resolve(DEFAULT_REPO_ROOT, 'apps/server/package.json'))
    const quickJsPkgDir = dirname(serverReq.resolve('quickjs-wasi/package.json'))
    const isolatedQuickJsDir = join(isolatedRoot, 'node_modules', 'quickjs-wasi')
    mkdirSync(isolatedQuickJsDir, { recursive: true })
    copyFileSync(join(quickJsPkgDir, 'package.json'), join(isolatedQuickJsDir, 'package.json'))
    cpSync(join(quickJsPkgDir, 'dist'), join(isolatedQuickJsDir, 'dist'), { dereference: true, recursive: true })

    const smokeScript = `
      import { resolve } from 'node:path';
      import { QuickJsOperatorSandbox } from './dist/operator-sandbox.js';
      const sandbox = new QuickJsOperatorSandbox({
        allowPackageFallback: false,
        moduleDir: resolve('./dist'),
      });
      const outcome = await sandbox.execute({
        expectedOutputKind: 'quantity',
        input: ${JSON.stringify(PROD_SANDBOX_SMOKE_INPUT)},
        operatorId: 'prod-smoke',
        operatorVersion: 1,
        packContentHash: '${'a'.repeat(64)}',
        packId: 'prod-smoke-pack',
        packVersion: '1.0.0',
        sourceCode: ${JSON.stringify(PROD_SANDBOX_SMOKE_OPERATOR)},
      });
      if (!outcome.ok) {
        console.error('SANDBOX_FAILED:' + outcome.reason + ':' + outcome.detail);
        process.exit(1);
      }
      process.stdout.write(JSON.stringify(outcome.result));
    `
    const stdout = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', smokeScript],
      { cwd: isolatedRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 },
    )
    const parsedResult = platformOperatorQuantityResultSchema.safeParse(JSON.parse(stdout))
    if (!parsedResult.success) {
      violations.push({
        target: 'server',
        file: 'apps/server/dist/operator-sandbox.js',
        category: 'invalid-operator-sandbox',
        detail: `isolated production sandbox smoke output failed strict schema validation: ${parsedResult.error.issues.map(i => i.message).join('; ')}`,
      })
      return
    }
    if (parsedResult.data.unit !== 'mmol/L' || parsedResult.data.value !== 0.8) {
      violations.push({
        target: 'server',
        file: 'apps/server/dist/operator-sandbox.js',
        category: 'invalid-operator-sandbox',
        detail: `isolated production sandbox smoke returned unexpected result: ${stdout}`,
      })
    }
  } catch (error) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/operator-sandbox.js',
      category: 'invalid-operator-sandbox',
      detail: `isolated production sandbox smoke threw: ${error instanceof Error ? error.message : String(error)}`,
    })
  } finally {
    rmSync(isolatedRoot, { force: true, recursive: true })
  }
}

function verifyShippedOfficialDiseasePacks(
  rootDir: string,
  violations: ProductionArtifactViolation[],
): void {
  const distPacksDir = resolve(rootDir, 'apps/server/dist/disease-packs')
  if (!existsSync(distPacksDir) || !statSync(distPacksDir).isDirectory()) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/disease-packs',
      category: 'missing-official-disease-packs',
      detail: 'shipped official disease packs directory "apps/server/dist/disease-packs" is missing',
    })
    return
  }

  const shippedDirs = readdirSync(distPacksDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()

  if (shippedDirs.length === 0) {
    violations.push({
      target: 'server',
      file: 'apps/server/dist/disease-packs',
      category: 'missing-official-disease-packs',
      detail: 'no official disease pack directories found in "apps/server/dist/disease-packs"',
    })
    return
  }

  // 1. 核查交付目录内严禁携带任何私钥文件
  for (const absFile of walkFiles(distPacksDir)) {
    const relFromRoot = toPosix(relative(rootDir, absFile))
    if (PRIVATE_KEY_FILENAME_RE.test(relFromRoot)) {
      violations.push({
        target: 'server',
        file: relFromRoot,
        category: 'forbidden-private-key',
        detail: 'private key files must never be shipped inside disease packs',
      })
    }
  }

  // 2. 在仅含交付产物、无源码树祖先的隔离临时目录中，使用真实生产注册入口发现并校验官方包
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'clinmesh-prod-pack-verify-'))
  try {
    const isolatedDistDir = join(isolatedRoot, 'dist')
    const isolatedPacksDir = join(isolatedDistDir, 'disease-packs')
    cpSync(distPacksDir, isolatedPacksDir, { dereference: false, recursive: true })

    const discoveredDirs = discoverDefaultDiseasePackDirs(isolatedDistDir)
    const discoveredNames = discoveredDirs.map(dir => toPosix(relative(isolatedPacksDir, dir))).sort()
    if (discoveredNames.length !== shippedDirs.length || discoveredNames.some((name, idx) => name !== shippedDirs[idx])) {
      violations.push({
        target: 'server',
        file: 'apps/server/dist/disease-packs',
        category: 'invalid-official-disease-pack',
        detail: `isolated dist discovery mismatch: expected [${shippedDirs.join(', ')}], discovered [${discoveredNames.join(', ')}]`,
      })
      return
    }

    const loadedShippedById = new Map<string, LoadedDiseasePackArtifact>()
    let perPackFailure = false

    for (const packDir of discoveredDirs) {
      const packDirName = toPosix(relative(isolatedPacksDir, packDir))
      const relPackRoot = `apps/server/dist/disease-packs/${packDirName}`
      try {
        const artifact = readDiseasePackDirectory(packDir, { trustLevel: 'builtin' })
        if (artifact.manifest.signingKeyId !== null) {
          perPackFailure = true
          violations.push({
            target: 'server',
            file: `${relPackRoot}/manifest.json`,
            category: 'invalid-official-disease-pack',
            detail: `builtin official disease pack must have signingKeyId=null (got ${artifact.manifest.signingKeyId})`,
          })
          continue
        }
        if (loadedShippedById.has(artifact.manifest.id)) {
          perPackFailure = true
          violations.push({
            target: 'server',
            file: relPackRoot,
            category: 'invalid-official-disease-pack',
            detail: `duplicate official disease pack id "${artifact.manifest.id}" shipped in dist`,
          })
          continue
        }
        loadedShippedById.set(artifact.manifest.id, artifact)
      } catch (error) {
        perPackFailure = true
        violations.push({
          target: 'server',
          file: relPackRoot,
          category: 'invalid-official-disease-pack',
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (!perPackFailure) {
      try {
        const isolatedRegistry = new DiseasePackRegistry({ builtinPacksModuleDir: isolatedDistDir })
        const registered = isolatedRegistry.listEffective()
        const registeredIds = registered.map(item => item.pack.manifest.id).sort()
        const expectedIds = [...loadedShippedById.keys()].sort()
        if (
          registeredIds.length !== expectedIds.length
          || registeredIds.some((id, idx) => id !== expectedIds[idx])
        ) {
          violations.push({
            target: 'server',
            file: 'apps/server/dist/disease-packs',
            category: 'invalid-official-disease-pack',
            detail: `production registry registered [${registeredIds.join(', ')}], expected [${expectedIds.join(', ')}]`,
          })
        }
        for (const item of registered) {
          const expected = loadedShippedById.get(item.pack.manifest.id)
          if (expected === undefined) continue
          if (item.trustLevel !== 'builtin') {
            violations.push({
              target: 'server',
              file: `apps/server/dist/disease-packs/${item.pack.manifest.id}`,
              category: 'invalid-official-disease-pack',
              detail: `expected builtin trustLevel for official pack "${item.pack.manifest.id}", got "${item.trustLevel}"`,
            })
          }
          if (item.contentHash !== expected.contentHash) {
            violations.push({
              target: 'server',
              file: `apps/server/dist/disease-packs/${item.pack.manifest.id}`,
              category: 'invalid-official-disease-pack',
              detail: `contentHash mismatch for "${item.pack.manifest.id}" (expected ${expected.contentHash}, actual ${item.contentHash})`,
            })
          }
        }
      } catch (error) {
        violations.push({
          target: 'server',
          file: 'apps/server/dist/disease-packs',
          category: 'invalid-official-disease-pack',
          detail: `failed to boot DiseasePackRegistry from isolated dist: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
    }

    // 3. 若当前仓库存在源码专病包目录，核对交付集合与内容哈希与源码树完全一致
    const sourcePacksDir = resolve(rootDir, 'apps/server/disease-packs')
    if (existsSync(sourcePacksDir) && statSync(sourcePacksDir).isDirectory()) {
      const sourceDirs = readdirSync(sourcePacksDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort()
      const shippedSet = new Set(shippedDirs)
      for (const expectedPackDirName of sourceDirs) {
        if (!shippedSet.has(expectedPackDirName)) {
          violations.push({
            target: 'server',
            file: `apps/server/dist/disease-packs/${expectedPackDirName}`,
            category: 'missing-official-disease-packs',
            detail: `official disease pack "${expectedPackDirName}" was not copied into production dist`,
          })
          continue
        }
        try {
          const sourceArtifact = readDiseasePackDirectory(join(sourcePacksDir, expectedPackDirName), { trustLevel: 'builtin' })
          const shippedArtifact = loadedShippedById.get(sourceArtifact.manifest.id)
          if (shippedArtifact !== undefined && shippedArtifact.contentHash !== sourceArtifact.contentHash) {
            violations.push({
              target: 'server',
              file: `apps/server/dist/disease-packs/${expectedPackDirName}`,
              category: 'invalid-official-disease-pack',
              detail: `shipped official pack "${sourceArtifact.manifest.id}" contentHash (${shippedArtifact.contentHash}) differs from source (${sourceArtifact.contentHash})`,
            })
          }
        } catch (error) {
          violations.push({
            target: 'server',
            file: `apps/server/disease-packs/${expectedPackDirName}`,
            category: 'invalid-official-disease-pack',
            detail: `failed to verify source official pack "${expectedPackDirName}": ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
    }

    // 4. 校验仓内官方算子版本锁（不依赖 .git 元数据，接入现有官方专病包门禁）
    const operatorLockPath = resolve(rootDir, 'data/manifests', OFFICIAL_OPERATOR_LOCK_FILENAME)
    const requireOperatorLockFile = existsSync(sourcePacksDir) && statSync(sourcePacksDir).isDirectory()
    if (existsSync(operatorLockPath) || requireOperatorLockFile) {
      if (!existsSync(operatorLockPath)) {
        violations.push({
          target: 'server',
          file: `data/manifests/${OFFICIAL_OPERATOR_LOCK_FILENAME}`,
          category: 'invalid-official-disease-pack',
          detail: `official operator version lock file "data/manifests/${OFFICIAL_OPERATOR_LOCK_FILENAME}" is missing`,
        })
      } else {
        try {
          const lockFile = officialOperatorLockFileSchema.parse(JSON.parse(readFileSync(operatorLockPath, 'utf8')))
          for (const artifact of loadedShippedById.values()) {
            const declaredOperators = artifact.manifest.operators.map(op => ({
              id: op.id,
              implementationSha256: op.sha256,
              version: op.version,
            }))
            const lockProblems = verifyDeclaredOperatorsAgainstLocks(
              artifact.manifest.id,
              declaredOperators,
              lockFile.packs[artifact.manifest.id] ?? [],
              { requireLockedOperators: true },
            )
            for (const problem of lockProblems) {
              violations.push({
                target: 'server',
                file: `apps/server/dist/disease-packs/${artifact.manifest.id}/manifest.json`,
                category: 'invalid-official-disease-pack',
                detail: problem,
              })
            }
          }
        } catch (error) {
          violations.push({
            target: 'server',
            file: `data/manifests/${OFFICIAL_OPERATOR_LOCK_FILENAME}`,
            category: 'invalid-official-disease-pack',
            detail: `failed to parse official operator version lock file: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
    }
  } finally {
    rmSync(isolatedRoot, { force: true, recursive: true })
  }
}

export async function verifyProductionArtifacts(
  rootDir = DEFAULT_REPO_ROOT,
): Promise<ProductionArtifactVerificationResult> {
  const violations: ProductionArtifactViolation[] = []

  checkPackageManifestForbiddenDeps(rootDir, 'apps/server/package.json', violations)
  checkPackageManifestForbiddenDeps(rootDir, 'apps/web/package.json', violations)

  const serverScanned = scanDistTarget(
    rootDir,
    'server',
    'apps/server/dist',
    ['index.js', ...OFFLINE_RUNTIME_ASSET_PATHS],
    violations,
  )
  verifyShippedOfficialDiseasePacks(rootDir, violations)
  verifyServerExternalRuntimeDeps(rootDir, violations)
  await verifyShippedOperatorSandbox(rootDir, violations)
  const webScanned = scanDistTarget(
    rootDir,
    'web',
    'apps/web/dist',
    ['index.html'],
    violations,
  )

  return {
    violations,
    scannedFiles: {
      server: serverScanned,
      web: webScanned,
    },
  }
}

async function main(): Promise<void> {
  const result = await verifyProductionArtifacts(DEFAULT_REPO_ROOT)
  if (result.violations.length > 0) {
    console.error(`Production build artifact verification failed (${result.violations.length} violation(s)):`)
    for (const violation of result.violations) {
      console.error(`  - [${violation.category}] ${violation.file}: ${violation.detail}`)
    }
    process.exitCode = 1
    return
  }

  acceptStaffEntry(join(DEFAULT_REPO_ROOT, 'apps/web/dist'))
  acceptPatientEntry()
  console.log(
    `Production build artifacts verified cleanly (server: ${result.scannedFiles.server} file(s), web: ${result.scannedFiles.web} file(s); 0 forbidden dev tools, benchmarks, docs portal, or dev launcher artifacts; staff & patient entries accepted).`,
  )
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
