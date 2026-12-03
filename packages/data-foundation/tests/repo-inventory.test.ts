import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDataCatalogStore, type DataCatalogStore } from '../src/catalog.ts'
import {
  discoverWorkspaceAssets,
  syncWorkspaceDataCatalog,
  type WorkspaceAssetClass,
} from '../src/repo-inventory.ts'
import { clinMeshAssetManifestSchema } from '../src/schemas.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

const tempDirs: string[] = []
const openStores: DataCatalogStore[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function openTempCatalog(): DataCatalogStore {
  const dir = makeTempDir('clinmesh-repo-inventory-db-')
  const store = openDataCatalogStore({ databasePath: join(dir, 'clinmesh-catalog.sqlite') })
  openStores.push(store)
  return store
}

afterEach(() => {
  while (openStores.length > 0) {
    const store = openStores.pop()!
    try {
      store.close()
    } catch {
      // Already closed
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('workspace 7-asset repo inventory & catalog sync', () => {
  it('deterministically discovers all 7 asset classes from real committed data/ manifests with strict Zod validity', () => {
    const emptyRuntimeDir = makeTempDir('clinmesh-empty-runtime-')

    const first = discoverWorkspaceAssets({
      repoRoot: REPO_ROOT,
      runtimeDataDir: emptyRuntimeDir,
    })
    const second = discoverWorkspaceAssets({
      repoRoot: REPO_ROOT,
      runtimeDataDir: emptyRuntimeDir,
    })

    // Deterministic across repeated invocations
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))

    // All 7 asset classes represented across 9 canonical manifests
    const classes = new Set<WorkspaceAssetClass>(first.entries.map(entry => entry.assetClass))
    expect([...classes].sort()).toEqual([
      'drg-reference',
      'guideline-corpus',
      'hospital-and-cases',
      'imaging-catalog',
      'operational-his',
      'pathology-catalog',
      'reference-data',
    ])

    const byId = new Map(first.assets.map(asset => [asset.id, asset]))
    expect([...byId.keys()].sort()).toEqual([
      'clinmesh-authored-cases',
      'clinmesh-cn-health',
      'clinmesh-drg-offline',
      'clinmesh-drg-rules',
      'clinmesh-guidelines',
      'clinmesh-imaging-lidc',
      'clinmesh-operational-his',
      'clinmesh-pathology-tcga-brca',
      'cn-renhe-general',
    ])

    // Every manifest passes strict clinmesh.asset.v1 schema validation
    for (const manifest of first.assets) {
      expect(() => clinMeshAssetManifestSchema.parse(manifest)).not.toThrow()
    }

    // Verify real lockfile metadata and classifications for all 7 asset classes
    expect(byId.get('clinmesh-operational-his')).toMatchObject({
      category: 'clinical',
      classification: 'synthetic',
      storage: { format: 'sqlite', uri: '.data/clinmesh.sqlite' },
    })
    expect(byId.get('clinmesh-cn-health')).toMatchObject({
      version: 'clinmesh-cn-health-2026-09-15.r1',
      category: 'reference',
      packKind: 'reference-package',
      classification: 'reference-licensed',
    })
    expect(byId.get('clinmesh-guidelines')).toMatchObject({
      version: 'guidelines-2026-10-26-v1',
      category: 'knowledge',
      packKind: 'knowledge-package',
      classification: 'reference-licensed',
    })
    expect(byId.get('clinmesh-drg-offline')).toMatchObject({
      version: 'clinmesh-drg-offline-2026-10-25.r1',
      category: 'reference',
      classification: 'reference-licensed',
    })
    expect(byId.get('clinmesh-drg-rules')).toMatchObject({
      version: 'clinmesh-chs-drg-30-2026-10-25.conditions-v2',
      category: 'reference',
      classification: 'reference-licensed',
      lineage: {
        parentAssetIds: ['clinmesh-drg-offline'],
      },
    })

    const imaging = byId.get('clinmesh-imaging-lidc')!
    expect(imaging).toMatchObject({
      category: 'multimodal',
      classification: 'public-deidentified',
      deidentification: {
        noDirectIdentifiers: true,
      },
    })
    expect(imaging.deidentification?.attestedBy).toContain('TCIA')
    expect(imaging.deidentification?.method).toContain('LIDC-IDRI')

    const pathology = byId.get('clinmesh-pathology-tcga-brca')!
    expect(pathology).toMatchObject({
      category: 'multimodal',
      classification: 'public-deidentified',
      deidentification: {
        noDirectIdentifiers: true,
      },
    })
    expect(pathology.deidentification?.attestedBy).toContain('IDC')
    expect(pathology.deidentification?.method).toContain('TCGA-BRCA')

    expect(byId.get('cn-renhe-general')).toMatchObject({
      category: 'hospital',
      packKind: 'hospital-config-pack',
      classification: 'synthetic',
    })
    expect(byId.get('clinmesh-authored-cases')).toMatchObject({
      category: 'simulation',
      packKind: 'case-pack',
      classification: 'synthetic',
    })

    // Empty runtime dir cleanly reports all 7 missing local runtime artifacts
    expect(first.missingRuntimeFiles).toHaveLength(7)
    expect(first.missingRuntimeFiles.some(p => p.endsWith('/clinmesh.sqlite'))).toBe(true)
    expect(first.missingRuntimeFiles.some(p => p.endsWith('/clinmesh-reference.sqlite'))).toBe(true)
    expect(first.missingRuntimeFiles.some(p => p.endsWith('/clinmesh-guidelines.sqlite'))).toBe(true)
    expect(first.missingRuntimeFiles.some(p => p.endsWith('/drg-reference'))).toBe(true)
    expect(first.missingRuntimeFiles.some(p => p.endsWith('/drg-rules/clinmesh-chs-drg-30-2026-10-25.conditions-v2'))).toBe(true)
    expect(first.missingRuntimeFiles.some(p => p.endsWith('/imaging-assets'))).toBe(true)
    expect(first.missingRuntimeFiles.some(p => p.endsWith('/pathology-assets'))).toBe(true)
  })

  it('syncs idempotently into SQLite DataCatalogStore on double-sync and supports category/classification/lineage queries', () => {
    const emptyRuntimeDir = makeTempDir('clinmesh-sync-runtime-')
    const catalog = openTempCatalog()

    const firstSync = syncWorkspaceDataCatalog({
      repoRoot: REPO_ROOT,
      catalog,
      runtimeDataDir: emptyRuntimeDir,
    })
    expect(firstSync.registeredCount).toBe(9)
    expect(firstSync.assets).toHaveLength(9)
    expect(firstSync.missingRuntimeFiles).toHaveLength(7)

    // Idempotent second sync produces identical catalog counts and no duplicate rows or lineage edges
    const secondSync = syncWorkspaceDataCatalog({
      repoRoot: REPO_ROOT,
      catalog,
      runtimeDataDir: emptyRuntimeDir,
    })
    expect(secondSync.registeredCount).toBe(9)
    expect(catalog.listAssets()).toHaveLength(9)

    // Category queries
    expect(catalog.listAssets({ category: 'clinical' }).map(r => r.assetId)).toEqual(['clinmesh-operational-his'])
    expect(catalog.listAssets({ category: 'reference' }).map(r => r.assetId)).toEqual([
      'clinmesh-cn-health',
      'clinmesh-drg-offline',
      'clinmesh-drg-rules',
    ])
    expect(catalog.listAssets({ category: 'knowledge' }).map(r => r.assetId)).toEqual(['clinmesh-guidelines'])
    expect(catalog.listAssets({ category: 'multimodal' }).map(r => r.assetId)).toEqual([
      'clinmesh-imaging-lidc',
      'clinmesh-pathology-tcga-brca',
    ])
    expect(catalog.listAssets({ category: 'hospital' }).map(r => r.assetId)).toEqual(['cn-renhe-general'])
    expect(catalog.listAssets({ category: 'simulation' }).map(r => r.assetId)).toEqual(['clinmesh-authored-cases'])

    // Classification queries
    expect(catalog.listAssets({ classification: 'synthetic' }).map(r => r.assetId)).toEqual([
      'clinmesh-authored-cases',
      'clinmesh-operational-his',
      'cn-renhe-general',
    ])
    expect(catalog.listAssets({ classification: 'reference-licensed' }).map(r => r.assetId)).toEqual([
      'clinmesh-cn-health',
      'clinmesh-drg-offline',
      'clinmesh-drg-rules',
      'clinmesh-guidelines',
    ])
    expect(catalog.listAssets({ classification: 'public-deidentified' }).map(r => r.assetId)).toEqual([
      'clinmesh-imaging-lidc',
      'clinmesh-pathology-tcga-brca',
    ])

    // Lineage query (DRG offline -> DRG compiled rules) stays deduplicated after double-sync
    const drgUpstream = catalog.getUpstreamLineage('clinmesh-drg-rules')
    expect(drgUpstream.nodes).toEqual(['clinmesh-drg-offline'])
    expect(drgUpstream.edges).toHaveLength(1)
  })

  it('clears missingRuntimeFiles when all expected runtime artifacts exist locally', () => {
    const runtimeDir = makeTempDir('clinmesh-populated-runtime-')
    writeFileSync(join(runtimeDir, 'clinmesh.sqlite'), '')
    writeFileSync(join(runtimeDir, 'clinmesh-reference.sqlite'), '')
    writeFileSync(join(runtimeDir, 'clinmesh-guidelines.sqlite'), '')
    mkdirSync(join(runtimeDir, 'drg-reference'), { recursive: true })
    mkdirSync(join(runtimeDir, 'drg-rules', 'clinmesh-chs-drg-30-2026-10-25.conditions-v2'), { recursive: true })
    mkdirSync(join(runtimeDir, 'imaging-assets'), { recursive: true })
    mkdirSync(join(runtimeDir, 'pathology-assets'), { recursive: true })

    const discovered = discoverWorkspaceAssets({
      repoRoot: REPO_ROOT,
      runtimeDataDir: runtimeDir,
    })
    expect(discovered.missingRuntimeFiles).toEqual([])
    expect(discovered.entries.every(entry => entry.runtimePresent)).toBe(true)
  })

  it('rejects malformed committed lockfile JSON loudly via Zod validation', () => {
    const fakeRepo = makeTempDir('clinmesh-bad-manifest-')
    const manifestsDir = join(fakeRepo, 'data', 'manifests')
    mkdirSync(manifestsDir, { recursive: true })
    writeFileSync(join(manifestsDir, 'reference-data.lock.json'), JSON.stringify({ broken: true }), 'utf8')

    expect(() => discoverWorkspaceAssets({ repoRoot: fakeRepo })).toThrow()
  })

  it('throws on DRG distribution lock inventoryId or offlineLockSha256 mismatch', () => {
    const fakeRepo = makeTempDir('clinmesh-drg-mismatch-')
    const manifestsDir = join(fakeRepo, 'data', 'manifests')
    mkdirSync(manifestsDir, { recursive: true })
    copyFileSync(join(REPO_ROOT, 'data/manifests/drg-offline.lock.json'), join(manifestsDir, 'drg-offline.lock.json'))
    const realDist = JSON.parse(readFileSync(join(REPO_ROOT, 'data/manifests/drg-distribution.lock.json'), 'utf8')) as {
      inventoryId: string
      offlineLockSha256: string
      [key: string]: unknown
    }

    // Mismatched offlineLockSha256
    writeFileSync(
      join(manifestsDir, 'drg-distribution.lock.json'),
      JSON.stringify({ ...realDist, offlineLockSha256: '0'.repeat(64) }),
      'utf8',
    )
    expect(() => discoverWorkspaceAssets({ repoRoot: fakeRepo })).toThrow(/DRG_DISTRIBUTION_LOCK_MISMATCH/)

    // Mismatched inventoryId
    writeFileSync(
      join(manifestsDir, 'drg-distribution.lock.json'),
      JSON.stringify({ ...realDist, inventoryId: 'clinmesh-drg-offline-other' }),
      'utf8',
    )
    expect(() => discoverWorkspaceAssets({ repoRoot: fakeRepo })).toThrow(/DRG_DISTRIBUTION_LOCK_MISMATCH/)
  })

  it('hashes raw normalized source bytes so non-projected fields like publicKeyHex and annotationArchive alter storage.sha256', () => {
    const fakeRepo = makeTempDir('clinmesh-raw-digest-')
    const manifestsDir = join(fakeRepo, 'data', 'manifests')
    const imagingDir = join(fakeRepo, 'data', 'imaging')
    mkdirSync(manifestsDir, { recursive: true })
    mkdirSync(imagingDir, { recursive: true })

    const refLockPath = join(manifestsDir, 'reference-data.lock.json')
    const imagingManifestPath = join(imagingDir, 'manifest.json')
    copyFileSync(join(REPO_ROOT, 'data/manifests/reference-data.lock.json'), refLockPath)
    copyFileSync(join(REPO_ROOT, 'data/imaging/manifest.json'), imagingManifestPath)

    const before = discoverWorkspaceAssets({ repoRoot: fakeRepo })
    const beforeRefSha = before.assets.find(asset => asset.id === 'clinmesh-cn-health')?.storage.sha256
    const beforeImgSha = before.assets.find(asset => asset.id === 'clinmesh-imaging-lidc')?.storage.sha256

    // Mutate registry.publicKeyHex (not copied into clinmesh.asset.v1 fields)
    const refJson = JSON.parse(readFileSync(refLockPath, 'utf8')) as {
      registry: { publicKeyHex: string }
    }
    refJson.registry.publicKeyHex = 'f'.repeat(64)
    writeFileSync(refLockPath, JSON.stringify(refJson, null, 2), 'utf8')

    // Mutate collections[0].annotationArchive.sha256 (not copied into clinmesh.asset.v1 fields)
    const imgJson = JSON.parse(readFileSync(imagingManifestPath, 'utf8')) as {
      collections: Array<{ annotationArchive: { sha256: string } }>
    }
    imgJson.collections[0]!.annotationArchive.sha256 = 'e'.repeat(64)
    writeFileSync(imagingManifestPath, JSON.stringify(imgJson, null, 2), 'utf8')

    const after = discoverWorkspaceAssets({ repoRoot: fakeRepo })
    const afterRefSha = after.assets.find(asset => asset.id === 'clinmesh-cn-health')?.storage.sha256
    const afterImgSha = after.assets.find(asset => asset.id === 'clinmesh-imaging-lidc')?.storage.sha256

    expect(afterRefSha).toBeDefined()
    expect(afterRefSha).not.toBe(beforeRefSha)
    expect(afterImgSha).toBeDefined()
    expect(afterImgSha).not.toBe(beforeImgSha)
  })

  it('includes both pci-case-source.ts and cardiorenal-authored-case-pack.ts in clinmesh-authored-cases digest', () => {
    const fakeRepo = makeTempDir('clinmesh-authored-digest-')
    const scenarioDataDir = join(fakeRepo, 'apps/server/src/modules/case-simulation/domain')
    mkdirSync(scenarioDataDir, { recursive: true })
    writeFileSync(join(scenarioDataDir, 'cardiorenal-authored-case-pack.ts'), 'export const pack = 1\n', 'utf8')
    writeFileSync(join(scenarioDataDir, 'pci-case-source.ts'), 'export const pci = 1\n', 'utf8')

    const beforeSha = discoverWorkspaceAssets({ repoRoot: fakeRepo })
      .assets.find(asset => asset.id === 'clinmesh-authored-cases')?.storage.sha256

    writeFileSync(join(scenarioDataDir, 'pci-case-source.ts'), 'export const pci = 2\n', 'utf8')
    const afterSha = discoverWorkspaceAssets({ repoRoot: fakeRepo })
      .assets.find(asset => asset.id === 'clinmesh-authored-cases')?.storage.sha256

    expect(beforeSha).toBeDefined()
    expect(afterSha).toBeDefined()
    expect(afterSha).not.toBe(beforeSha)
  })

  it('rejects credential-bearing or non-http(s) URLs and mismatched hospital packId descriptors', () => {
    // 1. Credential-bearing URL in reference-data.lock.json
    const credRepo = makeTempDir('clinmesh-cred-url-')
    mkdirSync(join(credRepo, 'data/manifests'), { recursive: true })
    const refLock = JSON.parse(readFileSync(join(REPO_ROOT, 'data/manifests/reference-data.lock.json'), 'utf8')) as {
      registry: { url: string }
    }
    refLock.registry.url = 'https://user:secret@example.org/registry.json'
    writeFileSync(join(credRepo, 'data/manifests/reference-data.lock.json'), JSON.stringify(refLock), 'utf8')
    expect(() => discoverWorkspaceAssets({ repoRoot: credRepo })).toThrow(/embedded username or password/i)

    // 2. Non-http(s) URL in guideline-release.lock.json
    const nonHttpRepo = makeTempDir('clinmesh-nonhttp-url-')
    mkdirSync(join(nonHttpRepo, 'data/manifests'), { recursive: true })
    const guideLock = JSON.parse(readFileSync(join(REPO_ROOT, 'data/manifests/guideline-release.lock.json'), 'utf8')) as {
      artifact: { url: string }
    }
    guideLock.artifact.url = 'file:///etc/passwd'
    writeFileSync(join(nonHttpRepo, 'data/manifests/guideline-release.lock.json'), JSON.stringify(guideLock), 'utf8')
    expect(() => discoverWorkspaceAssets({ repoRoot: nonHttpRepo })).toThrow(/not permitted/i)

    // 3. Mismatched packId in data/hospital-packs/cn-renhe-general/pack.json
    const badPackRepo = makeTempDir('clinmesh-bad-hospital-pack-')
    mkdirSync(join(badPackRepo, 'data/hospital-packs/cn-renhe-general'), { recursive: true })
    writeFileSync(
      join(badPackRepo, 'data/hospital-packs/cn-renhe-general/pack.json'),
      JSON.stringify({ packId: 'other-hospital', version: '2.0.0' }),
      'utf8',
    )
    expect(() => discoverWorkspaceAssets({ repoRoot: badPackRepo })).toThrow(/HOSPITAL_PACK_ID_MISMATCH/)
  })
})
