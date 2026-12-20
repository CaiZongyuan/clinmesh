import { installAndEnableFixturePack } from './fixtures/disease-pack-install.ts'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DISEASE_PACK_ARCHIVE_LIMITS,
  diseasePackCatalogListSchema,
  diseasePackManifestSchema,
  diseasePackRuntimeBundleSchema,
  diseasePackTaskFactsResponseSchema,
} from '@clinmesh/contracts/disease-pack'
import { guidelineTopicBundleSchema } from '@clinmesh/contracts/guideline-topics'
import {
  createPatientResponseSchema,
  doctorQueueSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { orderSetDraftBundleSchema, orderSetTemplateListSchema } from '@clinmesh/contracts/order-set-templates'
import {
  DiseasePackValidationError,
  resolveEffectivePackStatus,
  validateAndParseDiseasePack,
} from '@clinmesh/core/disease-pack'
import {
  DiseasePackRegistry,
  computeLegacyV1DiseasePackFingerprint,
  discoverDefaultDiseasePackDirs,
  readDiseasePackArchiveBytes,
  readDiseasePackArchiveFile,
  readDiseasePackDirectory,
} from '../src/modules/clinical-evidence/index.ts'
import { listOrderSetTemplates } from '../src/modules/pharmacy/index.ts'
import { adoptVisitPack, createPciPaymentDrgFixture, parsePciResponse, preparePciPaymentDrgFixture } from './fixtures/pci-payment-drg.ts'

const OFFICIAL_PACKS_ROOT = resolve(import.meta.dirname, '../disease-packs')
const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')

interface SyntheticTarEntry {
  content?: Buffer | string | undefined
  headerSizeOverride?: number | undefined
  linkname?: string | undefined
  name: string | Buffer
  typeflag?: string | undefined
}

function buildTarBuffer(
  entries: readonly SyntheticTarEntry[],
  options?: { trailingBytesAfterEof?: Buffer | undefined },
): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const content = entry.content === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content, 'utf8')
    const header = Buffer.alloc(512, 0)
    const typeflag = entry.typeflag ?? '0'
    if (Buffer.isBuffer(entry.name)) {
      entry.name.copy(header, 0, 0, Math.min(100, entry.name.length))
    } else {
      header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8')
    }
    const sizeToWrite = entry.headerSizeOverride ?? content.length
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${sizeToWrite.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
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
  if (options?.trailingBytesAfterEof !== undefined) {
    blocks.push(options.trailingBytesAfterEof)
  }
  return Buffer.concat(blocks)
}

function buildTarGz(
  entries: readonly SyntheticTarEntry[],
  options?: { trailingBytesAfterEof?: Buffer | undefined },
): Buffer {
  return gzipSync(buildTarBuffer(entries, options))
}

function formatPaxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  let len = Buffer.byteLength(body, 'utf8') + 1
  while (true) {
    const candidate = `${len}${body}`
    const actual = Buffer.byteLength(candidate, 'utf8')
    if (actual === len) return candidate
    len = actual
  }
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

async function rebuildDirectoryChecksums(packDir: string): Promise<void> {
  const checksumFiles: Array<{ path: string; sha256: string }> = []
  async function walk(absDir: string, relPrefix: string) {
    const children = (await readdir(absDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const child of children) {
      const absPath = join(absDir, child.name)
      const relPath = relPrefix === '' ? child.name : `${relPrefix}/${child.name}`
      if (child.isDirectory()) {
        await walk(absPath, relPath)
      } else if (relPath !== 'manifest.json' && relPath !== 'checksums.json' && relPath !== 'signature.json') {
        const bytes = await readFile(absPath)
        checksumFiles.push({
          path: relPath,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        })
      }
    }
  }
  await walk(packDir, '')
  checksumFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  await writeFile(
    join(packDir, 'checksums.json'),
    `${JSON.stringify({ files: checksumFiles }, null, 2)}\n`,
    'utf8',
  )
}

function createMinimalValidPackFiles(overrides?: {
  checksummedExtraFiles?: Record<string, Buffer | string>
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

  for (const [relPath, rawContent] of Object.entries(overrides?.checksummedExtraFiles ?? {})) {
    const buf = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent, 'utf8')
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

  it('loads all 3 official packs in v2 directory & tar.gz archive, verifies explicit source anchors, enforces builtin trust boundary, and catches post-warmup tampering', async () => {
    const officialIds = ['coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care'] as const
    const registryA = new DiseasePackRegistry()
    const registryB = new DiseasePackRegistry()

    for (const packId of officialIds) {
      const packDir = join(OFFICIAL_PACKS_ROOT, packId)

      // Read raw source data/triggers.json directly from disk to verify explicit anchors exist in source (not auto-derived)
      const rawTriggersSection = JSON.parse(
        await readFile(join(packDir, 'data', 'triggers.json'), 'utf8'),
      ) as { triggers: Array<{ id: string; anchors?: unknown[] }> }
      expect(rawTriggersSection.triggers.length).toBeGreaterThan(0)
      for (const rawTrigger of rawTriggersSection.triggers) {
        expect(
          Array.isArray(rawTrigger.anchors) && rawTrigger.anchors.length > 0,
          `${packId}:${rawTrigger.id} must declare explicit anchors in raw data/triggers.json`,
        ).toBe(true)
      }

      // Direct reader calls (untrusted directory/archive) MUST NEVER infer 'builtin' even when signingKeyId === null
      const dirArtifact = readDiseasePackDirectory(packDir)
      const tarEntries = await readDirectoryAsTarEntries(packDir)
      const archiveBytes = buildTarGz(tarEntries)
      const archiveArtifact = readDiseasePackArchiveBytes(archiveBytes)

      expect(dirArtifact.pack.manifest.formatVersion).toBe(2)
      expect(dirArtifact.pack.manifest.signingKeyId).toBeNull()
      expect(dirArtifact.trustLevel).toBe('dev-unsigned')
      expect(archiveArtifact.trustLevel).toBe('dev-unsigned')
      expect(archiveArtifact.contentHash).toBe(dirArtifact.contentHash)
      expect(archiveArtifact.contentHash).toMatch(/^[a-f0-9]{64}$/)

      // Only the server's trusted official discovery entry point grants 'builtin'
      expect(registryA.getEffective(packId).trustLevel).toBe('builtin')
      expect(registryA.getEffective(packId).contentHash).toBe(dirArtifact.contentHash)
      expect(registryB.getEffective(packId).contentHash).toBe(dirArtifact.contentHash)

      // Mutating a single byte in data/triggers.json without updating checksums.json fails with PACK_SIGNATURE_INVALID (422)
      const mutatedEntries = tarEntries.map(entry =>
        entry.name === 'data/triggers.json'
          ? { ...entry, content: Buffer.concat([Buffer.from(entry.content as Buffer), Buffer.from(' ')]) }
          : entry)
      expectArchiveErrorCode(() => readDiseasePackArchiveBytes(buildTarGz(mutatedEntries)), 'PACK_SIGNATURE_INVALID', 422)
    }

    // B2 regression: warm content-addressed cache on a valid directory, then tamper data/triggers.json
    // WITHOUT modifying manifest.json or checksums.json -> must still reject with PACK_SIGNATURE_INVALID (422)
    const mutablePackDir = await mkdtemp(join(tmpdir(), 'clinmesh-cache-tamper-'))
    cleanups.push(() => rm(mutablePackDir, { recursive: true, force: true }))
    await cp(join(OFFICIAL_PACKS_ROOT, 'familial-hypercholesterolemia'), mutablePackDir, { recursive: true })
    const warmRegistry = new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packDirs: [mutablePackDir] })
    expect(warmRegistry.getEffective('familial-hypercholesterolemia').trustLevel).toBe('dev-unsigned')

    const triggersPath = join(mutablePackDir, 'data', 'triggers.json')
    const originalTriggers = await readFile(triggersPath, 'utf8')
    await writeFile(triggersPath, `${originalTriggers} `, 'utf8')

    const err = expectArchiveErrorCode(
      () => new DiseasePackRegistry({ includeBuiltinDraftPacks: false, packDirs: [mutablePackDir] }),
      'PACK_SIGNATURE_INVALID',
      422,
    )
    expect(err.message).toContain('data/triggers.json')
  })

  it('rejects every unsafe tar.gz archive attack vector in memory with PACK_ARCHIVE_REJECTED (422) and zero disk writes', async () => {
    const baseEntries = createMinimalValidPackFiles()
    const scratchDir = await mkdtemp(join(tmpdir(), 'clinmesh-zero-disk-write-'))
    cleanups.push(() => rm(scratchDir, { recursive: true, force: true }))
    const beforeScratchListing = await readdir(scratchDir)

    // 1. Symbolic link (also verify via readDiseasePackArchiveFile that zero files are extracted into scratchDir)
    const symlinkArchive = buildTarGz([...baseEntries, { linkname: '/etc/passwd', name: 'data/link.json', typeflag: '2' }])
    const symlinkArchivePath = join(scratchDir, 'malicious-symlink.tar.gz')
    await writeFile(symlinkArchivePath, symlinkArchive)
    expectArchiveErrorCode(() => readDiseasePackArchiveFile(symlinkArchivePath), 'PACK_ARCHIVE_REJECTED')
    expect(await readdir(scratchDir)).toEqual(['malicious-symlink.tar.gz'])
    await rm(symlinkArchivePath)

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

    // 4. POSIX absolute path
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

    // 6. Non-POSIX Windows drive paths
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{}', name: 'C:/manifest.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{}', name: 'C:data/triggers.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 7. Invalid UTF-8 byte sequence in tar filename
    const invalidUtf8Err = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        ...baseEntries,
        { content: '{}', name: Buffer.from([0x64, 0x61, 0x74, 0x61, 0x2f, 0xff, 0xfe, 0x2e, 0x6a, 0x73, 0x6f, 0x6e]) },
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(invalidUtf8Err.message).toContain('UTF-8')

    // 8. Unlisted file outside checksums.json
    const unlistedErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{"note":"unlisted"}', name: 'data/extra.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(unlistedErr.message).toContain('文件校验清单之外')

    // 9. Duplicate file path (exact duplicate and ./normalized duplicate)
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, baseEntries.find(e => e.name === 'data/triggers.json')!])),
      'PACK_ARCHIVE_REJECTED',
    )
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: baseEntries[0]!.content, name: './manifest.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )

    // 10. Directory duplicate path & directory-vs-file name collisions
    const dupDirErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { name: 'data/', typeflag: '5' },
        { name: 'data/', typeflag: '5' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(dupDirErr.message).toContain('重复目录')

    const dirVsFileErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { name: 'data/', typeflag: '5' },
        { content: '{}', name: 'data', typeflag: '0' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(dirVsFileErr.message).toContain('目录与文件同名冲突')

    const implicitDirVsFileErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        ...baseEntries,
        { content: '{}', name: 'data', typeflag: '0' },
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(implicitDirVsFileErr.message).toContain('目录与文件同名冲突')

    // 11. Case-only path conflicts (data files and operator files)
    const caseDataErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        ...baseEntries,
        { content: '{}', name: 'data/Triggers.json' },
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(caseDataErr.message).toContain('大小写')

    const caseOpEntries = createMinimalValidPackFiles({
      operatorFiles: { 'calc.js': 'export const a = 1\n' },
    })
    const caseOpErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        ...caseOpEntries,
        { content: 'export const b = 2\n', name: 'operators/Calc.js' },
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(caseOpErr.message).toContain('大小写')

    // 12. Dedicated script-outside-operators/ fixture (registered in checksums.json so it hits the script rule directly)
    const checksummedScriptEntries = createMinimalValidPackFiles({
      checksummedExtraFiles: { 'data/evil.js': 'export const x = 1\n' },
    })
    const scriptErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz(checksummedScriptEntries)),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(scriptErr.message).toContain('脚本或可执行文件')

    // 13. Dedicated undeclared-operator fixture (registered in checksums.json so it hits the undeclared-operator rule directly)
    const undeclaredOpEntries = createMinimalValidPackFiles({
      checksummedExtraFiles: { 'operators/undeclared.js': 'export const x = 1\n' },
    })
    const undeclaredOpErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz(undeclaredOpEntries)),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(undeclaredOpErr.message).toContain('manifest.operators')

    // 14. In-pack hospital overlay files are forbidden
    for (const overlayName of ['hospital-overlay.json', 'overlay.json', 'data/hospital-overlay.json']) {
      expectArchiveErrorCode(
        () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: '{}', name: overlayName }])),
        'PACK_ARCHIVE_REJECTED',
      )
    }

    // 15. Single file > 4 MiB
    const oversizedFile = Buffer.alloc(DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes + 1, 0x20)
    const singleFileErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([...baseEntries, { content: oversizedFile, name: 'data/huge.json' }])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(singleFileErr.message).toContain('单文件')

    // 16. Dedicated cumulative 32 MiB tar payload fixture (9 x 3.6 MiB = 32.4 MiB < MAX_TAR_STREAM_BYTES so it hits tar totalFileBytes directly!)
    const cumulativeEntries: SyntheticTarEntry[] = [...baseEntries]
    const chunk3p6MiB = Buffer.alloc(Math.floor(3.6 * 1024 * 1024), 0x20)
    for (let index = 0; index < 9; index += 1) {
      cumulativeEntries.push({ content: chunk3p6MiB, name: `data/pad-${index}.json` })
    }
    const cumulativeErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz(cumulativeEntries)),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(cumulativeErr.message).toContain('归档解压后总大小超过上限')

    // 17. Dedicated gzip bomb (> MAX_TAR_STREAM_BYTES) hits gunzipSync limit directly
    const bombEntries: SyntheticTarEntry[] = [...baseEntries]
    const chunk3p5MiB = Buffer.alloc(Math.floor(3.5 * 1024 * 1024), 0x20)
    for (let index = 0; index < 12; index += 1) {
      bombEntries.push({ content: chunk3p5MiB, name: `data/bomb-${index}.json` })
    }
    const bombErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz(bombEntries)),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(bombErr.message).toContain('归档解压失败或超出解压体积上限')

    // 18. File count > 512
    const manyEntries: SyntheticTarEntry[] = [...baseEntries]
    for (let index = 0; index < DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount; index += 1) {
      manyEntries.push({ content: '{}', name: `data/f-${index}.json` })
    }
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz(manyEntries)),
      'PACK_ARCHIVE_REJECTED',
    )

    // 19. Compressed archive > 16 MiB
    const oversizedCompressed = Buffer.alloc(DISEASE_PACK_ARCHIVE_LIMITS.maxArchiveBytes + 1, 0)
    expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(oversizedCompressed),
      'PACK_ARCHIVE_REJECTED',
    )

    // 20. Non-zero trailing data after tar EOF zero blocks
    const trailingErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz(baseEntries, { trailingBytesAfterEof: Buffer.from('SMUGGLED_TAIL_DATA') })),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(trailingErr.message).toContain('尾随数据')

    // 21. PAX global extended header (typeflag = 'g') must fail closed
    const paxGlobalErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { content: formatPaxRecord('path', 'data/triggers.json'), name: 'pax_global_header', typeflag: 'g' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(paxGlobalErr.message).toContain('全局扩展头')

    // 22. PAX unsupported extension field (SCHILY.xattr.* and linkpath)
    const paxUnsupportedErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { content: formatPaxRecord('SCHILY.xattr.user.test', 'val'), name: 'PaxHeaders/manifest.json', typeflag: 'x' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(paxUnsupportedErr.message).toContain('不支持的字段')

    const paxLinkpathErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { content: formatPaxRecord('linkpath', '/etc/passwd'), name: 'PaxHeaders/manifest.json', typeflag: 'x' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(paxLinkpathErr.message).toContain('不支持的字段')

    // 23. PAX duplicate field, oversized field value (> 4096 bytes), and oversized header (> 64 KiB)
    const dupPaxErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { content: `${formatPaxRecord('mtime', '1700000000')}${formatPaxRecord('mtime', '1700000001')}`, name: 'PaxHeaders/dup', typeflag: 'x' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(dupPaxErr.message).toContain('重复字段')

    const longPaxValueErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { content: formatPaxRecord('path', `data/${'a'.repeat(4200)}.json`), name: 'PaxHeaders/long', typeflag: 'x' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(longPaxValueErr.message).toContain('字段值超出长度上限')

    const hugePaxHeaderErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { content: Buffer.alloc(65 * 1024, 0x20), name: 'PaxHeaders/huge', typeflag: 'x' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(hugePaxHeaderErr.message).toContain('超出单头上限')

    // 24. Chained PAX extension headers (x then x) & PAX non-zero size applied to directory entry (typeflag = '5')
    const chainedPaxErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { content: formatPaxRecord('size', '999999'), name: 'PaxHeaders/1', typeflag: 'x' },
        { content: formatPaxRecord('path', 'manifest.json'), name: 'PaxHeaders/2', typeflag: 'x' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(chainedPaxErr.message).toContain('连续叠加')

    const paxDirSizeErr = expectArchiveErrorCode(
      () => readDiseasePackArchiveBytes(buildTarGz([
        { content: formatPaxRecord('size', '128'), name: 'PaxHeaders/dir', typeflag: 'x' },
        { name: 'data/', typeflag: '5' },
        ...baseEntries,
      ])),
      'PACK_ARCHIVE_REJECTED',
    )
    expect(paxDirSizeErr.message).toContain('目录条目含非零数据体')

    // Verify scratch directory remained completely untouched across all rejected archive parses
    expect(await readdir(scratchDir)).toEqual(beforeScratchListing)
  })

  it('loads declared operators/*.js by checksum without executing them and rejects checksum mismatches with PACK_SIGNATURE_INVALID', () => {
    const throwingOperatorBody = 'throw new Error("OPERATOR_MUST_NEVER_BE_EXECUTED_BY_LOADER");\n'
    const validEntries = createMinimalValidPackFiles({
      operatorFiles: { 'cad-score-v1.js': throwingOperatorBody },
    })
    const loaded = readDiseasePackArchiveBytes(buildTarGz(validEntries))
    expect(loaded.trustLevel).toBe('dev-unsigned')
    expect(loaded.pack.manifest.operators).toHaveLength(1)
    expect(loaded.pack.manifest.operators[0]!.entryFile).toBe('operators/cad-score-v1.js')
    expect(Buffer.from(loaded.files.get('operators/cad-score-v1.js')!).toString('utf8')).toBe(throwingOperatorBody)

    const tamperedOperatorEntries = validEntries.map(entry =>
      entry.name === 'operators/cad-score-v1.js'
        ? { ...entry, content: 'export function evalScore() { return 999 }\n' }
        : entry)
    expectArchiveErrorCode(() => readDiseasePackArchiveBytes(buildTarGz(tamperedOperatorEntries)), 'PACK_SIGNATURE_INVALID', 422)
  })

  it('allows normal medical prose containing => and function(, rejects extra schema fields, and requires extractable trigger anchors', () => {
    const proseEntries = createMinimalValidPackFiles()
    const loaded = readDiseasePackArchiveBytes(buildTarGz(proseEntries))
    expect(loaded.pack.triggers[0]!.descriptionZh).toContain('=>')
    expect(loaded.pack.triggers[0]!.descriptionZh).toContain('function(')
    expect(loaded.pack.recognitionCard?.escalationGuidanceZh).toContain('function(')

    const extraFieldEntries = createMinimalValidPackFiles({
      triggersOverrides: { unexpectedExtraSectionField: true },
    })
    expectArchiveErrorCode(() => readDiseasePackArchiveBytes(buildTarGz(extraFieldEntries)), 'PACK_SCHEMA_INVALID', 400)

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
            itemCodePattern: '^I20|I21',
            kind: 'fact' as const,
            presence: 'present' as const,
            requireEligible: true,
          },
          descriptionZh: '顶层分支未全部带行首锚点',
          id: 'half-anchored-trigger',
        },
      ],
    }
    expectArchiveErrorCode(() => validateAndParseDiseasePack(unanchoredBase), 'PACK_SCHEMA_INVALID', 400)

    const explicitlyAnchored = validateAndParseDiseasePack({
      ...unanchoredBase,
      triggers: [
        {
          ...unanchoredBase.triggers[0]!,
          anchors: [{ category: 'diagnosis' as const, codePrefixes: ['I20', 'I21'] }],
        },
      ],
    })
    expect(explicitlyAnchored.triggers[0]!.anchors).toEqual([{ category: 'diagnosis', codePrefixes: ['I20', 'I21'] }])
  })

  it('serves a single updated v2 artifact consistently across pharmacy, CDS, catalog, and fact ledger on one runtime, and keeps baseline-only when clinical-evidence registry is absent', async () => {
    // 1. Without a registry (clinical-evidence disabled), pharmacy returns ONLY hospital baseline order sets
    expect(listOrderSetTemplates(undefined).map(item => item.id)).toEqual(['general-surgery-postop-standard'])

    // 2. Build a real modified v2 coronary-cad pack directory with observable differences across catalog, pharmacy, CDS, and fact ledger
    const modifiedCadDir = await mkdtemp(join(tmpdir(), 'clinmesh-v2-consistency-cad-'))
    cleanups.push(() => rm(modifiedCadDir, { recursive: true, force: true }))
    await cp(join(OFFICIAL_PACKS_ROOT, 'coronary-cad'), modifiedCadDir, { recursive: true })

    const manifestPath = join(modifiedCadDir, 'manifest.json')
    const manifestJson = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
    manifestJson.version = '2026-12-09.r2'
    await writeFile(manifestPath, `${JSON.stringify(manifestJson, null, 2)}\n`, 'utf8')

    const clinicalPath = join(modifiedCadDir, 'data', 'clinical.json')
    const clinicalJson = JSON.parse(await readFile(clinicalPath, 'utf8')) as {
      orderSets: Array<Record<string, unknown>>
    }
    const baseOrderSet = structuredClone(clinicalJson.orderSets[0]!)
    clinicalJson.orderSets.push({
      ...baseOrderSet,
      id: 'pci-v2-single-loader-bundle',
      scopes: ['outpatient', 'inpatient'],
      titleZh: 'W5-1a 单加载器跨入口一致性验证组套',
    })
    await writeFile(clinicalPath, `${JSON.stringify(clinicalJson, null, 2)}\n`, 'utf8')

    const knowledgePath = join(modifiedCadDir, 'data', 'knowledge.json')
    const knowledgeJson = JSON.parse(await readFile(knowledgePath, 'utf8')) as {
      guidelineTopics: Array<Record<string, unknown>>
    }
    knowledgeJson.guidelineTopics = knowledgeJson.guidelineTopics.map(topic =>
      topic.id === 'pci-stent'
        ? {
            ...topic,
            generationRule: `${String(topic.generationRule)}（W5-1a-SINGLE-LOADER-V2）`,
            version: '2026-12-09.r2',
          }
        : topic)
    await writeFile(knowledgePath, `${JSON.stringify(knowledgeJson, null, 2)}\n`, 'utf8')

    const readinessPath = join(modifiedCadDir, 'data', 'readiness.json')
    const readinessJson = JSON.parse(await readFile(readinessPath, 'utf8')) as {
      readinessTasks: Array<{ taskId: string; secondaryItems: Array<Record<string, unknown>> }>
    }
    const targetTask = readinessJson.readinessTasks.find(t => t.taskId === 'pci-preop-guideline-advice')!
    targetTask.secondaryItems.push({
      category: 'laboratory',
      itemCode: '2093-3',
      labelZh: '总胆固醇（W5-1a 总账任务字段校验）',
    })
    await writeFile(readinessPath, `${JSON.stringify(readinessJson, null, 2)}\n`, 'utf8')
    await rebuildDirectoryChecksums(modifiedCadDir)
    const expectedArtifact = readDiseasePackDirectory(modifiedCadDir)

    // 3. Boot ONE real runtime with the modified v2 pack directory overriding coronary-cad
    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    prepared.options.diseasePackDirs = [modifiedCadDir]
    prepared.options.skipStartupExamVerification = true
    const fixture = await createPciPaymentDrgFixture(prepared)
    cleanups.push(() => fixture.runtime.close())
    await installAndEnableFixturePack(fixture.runtime, await fixture.login('admin'), expectedArtifact, 1)

    // Entrypoint 1: Catalog HTTP
    const catalog = await fixture.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    const cadCatalog = catalog.items.find(item => item.id === 'coronary-cad')
    expect(cadCatalog).toBeDefined()
    expect(cadCatalog?.version).toBe('2026-12-09.r2')
    expect(cadCatalog?.contentHash).toBe(expectedArtifact.contentHash)
    expect(cadCatalog?.fingerprint).toBe(expectedArtifact.contentHash)

    // Entrypoint 2: Pharmacy HTTP (catalog order-set-templates)
    const pharmacyCatalog = await fixture.read('doctor', '/api/his/v1/catalogs/order-set-templates', orderSetTemplateListSchema)
    expect(pharmacyCatalog.items.some(t => t.id === 'pci-v2-single-loader-bundle')).toBe(true)

    // Create one real outpatient visit with I25.103 diagnosis to verify Pharmacy drafts, CDS guideline topics, and Fact Ledger on the SAME runtime
    const patient = (await parsePciResponse(
      createPatientResponseSchema,
      await fixture.request('registrar', '/api/his/v1/patients', {
        birthDate: '1965-04-12',
        gender: 'male',
        identifier: `SYN-W5-1A-${randomUUID()}`,
        name: '单加载器一致性验证',
      }, randomUUID(), {}),
    )).data.patient
    const regCatalog = await fixture.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema)
    const registered = (await parsePciResponse(
      registrationResponseSchema,
      await fixture.request('registrar', '/api/his/v1/registrations/actions/register', {
        departmentId: regCatalog.departments[0]!.id,
        locationId: regCatalog.locations[0]!.id,
        patientId: patient.id,
        visitDate: regCatalog.virtualDate,
        visitTypeId: regCatalog.visitTypes[0]!.id,
      }, randomUUID(), {
        [`Patient/${patient.id}`]: patient.versionId,
      }),
    )).data
    const triaged = await parsePciResponse(
      triageResponseSchema,
      await fixture.request('triage', `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
        acuityCode: 'level-2',
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 128 },
        chiefComplaint: '劳力性胸闷复诊',
        heightCm: 170,
        oxygenSaturationPct: 98,
        pulseBpm: 72,
        respirationBpm: 16,
        temperatureC: 36.6,
        weightKg: 70,
      }, randomUUID(), {
        [`Encounter/${registered.encounterId}`]: '1',
        [`Task/${registered.queueTaskId}`]: '1',
      }),
    )
    await parsePciResponse(
      startVisitResponseSchema,
      await fixture.request('doctor', `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`, {}, randomUUID(), {
        [`Encounter/${registered.encounterId}`]: triaged.data.encounterVersion,
        [`Task/${triaged.data.doctorTaskId}`]: '1',
      }),
    )
    const queue = await fixture.read('doctor', '/api/his/v1/doctor/queue', doctorQueueSchema)
    const queueItem = queue.items.find(row => row.encounterId === registered.encounterId)!
    const reg = { caseId: queueItem.caseId }
    const scopeRow = fixture.runtime.database.driver.prepare(
      `SELECT workspace_id, epoch FROM scenario_run WHERE status = 'active' LIMIT 1`,
    ).get() as { epoch: string; workspace_id: string }
    fixture.runtime.fhir.create(
      {
        epoch: scopeRow.epoch,
        workspaceId: scopeRow.workspace_id,
      },
      {
        clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
        code: { coding: [{ code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', system: 'http://hl7.org/fhir/sid/icd-10' }] },
        encounter: { reference: `Encounter/${registered.encounterId}` },
        id: `cond-w5-1a-${randomUUID()}`,
        recordedDate: `${regCatalog.virtualDate}T08:00:00+08:00`,
        resourceType: 'Condition',
        subject: { reference: `Patient/${patient.id}` },
        verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
      },
    )

    await adoptVisitPack(fixture, `/api/his/v1/outpatient/cases/${reg.caseId}`, 'coronary-cad')
    // Entrypoint 2b: Pharmacy outpatient order-set-drafts HTTP reflects updated pack version
    const pharmacyDrafts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${reg.caseId}/order-set-drafts`,
      orderSetDraftBundleSchema,
    )
    expect(pharmacyDrafts.packId).toBe('coronary-cad')
    expect(pharmacyDrafts.packVersion).toBe('2026-12-09.r2')

    // Entrypoint 3: CDS HTTP (outpatient guideline-topics) reflects updated pci-stent topic version & packVersion
    const cdsTopics = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${reg.caseId}/guideline-topics?topicId=pci-stent`,
      guidelineTopicBundleSchema,
    )
    expect(cdsTopics.packId).toBe('coronary-cad')
    expect(cdsTopics.packVersion).toBe('2026-12-09.r2')
    expect(cdsTopics.items).toHaveLength(1)
    expect(cdsTopics.items[0]?.topic.version).toBe('2026-12-09.r2')

    // Entrypoint 4: Disease-pack runtime + Clinical Fact Ledger task view HTTP
    const runtimePacks = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${reg.caseId}/disease-packs`,
      diseasePackRuntimeBundleSchema,
    )
    expect(runtimePacks.packs.find(p => p.packId === 'coronary-cad')?.version).toBe('2026-12-09.r2')

    const taskFacts = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${reg.caseId}/disease-packs/coronary-cad/tasks/pci-preop-guideline-advice/facts`,
      diseasePackTaskFactsResponseSchema,
    )
    expect(taskFacts.declaredItemCodes).toContain('2093-3')
    expect(taskFacts.ledger.facts.length).toBeGreaterThanOrEqual(0)
  })

  it('preserves artifact identity on packDir-less activation across restart, restores provably identical v1 approvals, and keeps manifest/contentHash immutable on status projection', async () => {
    // 1. Prepare a clean draft copy of synthetic-test-syndrome-pack
    const draftPackDir = await mkdtemp(join(tmpdir(), 'clinmesh-b1-draft-pack-'))
    cleanups.push(() => rm(draftPackDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, draftPackDir, { recursive: true })
    const draftManifestPath = join(draftPackDir, 'manifest.json')
    const draftManifest = JSON.parse(await readFile(draftManifestPath, 'utf8')) as Record<string, unknown>
    draftManifest.status = 'draft'
    await writeFile(draftManifestPath, `${JSON.stringify(draftManifest, null, 2)}\n`, 'utf8')
    await rebuildDirectoryChecksums(draftPackDir)
    const draftArtifact = readDiseasePackDirectory(draftPackDir)

    // 2. Boot runtime #1 with draftPackDir in diseasePackDirs and activate WITHOUT passing packDir
    const prepared1 = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared1.directory, { recursive: true, force: true }))
    const reviewers = [{
      licenseVerified: true as const,
      nameZh: '合成测试审核人',
      reviewerId: 'reviewer-syn-cardio-01',
      specialty: 'cardiology',
    }]
    prepared1.options.diseasePackDirs = [draftPackDir]
    prepared1.options.registeredClinicianReviewers = reviewers
    const fixture1 = await createPciPaymentDrgFixture(prepared1)

    const beforeActivate = fixture1.runtime.workflow.diseasePacks.registry.getEffective('synthetic-test-syndrome')
    expect(resolveEffectivePackStatus(beforeActivate)).toBe('draft')
    expect(beforeActivate.contentHash).toBe(draftArtifact.contentHash)

    const adminCookie = await fixture1.login('admin')
    const { enabled } = await installAndEnableFixturePack(fixture1.runtime, adminCookie, draftArtifact)
    expect(enabled.enablement.status).toBe('enabled')
    const adminActor = (await fixture1.runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))).actor

    // B3: Artifact manifest.status and contentHash remain immutable; runtime status is projected separately
    const afterActivate = fixture1.runtime.workflow.diseasePacks.registryForContext(adminActor).getEffective('synthetic-test-syndrome')
    expect(resolveEffectivePackStatus(afterActivate)).toBe('active')
    expect(afterActivate.pack.manifest.status).toBe('draft')
    expect(afterActivate.contentHash).toBe(draftArtifact.contentHash)

    // B1: Persisted source_fingerprint MUST equal the real artifact contentHash (not a synthetic hash)
    const persistedRow = fixture1.runtime.database.driver.prepare(
      `SELECT v.pack_id, v.pack_version, v.content_hash AS source_fingerprint FROM disease_pack_version v JOIN disease_pack_enablement e ON e.workspace_id=v.workspace_id AND e.pack_id=v.pack_id AND e.pack_version=v.pack_version WHERE v.pack_id = 'synthetic-test-syndrome'`,
    ).get() as { pack_id: string; pack_version: string; source_fingerprint: string } | undefined
    expect(persistedRow).toBeDefined()
    expect(persistedRow?.source_fingerprint).toBe(draftArtifact.contentHash)

    // B3: Demotion also keeps manifest.status and contentHash immutable
    const cadBeforeDemote = fixture1.runtime.workflow.diseasePacks.registry.getEffective('coronary-cad')
    const cadDemoted = fixture1.runtime.workflow.diseasePacks.registry.demotePackToDraft('coronary-cad', ['测试启动降级'])
    expect(resolveEffectivePackStatus(cadDemoted)).toBe('draft')
    expect(cadDemoted.pack.manifest.status).toBe('active')
    expect(cadDemoted.contentHash).toBe(cadBeforeDemote.contentHash)

    await fixture1.runtime.close()

    // 3. Reboot runtime #2 on the SAME SQLite database -> approved pack MUST restore to active!
    const fixture2 = await createPciPaymentDrgFixture(prepared1)
    const restoredV2 = fixture2.runtime.workflow.diseasePacks.registryForContext(adminActor).getEffective('synthetic-test-syndrome')
    expect(resolveEffectivePackStatus(restoredV2)).toBe('active')
    expect(restoredV2.pack.manifest.status).toBe('draft')
    expect(restoredV2.contentHash).toBe(draftArtifact.contentHash)

    // 4. B1 v1 historical approval restart: rewrite persisted source_fingerprint to the exact legacy v1 canonical hash
    const legacyV1Hash = computeLegacyV1DiseasePackFingerprint(draftArtifact.pack)
    expect(legacyV1Hash).toMatch(/^[a-f0-9]{64}$/)
    expect(legacyV1Hash).not.toBe(draftArtifact.contentHash)
    fixture2.runtime.database.driver.exec(await readFile(new URL('../drizzle/0131_disease-pack-activation.sql', import.meta.url), 'utf8'))
    fixture2.runtime.database.driver.prepare('INSERT INTO disease_pack_registry_activation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      adminActor.workspaceId, adminActor.epoch, draftArtifact.manifest.id, draftArtifact.manifest.version, legacyV1Hash, draftPackDir, adminActor.actorId, enabled.enablement.enabledAt, '可核验的 v1 批准',
    )
    fixture2.runtime.database.driver.prepare('DELETE FROM runtime_metadata WHERE key=?').run('clinical-evidence.pack-activation-conversion.v1')
    await fixture2.runtime.close()

    // Reboot runtime #3 with identical pack content -> provably equivalent v1 approval restores cleanly!
    const fixture3 = await createPciPaymentDrgFixture(prepared1)
    const restoredV1 = fixture3.runtime.workflow.diseasePacks.registryForContext(adminActor).getEffective('synthetic-test-syndrome')
    expect(resolveEffectivePackStatus(restoredV1)).toBe('active')
    await fixture3.runtime.close()

    // 5. Modify clinical content in draftPackDir (valid v2 checksums, same version) -> legacy v1 approval MUST FAIL CLOSED!
    const stagesPath = join(draftPackDir, 'data', 'stages.json')
    const stagesJson = JSON.parse(await readFile(stagesPath, 'utf8')) as { stages: Array<Record<string, unknown>> }
    stagesJson.stages[0]!.titleZh = '临床内容已变更-不得沿用旧v1审批'
    await writeFile(stagesPath, `${JSON.stringify(stagesJson, null, 2)}\n`, 'utf8')
    await rebuildDirectoryChecksums(draftPackDir)

    await expect(createPciPaymentDrgFixture(prepared1)).rejects.toMatchObject({ code: 'PACK_VERSION_CONTENT_CONFLICT' })
  }, 60_000)

  it('loads official v2 packs from a standalone source-tree-free dist directory with builtin trust and identical contentHash', async () => {
    const standaloneRoot = await mkdtemp(join(tmpdir(), 'clinmesh-standalone-packs-'))
    cleanups.push(() => rm(standaloneRoot, { recursive: true, force: true }))
    const standaloneDistDir = join(standaloneRoot, 'dist')
    const copiedPacksDir = join(standaloneDistDir, 'disease-packs')
    await mkdir(copiedPacksDir, { recursive: true })
    await cp(OFFICIAL_PACKS_ROOT, copiedPacksDir, { recursive: true })

    const discovered = discoverDefaultDiseasePackDirs(standaloneDistDir)
    expect(discovered).toHaveLength(3)

    const sourceRegistry = new DiseasePackRegistry()
    const standaloneRegistry = new DiseasePackRegistry({
      builtinPacksModuleDir: standaloneDistDir,
    })

    for (const packId of ['coronary-cad', 'familial-hypercholesterolemia', 't2dm-renal-care'] as const) {
      expect(standaloneRegistry.getEffective(packId).contentHash).toBe(sourceRegistry.getEffective(packId).contentHash)
      expect(standaloneRegistry.getEffective(packId).trustLevel).toBe('builtin')
    }

    // Synthetic pack fixture also loads cleanly through loadArchiveBytes as dev-unsigned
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
    expect(syntheticEffective.trustLevel).toBe('dev-unsigned')
    expect(syntheticEffective.contentHash).toBe(readDiseasePackDirectory(SYNTHETIC_PACK_DIR).contentHash)
  })
})
