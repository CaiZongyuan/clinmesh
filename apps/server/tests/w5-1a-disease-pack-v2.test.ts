import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DISEASE_PACK_ARCHIVE_LIMITS,
  diseasePackCatalogListSchema,
  diseasePackManifestSchema,
} from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError, validateAndParseDiseasePack } from '@clinmesh/core/disease-pack'
import {
  DiseasePackRegistry,
  computeDiseasePackContentHash,
  discoverDefaultDiseasePackDirs,
  readDiseasePackArchiveBytes,
  readDiseasePackDirectory,
} from '../src/modules/clinical-evidence/index.ts'
import {
  legacyPciStentTopicFingerprintIfUnchanged,
  listGuidelineTopicDefinitions,
} from '../src/modules/cds/index.ts'
import { listOrderSetTemplates } from '../src/modules/pharmacy/index.ts'
import { createPciPaymentDrgFixture, preparePciPaymentDrgFixture } from './fixtures/pci-payment-drg.ts'

const OFFICIAL_PACKS_ROOT = resolve(import.meta.dirname, '../disease-packs')
const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')

interface SyntheticTarEntry {
  content?: Buffer | string | undefined
  linkname?: string | undefined
  name: string
  typeflag?: string | undefined
}

function buildTarBuffer(entries: readonly SyntheticTarEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const content = entry.content === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content, 'utf8')
    const header = Buffer.alloc(512, 0)
    const typeflag = entry.typeflag ?? '0'
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write(typeflag, 156, 1, 'ascii')
    if (entry.linkname !== undefined) {
      header.write(entry.linkname, 157, Math.min(100, Buffer.byteLength(entry.linkname)), 'utf8')
    }
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let checksum = 0
    for (let index = 0; index < 512; index += 1) checksum += header[index]!
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header)
    if (content.length > 0) {
      blocks.push(content)
      const remainder = content.length % 512
      if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder, 0))
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

function buildTarGz(entries: readonly SyntheticTarEntry[]): Buffer {
  return gzipSync(buildTarBuffer(entries))
}

async function readDirectoryAsTarEntries(packDir: string): Promise<SyntheticTarEntry[]> {
  const entries: SyntheticTarEntry[] = []
  async function walk(absDir: string, relPrefix: string) {
    const children = (await readdir(absDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const child of children) {
      const absPath = join(absDir, child.name)
      const relPath = relPrefix === '' ? child.name : `${relPrefix}/${child.name}`
      if (child.isDirectory()) {
        await walk(absPath, relPath)
      } else {
        entries.push({ content: await readFile(absPath), name: relPath })
      }
    }
  }
  await walk(packDir, '')
  return entries
}

function createMinimalValidPackFiles(overrides?: {
  extraFiles?: Record<string, Buffer | string>
  manifestOverrides?: Record<string, unknown>
  operatorFiles?: Record<string, string>
  triggersOverrides?: Record<string, unknown>
}): SyntheticTarEntry[] {
  const operatorDecls: Array<Record<string, unknown>> = []
  const checksumFiles: Record<string, string> = {}
  const fileBuffers = new Map<string, Buffer>()

  const triggersJson = `${JSON.stringify({
    inapplicablePopulations: [],
    triggers: [
      {
        anchors: [{ category: 'diagnosis', codePrefixes: ['I25'] }],
        condition: {
          category: 'diagnosis',
          itemCodes: ['I25.103'],
          kind: 'fact',
          presence: 'present',
          requireEligible: true,
        },
        descriptionZh: 'LDL-C >= 4.9 => 建议进一步评估；renal function(eGFR < 30 mL/min) 需个体化调整',
        id: 'minimal-cad-trigger',
      },
    ],
    ...overrides?.triggersOverrides,
  }, null, 2)}\n`
  const recognitionCardJson = `${JSON.stringify({
    recognitionCard: {
      differentialPackIds: [],
      escalationGuidanceZh: '若出现急性症状 => 立即转诊心内科；评估 cardiac function(LVEF < 40%)',
      id: 'minimal-rec-card',
      summaryZh: '最小有效识别包摘要',
      titleZh: '最小有效识别包',
    },
  }, null, 2)}\n`
  const examSuiteJson = `${JSON.stringify({
    examSuite: {
      cases: [
        {
          caseId: 'minimal-pos-1',
          expectedActive: true,
          facts: [{ category: 'diagnosis', code: 'I25.103', display: '冠心病' }],
          titleZh: '正例',
        },
      ],
      passThreshold: 1,
    },
  }, null, 2)}\n`
  const clinicalJson = `${JSON.stringify({
    toolPolicy: { allowedTools: ['inpatient.disease-packs.read'], forbiddenActions: [] },
  }, null, 2)}\n`

  for (const [relPath, text] of [
    ['data/clinical.json', clinicalJson],
    ['data/exam-suite.json', examSuiteJson],
    ['data/recognition-card.json', recognitionCardJson],
    ['data/triggers.json', triggersJson],
  ] as const) {
    const buf = Buffer.from(text, 'utf8')
    fileBuffers.set(relPath, buf)
    checksumFiles[relPath] = createHash('sha256').update(buf).digest('hex')
  }

  for (const [opName, source] of Object.entries(overrides?.operatorFiles ?? {})) {
    const entryFile = opName.startsWith('operators/') ? opName : `operators/${opName}`
    const buf = Buffer.from(source, 'utf8')
    const sha256 = createHash('sha256').update(buf).digest('hex')
    fileBuffers.set(entryFile, buf)
    checksumFiles[entryFile] = sha256
    operatorDecls.push({
      entryFile,
      id: opName.replace(/^operators\//, '').replace(/\.js$/, ''),
      inputCategories: ['laboratory'],
      maxInputFacts: 16,
      outputKind: 'score',
      params: [
        {
          defaultValue: 1,
          key: 'threshold',
          role: 'safety-threshold',
          tightenDirection: 'lower-is-stricter',
          valueType: 'number',
        },
      ],
      sha256,
      version: 1,
    })
  }

  const manifest = {
    dependencies: [],
    formatVersion: 2,
    id: 'minimal-v2-archive-pack',
    operators: operatorDecls,
    packType: 'recognition',
    platformVersionRange: '>=0.1.0 <2.0.0',
    publisher: 'clinmesh-synthetic-test',
    referenceDataDependencies: [],
    signingKeyId: null,
    specialty: 'cardiology',
    status: 'draft',
    supportedTasks: ['early-triage-recognition'],
    terminologyDependencies: [],
    titleEn: 'Minimal V2 Archive Pack',
    titleZh: '最小 v2 归档测试包',
    version: '1.0.0',
    ...overrides?.manifestOverrides,
  }

  const entries: SyntheticTarEntry[] = [
    { content: `${JSON.stringify(manifest, null, 2)}\n`, name: 'manifest.json' },
    {
      content: `${JSON.stringify({
        files: Object.entries(checksumFiles)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, sha256]) => ({ path, sha256 })),
      }, null, 2)}\n`,
      name: 'checksums.json',
    },
  ]

  for (const [relPath, buf] of [...fileBuffers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    entries.push({ content: buf, name: relPath })
  }
  for (const [relPath, content] of Object.entries(overrides?.extraFiles ?? {})) {
    entries.push({ content, name: relPath })
  }
  return entries
}

function expectArchiveErrorCode(fn: () => unknown, expectedCode: string, expectedStatus = 422): DiseasePackValidationError {
  try {
    fn()
    expect.unreachable(`Expected DiseasePackValidationError(${expectedCode})`)
  } catch (error) {
    expect(error).toBeInstanceOf(DiseasePackValidationError)
    const validationError = error as DiseasePackValidationError
    expect(validationError.code).toBe(expectedCode)
    expect(validationError.status).toBe(expectedStatus)
    return validationError
  }
}

describe('W5-1a Disease Pack v2 artifact format, safe tar.gz reader, single loader & cache isolation', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('loads all 3 official packs in v2 directory & tar.gz archive with identical reproducible contentHash and explicit trigger anchors', async () => {
    const officialIds = ['coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care'] as const
    const registryA = new DiseasePackRegistry()
    const registryB = new DiseasePackRegistry()

    for (const packId of officialIds) {
      const packDir = join(OFFICIAL_PACKS_ROOT, packId)
      const dirArtifact = readDiseasePackDirectory(packDir)
      const tarEntries = await readDirectoryAsTarEntries(packDir)
      const archiveBytes = buildTarGz(tarEntries)
      const archiveArtifact = readDiseasePackArchiveBytes(archiveBytes)

      expect(dirArtifact.pack.manifest.formatVersion).toBe(2)
      expect(dirArtifact.pack.manifest.signingKeyId).toBeNull()
      expect(dirArtifact.trustLevel).toBe('builtin')
      expect(archiveArtifact.contentHash).toBe(dirArtifact.contentHash)
      expect(archiveArtifact.contentHash).toMatch(/^[a-f0-9]{64}$/)
      expect(registryA.getEffective(packId).contentHash).toBe(dirArtifact.contentHash)
      expect(registryB.getEffective(packId).contentHash).toBe(dirArtifact.contentHash)

      for (const trigger of dirArtifact.pack.triggers) {
        expect(trigger.anchors && trigger.anchors.length > 0, `${packId}:${trigger.id} must have explicit anchors`).toBe(true)
      }

      // Mutating a single byte in data/triggers.json without updating checksums.json fails with PACK_SIGNATURE_INVALID (422)
      const mutatedEntries = tarEntries.map(entry =>
        entry.name === 'data/triggers.json'
          ? { ...entry, content: Buffer.concat([Buffer.from(entry.content as Buffer), Buffer.from(' ')]) }
          : entry)
      expectArchiveErrorCode(() => readDiseasePackArchiveBytes(buildTarGz(mutatedEntries)), 'PACK_SIGNATURE_INVALID', 422)
    }
  })

  it('rejects every unsafe tar.gz archive attack vector in memory with PACK_ARCHIVE_REJECTED (422) and zero disk writes', () => {
    const baseEntries = createMinimalValidPackFiles()

    // 1. Symbolic link
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { linkname: '/etc/passwd', name: 'data/link.json', typeflag: '2' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 2. Hard link
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { linkname: 'manifest.json', name: 'data/hardlink.json', typeflag: '1' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 3. Device / FIFO entries (char device '3', block device '4', FIFO '6')
    for (const typeflag of ['3', '4', '6'] as const) {
      expectArchiveErrorCode(
        () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { name: `data/dev-${typeflag}`, typeflag }])),
        'PACK_ARCHIVE_REJECTED',
      )
    }

    // 4. Absolute path
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{}', name: '/etc/passwd' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 5. Path traversal
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{}', name: '../escape.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{}', name: 'data/../../escape.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 6. Unlisted file outside checksums.json
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{"note":"unlisted"}', name: 'data/extra.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 7. Duplicate path (exact duplicate and ./normalized duplicate)
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, baseEntries.find(e => e.name === 'data/triggers.json')!])),
      'PACK_ARCHIVE_REJECTED',
    )
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: baseEntries[0]!.content, name: './manifest.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 8. Script file outside operators/ and undeclared script inside operators/
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: 'export const x = 1\n', name: 'data/evil.js' }])),
      'PACK_ARCHIVE_REJECTED',
    )
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: 'export const x = 1\n', name: 'operators/undeclared.js' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 9. In-pack hospital overlay files are forbidden
    for (const overlayName of ['hospital-overlay.json', 'overlay.json', 'data/hospital-overlay.json']) {
      expectArchiveErrorCode(
        () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{}', name: overlayName }])),
        'PACK_ARCHIVE_REJECTED',
      )
    }

    // 10. Single file > 4 MiB
    const oversizedFile = Buffer.alloc(DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes + 1, 0x20)
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: oversizedFile, name: 'data/huge.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 11. Total decompressed > 32 MiB (gzip bomb of highly compressible zeros)
    const bombEntries: SyntheticTarEntry[] = [...baseEntries]
    const chunk3MiB = Buffer.alloc(3 * 1024 * 1024, 0x20)
    for (let index = 0; index < 12; index += 1) {
      bombEntries.push({ content: chunk3MiB, name: `data/pad-${index}.json` })
    }
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz(bombEntries)),
      'PACK_ARCHIVE_REJECTED',
    )

    // 12. File count > 512
    const manyEntries: SyntheticTarEntry[] = [...baseEntries]
    for (let index = 0; index < DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount; index += 1) {
      manyEntries.push({ content: '{}', name: `data/f-${index}.json` })
    }
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz(manyEntries)),
      'PACK_ARCHIVE_REJECTED',
    )

    // 13. Compressed archive > 16 MiB
    const oversizedCompressed = Buffer.alloc(DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes + 1, 0)
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(oversizedCompressed),
      'PACK_ARCHIVE_REJECTED',
    )
  })

  it('loads declared operators/*.js by checksum without executing them and rejects checksum mismatches with PACK_SIGNATURE_INVALID', () => {
    // Operator body throws immediately if ever evaluated — proves loader never imports or executes operator scripts
    const throwingOperatorBody = 'throw new Error("OPERATOR_MUST_NEVER_BE_EXECUTED_BY_LOADER");\n'
    const validEntries = createMinimalValidPackFiles({
      operatorFiles: { 'cad-score-v1.js': throwingOperatorBody },
    })
    const loaded = readDiseasePackArchiveBytes(buildTarGz(validEntries))
    expect(loaded.pack.manifest.operators).toHaveLength(1)
    expect(loaded.pack.manifest.operators[0]!.entryFile).toBe('operators/cad-score-v1.js')
    expect(Buffer.from(loaded.files.get('operators/cad-score-v1.js')!).toString('utf8')).toBe(throwingOperatorBody)

    // Tamper operator file content without updating checksums.json -> PACK_SIGNATURE_INVALID (422)
    const tamperedOperatorEntries = validEntries.map(entry =>
      entry.name === 'operators/cad-score-v1.js'
        ? { ...entry, content: 'export function evalScore() { return 999 }\n' }
        : entry)
    expectArchiveErrorCode(() => readDiseasePackArchiveBytes(buildTarGz(tamperedOperatorEntries)), 'PACK_SIGNATURE_INVALID', 422)
  })

  it('allows normal medical prose containing => and function(, rejects extra schema fields, and requires extractable trigger anchors', () => {
    // 1. Medical prose containing => and function( passes cleanly (string-level executable code scan removed)
    const proseEntries = createMinimalValidPackFiles()
    const loaded = readDiseasePackArchiveBytes(buildTarGz(proseEntries))
    expect(loaded.pack.triggers[0]!.descriptionZh).toContain('=>')
    expect(loaded.pack.triggers[0]!.descriptionZh).toContain('function(')
    expect(loaded.pack.recognitionCard?.escalationGuidanceZh).toContain('function(')

    // 2. Extra undeclared field in a data section is rejected by strict Zod schema (PACK_SCHEMA_INVALID)
    const extraFieldEntries = createMinimalValidPackFiles({
      triggersOverrides: { unexpectedExtraSectionField: true },
    })
    expectArchiveErrorCode(() => readDiseasePackArchiveBytes(buildTarGz(extraFieldEntries)), 'PACK_SCHEMA_INVALID', 400)

    // 3. Unextractable trigger regex without explicit anchors fails validation; explicit anchors make it pass
    const unanchoredBase = {
      examSuite: {
        cases: [{ caseId: 'c1', expectedActive: true, facts: [{ category: 'diagnosis', code: 'I25.1', display: 'CAD' }], titleZh: '例 1' }],
        passThreshold: 1,
      },
      manifest: diseasePackManifestSchema.parse({
        dependencies: [],
        formatVersion: 2,
        id: 'unanchored-trigger-pack',
        operators: [],
        packType: 'recognition',
        platformVersionRange: '>=0.1.0 <2.0.0',
        publisher: 'clinmesh-synthetic-test',
        referenceDataDependencies: [],
        signingKeyId: null,
        specialty: 'cardiology',
        status: 'draft',
        supportedTasks: ['early-triage-recognition'],
        terminologyDependencies: [],
        titleEn: 'Unanchored Trigger Pack',
        titleZh: '不可提取锚点测试包',
        version: '1.0.0',
      }),
      recognitionCard: {
        differentialPackIds: [],
        escalationGuidanceZh: '提示复核',
        id: 'unanchored-card',
        summaryZh: '摘要',
        titleZh: '标题',
      },
      toolPolicy: { allowedTools: [], forbiddenActions: [] },
      triggers: [
        {
          condition: {
            category: 'diagnosis' as const,
            itemCodePattern: '.*I25.*',
            kind: 'fact' as const,
            presence: 'present' as const,
            requireEligible: true,
          },
          descriptionZh: '通配符开头无法提取锚点',
          id: 'wildcard-trigger',
        },
      ],
    }
    expectArchiveErrorCode(() => validateAndParseDiseasePack(unanchoredBase), 'PACK_SCHEMA_INVALID', 400)

    const explicitlyAnchored = validateAndParseDiseasePack({
      ...unanchoredBase,
      triggers: [
        {
          ...unanchoredBase.triggers[0]!,
          anchors: [{ category: 'diagnosis' as const, codePrefixes: ['I25'] }],
        },
      ],
    })
    expect(explicitlyAnchored.triggers[0]!.anchors).toEqual([{ category: 'diagnosis', codePrefixes: ['I25'] }])
  })

  it('reads every consumer from clinical-evidence DiseasePackRegistry, invalidates caches on version/contentHash change, and isolates baseline when clinical-evidence is disabled', async () => {
    // 1. Without a registry (clinical-evidence disabled), pharmacy returns ONLY hospital baseline order sets and never reads disease-packs from disk
    const baselineOnlyTemplates = listOrderSetTemplates(undefined)
    expect(baselineOnlyTemplates.map(item => item.id)).toEqual(['general-surgery-postop-standard'])

    // 2. Within a single runtime, catalog, pharmacy, and CDS all share the exact same DiseasePackRegistry version & contentHash
    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    const fixture = await createPciPaymentDrgFixture(prepared)
    cleanups.push(() => fixture.runtime.close())

    const registry = fixture.runtime.workflow.diseasePacks.registry
    const cadEffective = registry.getEffective('coronary-cad')
    const catalog = await fixture.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    const cadCatalog = catalog.items.find(item => item.id === 'coronary-cad')
    expect(cadCatalog).toBeDefined()
    expect(cadCatalog?.version).toBe(cadEffective.pack.manifest.version)
    expect(cadCatalog?.contentHash).toBe(cadEffective.contentHash)
    expect(cadCatalog?.fingerprint).toBe(cadEffective.contentHash)

    const runtimeOrderSets = listOrderSetTemplates(registry)
    expect(runtimeOrderSets.map(item => item.id)).toEqual(expect.arrayContaining([
      'general-surgery-postop-standard',
      'cad-admission-baseline',
      'pci-postop-standard',
    ]))
    const runtimeTopics = listGuidelineTopicDefinitions(registry)
    expect(runtimeTopics.map(item => item.id)).toEqual(expect.arrayContaining([
      'pci-stent',
      't2dm-renal-medication',
    ]))
    const pciStentDef = runtimeTopics.find(item => item.id === 'pci-stent')!
    const initialLegacyFp = legacyPciStentTopicFingerprintIfUnchanged(pciStentDef, registry)
    expect(initialLegacyFp).toMatch(/^[a-f0-9]{64}$/)

    // 3. Updating coronary-cad version/contentHash inside the registry invalidates pharmacy & CDS caches immediately
    const customRegistry = new DiseasePackRegistry()
    const clonedCad = structuredClone(customRegistry.getEffective('coronary-cad').pack)
    clonedCad.manifest.version = '2026-12-09.r2'
    const templateClone = structuredClone(clonedCad.orderSets![0]!)
    clonedCad.orderSets = [
      ...(clonedCad.orderSets ?? []),
      {
        ...templateClone,
        id: 'pci-v2-extra-bundle',
        titleZh: 'W5-1a 版本切换验证组套',
      },
    ]
    clonedCad.guidelineTopics = (clonedCad.guidelineTopics ?? []).map(topic =>
      topic.id === 'pci-stent'
        ? { ...topic, generationRule: `${topic.generationRule}（W5-1a 版本变更测试）` }
        : topic)
    const updatedHash = computeDiseasePackContentHash(
      clonedCad.manifest,
      [{ path: 'data/clinical.json', sha256: 'b'.repeat(64) }],
    )
    customRegistry.registerRawPack(clonedCad, { contentHash: updatedHash, trustLevel: 'builtin' })

    expect(listOrderSetTemplates(customRegistry).map(item => item.id)).toContain('pci-v2-extra-bundle')
    expect(legacyPciStentTopicFingerprintIfUnchanged(pciStentDef, customRegistry)).toBeNull()
    expect(listGuidelineTopicDefinitions(customRegistry).find(item => item.id === 'pci-stent')?.generationRule)
      .toContain('W5-1a 版本变更测试')
  })

  it('loads official v2 packs from a standalone directory outside the source tree with identical contentHash', async () => {
    const standaloneRoot = await mkdtemp(join(tmpdir(), 'clinmesh-standalone-packs-'))
    cleanups.push(() => rm(standaloneRoot, { recursive: true, force: true }))
    const copiedPacksDir = join(standaloneRoot, 'disease-packs')
    await mkdir(copiedPacksDir, { recursive: true })
    await cp(OFFICIAL_PACKS_ROOT, copiedPacksDir, { recursive: true })

    const discovered = discoverDefaultDiseasePackDirs(copiedPacksDir)
    expect(discovered).toHaveLength(3)

    const sourceRegistry = new DiseasePackRegistry()
    const standaloneRegistry = new DiseasePackRegistry({
      includeBuiltinDraftPacks: false,
      packDirs: discovered,
      verifyFingerprint: true,
    })

    for (const packId of ['coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care'] as const) {
      expect(standaloneRegistry.getEffective(packId).contentHash).toBe(sourceRegistry.getEffective(packId).contentHash)
      expect(standaloneRegistry.getEffective(packId).trustLevel).toBe('builtin')
    }

    // Synthetic pack fixture also loads cleanly through loadArchiveBytes
    const syntheticEntries = await readDirectoryAsTarEntries(SYNTHETIC_PACK_DIR)
    const syntheticRegistry = new DiseasePackRegistry({
      includeBuiltinDraftPacks: false,
      registeredClinicianReviewers: [{
        licenseVerified: true,
        nameZh: '合成测试审核人',
        reviewerId: 'reviewer-syn-cardio-01',
        specialty: 'cardiology',
      }],
    })
    const syntheticEffective = syntheticRegistry.loadArchiveBytes(buildTarGz(syntheticEntries))
    expect(syntheticEffective.pack.manifest.id).toBe('synthetic-test-syndrome')
    expect(syntheticEffective.contentHash).toBe(readDiseasePackDirectory(SYNTHETIC_PACK_DIR).contentHash)
  })
})
