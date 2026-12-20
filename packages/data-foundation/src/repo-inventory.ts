import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import {
  clinMeshAssetManifestSchema,
  httpOrHttpsRemoteUrlSchema,
  sha256HexSchema,
  type ClinMeshAssetManifest,
} from '@clinmesh/contracts/data-foundation'
import { offlineReferenceLockSchema } from '@clinmesh/contracts/reference-data'
import type { CatalogAssetRecord, DataCatalogStore } from './catalog.ts'

export const REFERENCE_DATA_PACKAGE_ID = 'clinmesh-cn-health'

export type WorkspaceAssetClass =
  | 'operational-his'
  | 'reference-data'
  | 'guideline-corpus'
  | 'drg-reference'
  | 'imaging-catalog'
  | 'pathology-catalog'
  | 'hospital-and-cases'

export interface WorkspaceAssetDiscoveryOptions {
  readonly repoRoot: string
  readonly dataDir?: string
  readonly runtimeDataDir?: string
}

export interface DiscoveredWorkspaceAsset {
  readonly assetClass: WorkspaceAssetClass
  readonly manifest: ClinMeshAssetManifest
  readonly sourceManifestPath?: string
  readonly expectedRuntimePath?: string
  readonly runtimePresent: boolean
}

export interface WorkspaceAssetDiscoveryResult {
  readonly repoRoot: string
  readonly dataDir: string
  readonly runtimeDataDir: string
  readonly assets: readonly ClinMeshAssetManifest[]
  readonly entries: readonly DiscoveredWorkspaceAsset[]
  readonly missingRuntimeFiles: readonly string[]
}

export interface SyncWorkspaceDataCatalogOptions extends WorkspaceAssetDiscoveryOptions {
  readonly catalog: DataCatalogStore
}

export interface SyncWorkspaceDataCatalogResult {
  readonly registeredCount: number
  readonly assets: readonly ClinMeshAssetManifest[]
  readonly records: readonly CatalogAssetRecord[]
  readonly missingRuntimeFiles: readonly string[]
}

// ── Strict Zod schemas for committed Zone 1 manifest & lockfile formats ───────

const referenceDataLockSchema = z.object({
  schemaVersion: z.number().int().positive(),
  retrievedAt: z.iso.datetime({ offset: true }),
  cli: z.object({
    package: z.string().min(1),
    version: z.string().min(1),
  }),
  compositeRelease: z.object({
    createdAt: z.iso.datetime({ offset: true }),
    releaseId: z.string().min(1),
    schemaVersion: z.string().min(1),
  }),
  datasets: z.array(
    z.object({
      datasetId: z.string().min(1),
      licenseId: z.string().min(1),
      manifestSha256: sha256HexSchema,
      releaseId: z.string().min(1),
      sourceId: z.string().min(1),
      sourceUrl: httpOrHttpsRemoteUrlSchema,
    }),
  ).min(1),
  registry: z.object({
    url: httpOrHttpsRemoteUrlSchema,
  }),
})

const guidelineReleaseLockSchema = z.object({
  schemaVersion: z.number().int().positive(),
  packageId: z.string().min(1),
  releaseId: z.string().min(1),
  manifest: z.object({
    path: z.string().min(1),
    sha256: sha256HexSchema,
    sizeBytes: z.number().int().nonnegative(),
  }),
  counts: z.object({
    sourceCount: z.number().int().nonnegative(),
    originalFileCount: z.number().int().nonnegative(),
    extractedSourceCount: z.number().int().nonnegative(),
    verifiedSourceCount: z.number().int().nonnegative(),
    passageCount: z.number().int().nonnegative(),
  }),
  artifact: z.object({
    url: httpOrHttpsRemoteUrlSchema,
    sha256: sha256HexSchema,
    sizeBytes: z.number().int().nonnegative(),
    unpackedSizeBytes: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
  }),
})

const drgDistributionLockSchema = z.object({
  schemaVersion: z.number().int().positive(),
  inventoryId: z.string().min(1),
  offlineLockSha256: sha256HexSchema,
  artifact: z.object({
    url: httpOrHttpsRemoteUrlSchema,
    sha256: sha256HexSchema,
    sizeBytes: z.number().int().nonnegative(),
    unpackedSizeBytes: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
  }),
})

const drgRulesSourceLockSchema = z.object({
  schemaVersion: z.string().min(1),
  releaseId: z.string().min(1),
  sourceVersion: z.string().min(1),
  inputs: z.object({
    groups: z.object({ path: z.string().min(1), sha256: sha256HexSchema }),
    js: z.object({ path: z.string().min(1), sha256: sha256HexSchema }),
    tables: z.object({ path: z.string().min(1), sha256: sha256HexSchema }),
  }),
})

const imagingManifestSchema = z.object({
  schemaVersion: z.number().int().positive(),
  packId: z.string().min(1),
  collections: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().min(1),
      doi: z.string().min(1),
      license: z.string().min(1),
      attribution: z.string().min(1),
      source: z.object({ kind: z.string().min(1) }),
      annotationArchive: z.object({
        url: httpOrHttpsRemoteUrlSchema,
        sha256: sha256HexSchema,
      }).optional(),
    }),
  ).min(1),
})

const pathologyManifestSchema = z.object({
  schemaVersion: z.number().int().positive(),
  packId: z.string().min(1),
  collections: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().min(1),
      doi: z.string().min(1),
      license: z.string().min(1),
      attribution: z.string().min(1),
      source: z.object({ kind: z.string().min(1) }),
    }),
  ).min(1),
  clinicalSources: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string().min(1),
      sha256: sha256HexSchema,
      url: httpOrHttpsRemoteUrlSchema,
    }),
  ).optional(),
})

const hospitalPackDescriptorSchema = z.object({
  packId: z.string().min(1),
  version: z.string().min(1),
})

// ── Deterministic helpers ─────────────────────────────────────────────────────

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function toPosix(pathValue: string): string {
  return pathValue.split(sep).join('/')
}

function formatReportedPath(repoRoot: string, targetPath: string): string {
  const rel = relative(repoRoot, targetPath)
  if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
    return toPosix(rel)
  }
  return toPosix(targetPath)
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function sha256NormalizedFile(filePath: string): string {
  const normalized = readFileSync(filePath, 'utf8').replaceAll('\r\n', '\n')
  return sha256Hex(normalized)
}

function sha256NormalizedFiles(repoRoot: string, relPaths: readonly string[]): string {
  const hash = createHash('sha256')
  for (const relPath of [...relPaths].sort(compareCodePoint)) {
    hash.update(relPath, 'utf8')
    hash.update('\0', 'utf8')
    hash.update(readFileSync(join(repoRoot, relPath), 'utf8').replaceAll('\r\n', '\n'), 'utf8')
    hash.update('\n', 'utf8')
  }
  return hash.digest('hex')
}

function readJsonWithSchema<T>(filePath: string, schema: z.ZodType<T>): T {
  const raw = readFileSync(filePath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  return schema.parse(parsed)
}

function extractIsoTimestampFromId(value: string, fallback: string): string {
  const match = /(\d{4}-\d{2}-\d{2})/.exec(value)
  if (match?.[1] !== undefined) {
    return `${match[1]}T00:00:00.000Z`
  }
  return fallback
}

function countJsonFilesInDir(directoryPath: string): number {
  if (!existsSync(directoryPath)) return 0
  return readdirSync(directoryPath, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .length
}

function computeOperationalSchemaFingerprint(repoRoot: string): {
  readonly version: string
  readonly sha256: string
  readonly migrationCount: number
} {
  const drizzleDir = resolve(repoRoot, 'apps/server/drizzle')
  if (!existsSync(drizzleDir)) {
    return {
      version: '1.0.0',
      sha256: sha256Hex('clinmesh-operational-his:default'),
      migrationCount: 0,
    }
  }
  const sqlFiles = readdirSync(drizzleDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.sql'))
    .map(entry => entry.name)
    .sort(compareCodePoint)

  const hash = createHash('sha256')
  for (const name of sqlFiles) {
    hash.update(name, 'utf8')
    hash.update('\0', 'utf8')
    hash.update(readFileSync(join(drizzleDir, name), 'utf8').replaceAll('\r\n', '\n'), 'utf8')
    hash.update('\n', 'utf8')
  }
  return {
    version: sqlFiles.length > 0 ? `migrations-${sqlFiles.length}` : '1.0.0',
    sha256: hash.digest('hex'),
    migrationCount: sqlFiles.length,
  }
}

function resolveTermsUrl(licenseId: string): string | undefined {
  if (licenseId === 'CC-BY-3.0') {
    return 'https://creativecommons.org/licenses/by/3.0/'
  }
  if (licenseId === 'CC0-1.0') {
    return 'https://creativecommons.org/publicdomain/zero/1.0/'
  }
  return undefined
}

// ── Workspace Asset Discovery (7 Asset Classes) ───────────────────────────────

/**
 * Deterministically inspects committed Zone 1 governance manifests under `data/`
 * and workspace metadata to construct strict `clinmesh.asset.v1` manifests for
 * all 7 ClinMesh asset classes. Works cleanly when optional `.data/` runtime
 * artifacts have not been downloaded yet.
 */
export function discoverWorkspaceAssets(
  options: WorkspaceAssetDiscoveryOptions,
): WorkspaceAssetDiscoveryResult {
  const repoRoot = resolve(options.repoRoot)
  const dataDir = resolve(options.dataDir ?? join(repoRoot, 'data'))
  const runtimeDataDir = resolve(options.runtimeDataDir ?? join(repoRoot, '.data'))
  const manifestsDir = join(dataDir, 'manifests')

  const entries: DiscoveredWorkspaceAsset[] = []
  const missingRuntimeFiles: string[] = []

  const pushEntry = (input: {
    readonly assetClass: WorkspaceAssetClass
    readonly manifest: ClinMeshAssetManifest
    readonly sourceManifestPath?: string
    readonly expectedRuntimePath?: string
  }): void => {
    const validated = clinMeshAssetManifestSchema.parse(input.manifest)
    const runtimePresent = input.expectedRuntimePath !== undefined
      ? existsSync(input.expectedRuntimePath)
      : true
    if (input.expectedRuntimePath !== undefined && !runtimePresent) {
      missingRuntimeFiles.push(formatReportedPath(repoRoot, input.expectedRuntimePath))
    }
    entries.push({
      assetClass: input.assetClass,
      manifest: validated,
      ...(input.sourceManifestPath !== undefined
        ? { sourceManifestPath: formatReportedPath(repoRoot, input.sourceManifestPath) }
        : {}),
      ...(input.expectedRuntimePath !== undefined
        ? { expectedRuntimePath: formatReportedPath(repoRoot, input.expectedRuntimePath) }
        : {}),
      runtimePresent,
    })
  }

  // 1. Operational HIS metadata (clinmesh-operational-his)
  const opSchema = computeOperationalSchemaFingerprint(repoRoot)
  pushEntry({
    assetClass: 'operational-his',
    expectedRuntimePath: join(runtimeDataDir, 'clinmesh.sqlite'),
    manifest: {
      schemaVersion: 'clinmesh.asset.v1',
      id: 'clinmesh-operational-his',
      version: opSchema.version,
      category: 'clinical',
      packKind: 'dataset-package',
      title: 'ClinMesh Operational HIS Database (FHIR R5 + Domain Tables)',
      description: opSchema.migrationCount > 0
        ? `Single-writer operational SQLite database (${opSchema.migrationCount} SQL migrations) storing Workspace/Epoch-isolated FHIR R5 resources, HIS domain tables, append-only audit logs, and durable outbox state.`
        : 'Single-writer operational SQLite database storing Workspace/Epoch-isolated FHIR R5 resources, HIS domain tables, append-only audit logs, and durable outbox state.',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      source: {
        publisher: 'ClinMesh',
        sourceId: 'clinmesh-operational-sqlite',
      },
      license: {
        id: 'LicenseRef-ClinMesh-Synthetic-Demo',
        redistribution: true,
      },
      storage: {
        format: 'sqlite',
        uri: '.data/clinmesh.sqlite',
        sha256: opSchema.sha256,
      },
      clinicalMetadata: {
        codeSystems: ['http://hl7.org/fhir/R5/5.0.0'],
        country: 'CN',
        locale: 'zh-CN',
      },
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  })

  // 2. Reference Data Package (clinmesh-cn-health)
  const referenceLockPath = join(manifestsDir, 'reference-data.lock.json')
  let referenceReleaseVersion: string | undefined
  if (existsSync(referenceLockPath)) {
    const refLock = readJsonWithSchema(referenceLockPath, referenceDataLockSchema)
    referenceReleaseVersion = refLock.compositeRelease.releaseId
    const datasetSummary = refLock.datasets.map(dataset => dataset.releaseId).join(', ')
    pushEntry({
      assetClass: 'reference-data',
      sourceManifestPath: referenceLockPath,
      expectedRuntimePath: join(runtimeDataDir, 'clinmesh-reference.sqlite'),
      manifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: REFERENCE_DATA_PACKAGE_ID,
        version: refLock.compositeRelease.releaseId,
        category: 'reference',
        packKind: 'reference-package',
        title: 'ClinMesh China Health Reference Data Package (cn-health)',
        description: `Read-only clinical reference SQLite materialized via ${refLock.cli.package}@${refLock.cli.version} covering ${datasetSummary}.`,
        classification: 'reference-licensed',
        origin: 'reference-standard',
        source: {
          publisher: refLock.cli.package,
          sourceId: refLock.compositeRelease.releaseId,
          url: refLock.registry.url,
          retrievedAt: refLock.retrievedAt,
        },
        license: {
          id: refLock.datasets[0]?.licenseId ?? 'LicenseRef-cn-health-source-terms',
          redistribution: false,
        },
        storage: {
          format: 'sqlite',
          uri: '.data/clinmesh-reference.sqlite',
          sha256: sha256NormalizedFile(referenceLockPath),
        },
        clinicalMetadata: {
          codeSystems: refLock.datasets.map(dataset => dataset.datasetId),
          country: 'CN',
          locale: 'zh-CN',
        },
        createdAt: refLock.compositeRelease.createdAt,
      },
    })
  }

  // 3. Guideline Corpus Knowledge Package (clinmesh-guidelines)
  const guidelineLockPath = join(manifestsDir, 'guideline-release.lock.json')
  if (existsSync(guidelineLockPath)) {
    const guideLock = readJsonWithSchema(guidelineLockPath, guidelineReleaseLockSchema)
    const hasOverlay = existsSync(join(manifestsDir, 'guideline-release-overlay.json'))
    pushEntry({
      assetClass: 'guideline-corpus',
      sourceManifestPath: guidelineLockPath,
      expectedRuntimePath: join(runtimeDataDir, 'clinmesh-guidelines.sqlite'),
      manifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: guideLock.packageId,
        version: guideLock.releaseId,
        category: 'knowledge',
        packKind: 'knowledge-package',
        title: 'ClinMesh Offline Clinical Guideline Corpus',
        description: `Locked read-only FTS5 clinical guideline corpus (${guideLock.counts.sourceCount} sources, ${guideLock.counts.passageCount} verified passages${hasOverlay ? ', with 1:1 population/specialty overlay and errata' : ''}).`,
        classification: 'reference-licensed',
        origin: 'reference-standard',
        source: {
          publisher: 'ClinMesh Guideline Release',
          sourceId: guideLock.releaseId,
          url: guideLock.artifact.url,
        },
        license: {
          id: 'LicenseRef-ClinMesh-Guideline-Policy',
          redistribution: false,
        },
        storage: {
          format: 'sqlite-fts5',
          uri: '.data/clinmesh-guidelines.sqlite',
          sha256: guideLock.artifact.sha256,
          byteLength: guideLock.artifact.sizeBytes,
        },
        clinicalMetadata: {
          country: 'CN',
          locale: 'zh-CN',
          population: 'adult-and-pediatric',
        },
        createdAt: extractIsoTimestampFromId(guideLock.releaseId, '2026-10-26T00:00:00.000Z'),
      },
    })
  }

  // 4. DRG Offline Reference & Compiled Rules (clinmesh-drg-offline, clinmesh-drg-rules)
  const drgOfflineLockPath = join(manifestsDir, 'drg-offline.lock.json')
  const drgDistributionLockPath = join(manifestsDir, 'drg-distribution.lock.json')
  let drgOfflineInventoryId: string | undefined
  let drgOfflineCreatedAt: string | undefined

  if (existsSync(drgOfflineLockPath)) {
    const drgLock = readJsonWithSchema(drgOfflineLockPath, offlineReferenceLockSchema)
    for (const pkg of drgLock.packages) {
      httpOrHttpsRemoteUrlSchema.parse(pkg.sourceUrl)
    }
    const drgDist = existsSync(drgDistributionLockPath)
      ? readJsonWithSchema(drgDistributionLockPath, drgDistributionLockSchema)
      : undefined
    if (drgDist !== undefined) {
      const canonicalOfflineLockSha256 = sha256Hex(JSON.stringify(drgLock))
      if (drgDist.inventoryId !== drgLock.inventoryId || drgDist.offlineLockSha256 !== canonicalOfflineLockSha256) {
        throw new Error(
          `DRG_DISTRIBUTION_LOCK_MISMATCH: drg-distribution.lock.json (${drgDist.inventoryId}, ${drgDist.offlineLockSha256}) does not match drg-offline.lock.json (${drgLock.inventoryId}, ${canonicalOfflineLockSha256})`,
        )
      }
    }
    drgOfflineInventoryId = drgLock.inventoryId
    drgOfflineCreatedAt = drgLock.createdAt
    const packageIds = drgLock.packages.map(pkg => pkg.id).join(', ')

    pushEntry({
      assetClass: 'drg-reference',
      sourceManifestPath: drgOfflineLockPath,
      expectedRuntimePath: join(runtimeDataDir, 'drg-reference'),
      manifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: 'clinmesh-drg-offline',
        version: drgLock.inventoryId,
        category: 'reference',
        packKind: 'reference-package',
        title: `${drgLock.scheme} Offline Reference Inventory`,
        description: `Compact lossless offline DRG reference inventory (${drgLock.storage.format}) covering ${packageIds}; offline review only unless explicitly materialized and reviewed.`,
        classification: 'reference-licensed',
        origin: 'reference-standard',
        source: {
          publisher: 'NHSA / OpenDRG Community',
          sourceId: drgLock.inventoryId,
          ...(drgDist !== undefined ? { url: drgDist.artifact.url } : {}),
        },
        license: {
          id: 'LicenseRef-CHS-DRG-Offline-Review-Only',
          redistribution: false,
        },
        storage: {
          format: drgLock.storage.format,
          uri: '.data/drg-reference',
          sha256: drgDist?.artifact.sha256 ?? sha256NormalizedFile(drgOfflineLockPath),
          ...(drgDist !== undefined ? { byteLength: drgDist.artifact.sizeBytes } : {}),
        },
        clinicalMetadata: {
          codeSystems: [drgLock.scheme],
          country: 'CN',
          locale: 'zh-CN',
        },
        createdAt: drgLock.createdAt,
      },
    })
  }

  const drgRulesLockPath = join(manifestsDir, 'drg-rules-source.lock.json')
  if (existsSync(drgRulesLockPath)) {
    const drgRulesLock = readJsonWithSchema(drgRulesLockPath, drgRulesSourceLockSchema)
    pushEntry({
      assetClass: 'drg-reference',
      sourceManifestPath: drgRulesLockPath,
      expectedRuntimePath: join(runtimeDataDir, 'drg-rules', drgRulesLock.releaseId),
      manifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: 'clinmesh-drg-rules',
        version: drgRulesLock.releaseId,
        category: 'reference',
        packKind: 'reference-package',
        title: 'CHS-DRG 3.0 Compiled Conditional Grouping Rules',
        description: `Declarative CHS-DRG 3.0 conditional grouping rules derived from ${drgRulesLock.sourceVersion}; requires explicit deployment review JSON before runtime activation.`,
        classification: 'reference-licensed',
        origin: 'reference-standard',
        source: {
          publisher: 'ClinMesh DRG Compiler (OpenDRG 3.0)',
          sourceId: drgRulesLock.sourceVersion,
        },
        license: {
          id: 'LicenseRef-CHS-DRG-Simulation-Review-Required',
          redistribution: false,
        },
        storage: {
          format: 'clinmesh.drg-rules.v2',
          uri: `.data/drg-rules/${drgRulesLock.releaseId}`,
          sha256: sha256NormalizedFile(drgRulesLockPath),
        },
        ...(drgOfflineInventoryId !== undefined
          ? {
              dependencies: [{ id: 'clinmesh-drg-offline', version: drgOfflineInventoryId }],
              lineage: {
                recipeId: 'drg-rules-prepare',
                recipeVersion: '2',
                parentAssetIds: ['clinmesh-drg-offline'],
              },
            }
          : {}),
        clinicalMetadata: {
          codeSystems: ['CHS-DRG-3.0'],
          country: 'CN',
          locale: 'zh-CN',
        },
        createdAt: drgOfflineCreatedAt ?? extractIsoTimestampFromId(drgRulesLock.releaseId, '2026-10-25T00:00:00.000Z'),
      },
    })
  }

  // 5. Imaging Asset Catalog (clinmesh-imaging-lidc)
  const imagingManifestPath = join(dataDir, 'imaging', 'manifest.json')
  if (existsSync(imagingManifestPath)) {
    const imagingManifest = readJsonWithSchema(imagingManifestPath, imagingManifestSchema)
    const primaryCollection = imagingManifest.collections[0]!
    const assetCount = countJsonFilesInDir(join(dataDir, 'imaging', 'assets'))
    const termsUrl = resolveTermsUrl(primaryCollection.license)

    pushEntry({
      assetClass: 'imaging-catalog',
      sourceManifestPath: imagingManifestPath,
      expectedRuntimePath: join(runtimeDataDir, 'imaging-assets'),
      manifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: 'clinmesh-imaging-lidc',
        version: `${primaryCollection.id}-v${imagingManifest.schemaVersion}`,
        category: 'multimodal',
        packKind: 'dataset-package',
        title: `TCIA ${primaryCollection.title} Chest Radiography & CT Imaging Catalog`,
        description: `Public de-identified thoracic imaging catalog (${imagingManifest.packId}, ${assetCount} locked asset entries). Zone 1 stores signed manifests only; DICOM pixels and canonical frames remain strictly in local Zone 2 storage.`,
        classification: 'public-deidentified',
        origin: 'open-dataset',
        source: {
          publisher: 'The Cancer Imaging Archive (TCIA)',
          sourceId: primaryCollection.id,
          url: `https://doi.org/${primaryCollection.doi}`,
        },
        license: {
          id: primaryCollection.license,
          redistribution: true,
          attribution: primaryCollection.attribution,
          ...(termsUrl !== undefined ? { termsUrl } : {}),
        },
        deidentification: {
          attestedBy: 'The Cancer Imaging Archive (TCIA) LIDC-IDRI Publisher & ClinMesh Catalog Review',
          attestedAt: '2026-10-01T00:00:00.000Z',
          method: 'TCIA LIDC-IDRI publisher DICOM de-identification plus ClinMesh canonical frame normalization and metadata stripping',
          noDirectIdentifiers: true,
          notes: `TCIA LIDC-IDRI DOI ${primaryCollection.doi}; ${assetCount} manifest-locked chest imaging asset(s). Pixels never enter Git, SQLite, logs, or model inputs.`,
        },
        storage: {
          format: 'dicom-canonical-frames',
          uri: '.data/imaging-assets',
          sha256: sha256NormalizedFile(imagingManifestPath),
        },
        clinicalMetadata: {
          codeSystems: ['DICOM', 'SNOMED-CT'],
          country: 'US',
          locale: 'zh-CN',
          population: 'adult-thoracic',
        },
        createdAt: '2026-10-01T00:00:00.000Z',
      },
    })
  }

  // 6. Pathology Slide Catalog (clinmesh-pathology-tcga-brca)
  const pathologyManifestPath = join(dataDir, 'pathology', 'manifest.json')
  if (existsSync(pathologyManifestPath)) {
    const pathologyManifest = readJsonWithSchema(pathologyManifestPath, pathologyManifestSchema)
    const primaryCollection = pathologyManifest.collections[0]!
    const assetCount = countJsonFilesInDir(join(dataDir, 'pathology', 'assets'))
    const termsUrl = resolveTermsUrl(primaryCollection.license)

    pushEntry({
      assetClass: 'pathology-catalog',
      sourceManifestPath: pathologyManifestPath,
      expectedRuntimePath: join(runtimeDataDir, 'pathology-assets'),
      manifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: 'clinmesh-pathology-tcga-brca',
        version: `tcga-brca-v${pathologyManifest.schemaVersion}`,
        category: 'multimodal',
        packKind: 'dataset-package',
        title: 'NCI IDC TCGA-BRCA Breast Pathology Slide Catalog',
        description: `Public de-identified breast H&E whole-slide microscopy catalog (${pathologyManifest.packId}, ${assetCount} locked slides from ${primaryCollection.title}). Zone 1 stores signed manifests only; pyramid JPEG tiles remain strictly in local Zone 2 storage.`,
        classification: 'public-deidentified',
        origin: 'open-dataset',
        source: {
          publisher: 'NCI Imaging Data Commons (IDC) / TCGA Research Network',
          sourceId: primaryCollection.id,
          url: `https://doi.org/${primaryCollection.doi}`,
        },
        license: {
          id: primaryCollection.license,
          redistribution: true,
          attribution: primaryCollection.attribution,
          ...(termsUrl !== undefined ? { termsUrl } : {}),
        },
        deidentification: {
          attestedBy: 'NCI Imaging Data Commons (IDC) TCGA-BRCA Publisher & ClinMesh Catalog Review',
          attestedAt: '2026-10-03T00:00:00.000Z',
          method: 'NCI IDC TCGA-BRCA open-access de-identification plus ClinMesh volume-pyramid-only tile ingest discarding label, macro, and overview images',
          noDirectIdentifiers: true,
          notes: `NCI IDC TCGA-BRCA DOI ${primaryCollection.doi}; ${assetCount} manifest-locked WSI slide(s). Slide tiles never enter Git, SQLite, logs, or model inputs.`,
        },
        storage: {
          format: 'wsi-jpeg-pyramid',
          uri: '.data/pathology-assets',
          sha256: sha256NormalizedFile(pathologyManifestPath),
        },
        clinicalMetadata: {
          codeSystems: ['DICOM-SM', 'TCGA-BRCA'],
          country: 'US',
          locale: 'zh-CN',
          population: 'adult-female-breast-oncology',
        },
        createdAt: '2026-10-03T00:00:00.000Z',
      },
    })
  }

  // 7. Hospital Configuration & Curated Case Pack descriptors (cn-renhe-general, clinmesh-authored-cases)
  const declarativeHospitalPackPath = join(dataDir, 'hospital-packs', 'cn-renhe-general', 'pack.json')
  const hospitalPackAccessorPath = join(repoRoot, 'apps/server/src/modules/hospital-catalog/infra/default-hospital-pack-accessors.ts')
  const hasDeclarativeHospitalPack = existsSync(declarativeHospitalPackPath)
  const hospitalDescriptor = hasDeclarativeHospitalPack
    ? readJsonWithSchema(declarativeHospitalPackPath, hospitalPackDescriptorSchema)
    : undefined
  if (hospitalDescriptor !== undefined && hospitalDescriptor.packId !== 'cn-renhe-general') {
    throw new Error(
      `HOSPITAL_PACK_ID_MISMATCH: expected packId "cn-renhe-general" in ${declarativeHospitalPackPath}, got "${hospitalDescriptor.packId}"`,
    )
  }
  const renheVersion = hospitalDescriptor?.version ?? '1.0.0-baseline'
  const renheSourcePath = hasDeclarativeHospitalPack
    ? declarativeHospitalPackPath
    : existsSync(hospitalPackAccessorPath)
      ? hospitalPackAccessorPath
      : undefined

  pushEntry({
    assetClass: 'hospital-and-cases',
    ...(renheSourcePath !== undefined ? { sourceManifestPath: renheSourcePath } : {}),
    manifest: {
      schemaVersion: 'clinmesh.asset.v1',
      id: 'cn-renhe-general',
      version: renheVersion,
      category: 'hospital',
      packKind: 'hospital-config-pack',
      title: 'ClinMesh 临床仿真医院配置包 (ClinMesh Synthetic General Hospital)',
      description: 'Hospital configuration pack defining organizations, departments, wards/beds, medication/lab/exam/surgery/material catalogs, synthetic fee schedules, and policy defaults.',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      source: {
        publisher: 'ClinMesh',
        sourceId: 'cn-renhe-general',
      },
      license: {
        id: 'CC0-1.0',
        redistribution: true,
        termsUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
      },
      storage: {
        format: hasDeclarativeHospitalPack ? 'clinmesh.hospital-pack.v1' : 'typescript-baseline',
        uri: hasDeclarativeHospitalPack
          ? 'data/hospital-packs/cn-renhe-general'
          : 'apps/server/src/modules/hospital-catalog/infra/default-hospital-pack-accessors.ts',
        ...(renheSourcePath !== undefined ? { sha256: sha256NormalizedFile(renheSourcePath) } : {}),
      },
      ...(referenceReleaseVersion !== undefined
        ? { dependencies: [{ id: REFERENCE_DATA_PACKAGE_ID, version: referenceReleaseVersion }] }
        : {}),
      clinicalMetadata: {
        country: 'CN',
        locale: 'zh-CN',
      },
      createdAt: '2026-11-02T00:00:00.000Z',
    },
  })

  const authoredCaseRelPaths = [
    'apps/server/src/modules/case-simulation/domain/cardiorenal-authored-case-pack.ts',
    'apps/server/src/modules/case-simulation/domain/pci-case-source.ts',
  ] as const
  const existingAuthoredCaseRelPaths = authoredCaseRelPaths.filter(relPath => existsSync(join(repoRoot, relPath)))
  const authoredCasesPrimaryPath = existingAuthoredCaseRelPaths[0] !== undefined
    ? join(repoRoot, existingAuthoredCaseRelPaths[0])
    : undefined
  const authoredDependencies: { readonly id: string; readonly version: string }[] = [
    { id: 'cn-renhe-general', version: renheVersion },
    ...(referenceReleaseVersion !== undefined
      ? [{ id: REFERENCE_DATA_PACKAGE_ID, version: referenceReleaseVersion }]
      : []),
  ]

  pushEntry({
    assetClass: 'hospital-and-cases',
    ...(authoredCasesPrimaryPath !== undefined ? { sourceManifestPath: authoredCasesPrimaryPath } : {}),
    manifest: {
      schemaVersion: 'clinmesh.asset.v1',
      id: 'clinmesh-authored-cases',
      version: '2026-11-19.r1',
      category: 'simulation',
      packKind: 'case-pack',
      title: 'ClinMesh Curated PCI & Cardiorenal Authored Case Pack',
      description: 'Deterministic curated synthetic case pack covering the fixed PCI golden case and 5 cardiorenal specialist cases with staged Case Truth, Persona templates, and zero external model dependency.',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      source: {
        publisher: 'ClinMesh',
        sourceId: 'clinmesh-authored-case-pack',
      },
      license: {
        id: 'CC0-1.0',
        redistribution: true,
        termsUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
      },
      storage: {
        format: 'clinmesh.case-pack.v1',
        uri: 'apps/server/src/modules/case-simulation/domain/cardiorenal-authored-case-pack.ts',
        ...(existingAuthoredCaseRelPaths.length > 0
          ? { sha256: sha256NormalizedFiles(repoRoot, existingAuthoredCaseRelPaths) }
          : {}),
      },
      dependencies: authoredDependencies,
      clinicalMetadata: {
        codeSystems: ['http://hl7.org/fhir/R5/5.0.0', 'http://loinc.org', 'http://unitsofmeasure.org'],
        country: 'CN',
        locale: 'zh-CN',
        population: 'adult-cardiorenal',
      },
      createdAt: '2026-11-19T00:00:00.000Z',
    },
  })

  entries.sort((a, b) => compareCodePoint(a.manifest.id, b.manifest.id))
  missingRuntimeFiles.sort(compareCodePoint)

  return {
    repoRoot,
    dataDir,
    runtimeDataDir,
    assets: entries.map(entry => entry.manifest),
    entries,
    missingRuntimeFiles,
  }
}

/**
 * Discovers all committed workspace data assets and registers their validated
 * `clinmesh.asset.v1` manifests idempotently into `DataCatalogStore`.
 */
export function syncWorkspaceDataCatalog(
  options: SyncWorkspaceDataCatalogOptions,
): SyncWorkspaceDataCatalogResult {
  const discovery = discoverWorkspaceAssets(options)
  const records: CatalogAssetRecord[] = []

  for (const manifest of discovery.assets) {
    records.push(options.catalog.registerAsset(manifest))
  }

  return {
    registeredCount: records.length,
    assets: discovery.assets,
    records,
    missingRuntimeFiles: discovery.missingRuntimeFiles,
  }
}
