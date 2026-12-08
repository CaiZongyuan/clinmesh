import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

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

export function verifyProductionArtifacts(
  rootDir = DEFAULT_REPO_ROOT,
): ProductionArtifactVerificationResult {
  const violations: ProductionArtifactViolation[] = []

  checkPackageManifestForbiddenDeps(rootDir, 'apps/server/package.json', violations)
  checkPackageManifestForbiddenDeps(rootDir, 'apps/web/package.json', violations)

  const serverScanned = scanDistTarget(
    rootDir,
    'server',
    'apps/server/dist',
    ['index.js'],
    violations,
  )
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

function main(): void {
  const result = verifyProductionArtifacts(DEFAULT_REPO_ROOT)
  if (result.violations.length > 0) {
    console.error(`Production build artifact verification failed (${result.violations.length} violation(s)):`)
    for (const violation of result.violations) {
      console.error(`  - [${violation.category}] ${violation.file}: ${violation.detail}`)
    }
    process.exitCode = 1
    return
  }

  console.log(
    `Production build artifacts verified cleanly (server: ${result.scannedFiles.server} file(s), web: ${result.scannedFiles.web} file(s); 0 forbidden dev tools, benchmarks, docs portal, or dev launcher artifacts).`,
  )
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
