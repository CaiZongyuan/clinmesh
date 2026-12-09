import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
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

const PACK_ROOT_METADATA = new Set(['manifest.json', 'checksums.json', 'signature.json'])
const PRIVATE_KEY_FILENAME_RE = /\.(?:pem|key|p8|p12|pfx)$/i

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

  const sourcePacksDir = resolve(rootDir, 'apps/server/disease-packs')
  if (existsSync(sourcePacksDir) && statSync(sourcePacksDir).isDirectory()) {
    const sourceDirs = readdirSync(sourcePacksDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
    const shippedSet = new Set(shippedDirs)
    for (const expectedPackId of sourceDirs) {
      if (!shippedSet.has(expectedPackId)) {
        violations.push({
          target: 'server',
          file: `apps/server/dist/disease-packs/${expectedPackId}`,
          category: 'missing-official-disease-packs',
          detail: `official disease pack "${expectedPackId}" was not copied into production dist`,
        })
      }
    }
  }

  for (const packDirName of shippedDirs) {
    const packRoot = join(distPacksDir, packDirName)
    const relPackRoot = `apps/server/dist/disease-packs/${packDirName}`
    const manifestPath = join(packRoot, 'manifest.json')
    const checksumsPath = join(packRoot, 'checksums.json')

    if (!existsSync(manifestPath)) {
      violations.push({
        target: 'server',
        file: `${relPackRoot}/manifest.json`,
        category: 'invalid-official-disease-pack',
        detail: 'missing manifest.json in shipped v2 disease pack',
      })
      continue
    }
    if (!existsSync(checksumsPath)) {
      violations.push({
        target: 'server',
        file: `${relPackRoot}/checksums.json`,
        category: 'invalid-official-disease-pack',
        detail: 'missing checksums.json in shipped v2 disease pack',
      })
      continue
    }

    let manifest: Record<string, unknown>
    let checksums: { files?: Array<{ path?: unknown; sha256?: unknown }> }
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
      checksums = JSON.parse(readFileSync(checksumsPath, 'utf8')) as {
        files?: Array<{ path?: unknown; sha256?: unknown }>
      }
    } catch (error) {
      violations.push({
        target: 'server',
        file: relPackRoot,
        category: 'invalid-official-disease-pack',
        detail: `failed to parse manifest.json or checksums.json: ${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }

    if (manifest.formatVersion !== 2 || typeof manifest.id !== 'string' || manifest.id.length === 0) {
      violations.push({
        target: 'server',
        file: `${relPackRoot}/manifest.json`,
        category: 'invalid-official-disease-pack',
        detail: `shipped official disease pack must use formatVersion 2 with a valid id (got formatVersion=${String(manifest.formatVersion)})`,
      })
    }
    if (manifest.signingKeyId !== null) {
      violations.push({
        target: 'server',
        file: `${relPackRoot}/manifest.json`,
        category: 'invalid-official-disease-pack',
        detail: `builtin official disease pack must have signingKeyId=null (got ${String(manifest.signingKeyId)})`,
      })
    }

    const declaredChecksums = new Map<string, string>()
    if (!Array.isArray(checksums.files) || checksums.files.length === 0) {
      violations.push({
        target: 'server',
        file: `${relPackRoot}/checksums.json`,
        category: 'invalid-official-disease-pack',
        detail: 'checksums.json must declare a non-empty files array',
      })
      continue
    }

    for (const entry of checksums.files) {
      if (typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
        violations.push({
          target: 'server',
          file: `${relPackRoot}/checksums.json`,
          category: 'invalid-official-disease-pack',
          detail: `invalid checksum entry: ${JSON.stringify(entry)}`,
        })
        continue
      }
      declaredChecksums.set(entry.path, entry.sha256)
      const targetFile = join(packRoot, entry.path)
      if (!existsSync(targetFile) || lstatSync(targetFile).isSymbolicLink()) {
        violations.push({
          target: 'server',
          file: `${relPackRoot}/${entry.path}`,
          category: 'invalid-official-disease-pack',
          detail: 'checksummed pack file is missing or is a symbolic link',
        })
        continue
      }
      const actualSha256 = createHash('sha256').update(readFileSync(targetFile)).digest('hex')
      if (actualSha256 !== entry.sha256) {
        violations.push({
          target: 'server',
          file: `${relPackRoot}/${entry.path}`,
          category: 'invalid-official-disease-pack',
          detail: `checksum mismatch (expected ${entry.sha256}, actual ${actualSha256})`,
        })
      }
    }

    for (const absFile of walkFiles(packRoot)) {
      const relFromPack = toPosix(relative(packRoot, absFile))
      if (PRIVATE_KEY_FILENAME_RE.test(relFromPack)) {
        violations.push({
          target: 'server',
          file: `${relPackRoot}/${relFromPack}`,
          category: 'forbidden-private-key',
          detail: 'private key files must never be shipped inside disease packs',
        })
      }
      if (!PACK_ROOT_METADATA.has(relFromPack) && !declaredChecksums.has(relFromPack)) {
        violations.push({
          target: 'server',
          file: `${relPackRoot}/${relFromPack}`,
          category: 'invalid-official-disease-pack',
          detail: 'unlisted file found inside shipped disease pack directory',
        })
      }
    }
  }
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
  verifyShippedOfficialDiseasePacks(rootDir, violations)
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
