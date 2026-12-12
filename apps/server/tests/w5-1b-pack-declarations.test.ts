import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  diseasePackChecksumsSchema,
  diseasePackDeclarationSchema,
  type DiseasePackDeclaration,
} from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError } from '@clinmesh/core/disease-pack'
import { canonicalStateHash, type ClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import { ModuleHost, WorkspaceRepository, type ModuleDefinition } from '../src/kernel/index.ts'
import {
  DISEASE_PACK_DECLARATION_READ_PORT,
  DiseasePackRegistry,
  computeLegacyV1DiseasePackFingerprint,
  createClinicalEvidenceModule,
  createDiseasePackDeclarationReadPort,
  createUnconnectedExternalEvidenceSourceProvider,
  readDiseasePackDirectory,
  type ClinicalEvidencePort,
  type DiseasePackDeclarationReadPort,
} from '../src/modules/clinical-evidence/index.ts'
import {
  CONCEPT_MAPPING_PORT,
  HOSPITAL_CATALOG_PORT,
  type HospitalCatalogPort,
} from '../src/modules/hospital-catalog/index.ts'
import { IDENTITY_PORT, type IdentityPort } from '../src/modules/identity/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const OFFICIAL_PACKS_ROOT = resolve(import.meta.dirname, '../disease-packs')
const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')
const SYNTHETIC_PACK_CONTENT_HASH = '9deb4e9c423b4304254b528ae469f71b466b4c6267c76acf0dc185b186f25c0d'

async function syncDirectoryChecksums(packDir: string) {
  const dataDir = join(packDir, 'data')
  const names = (await readdir(dataDir)).sort((a, b) => a.localeCompare(b))
  const files = await Promise.all(names.map(async (name) => ({
    path: `data/${name}`,
    sha256: createHash('sha256').update(await readFile(join(dataDir, name))).digest('hex'),
  })))
  const existing = diseasePackChecksumsSchema.parse(JSON.parse(await readFile(join(packDir, 'checksums.json'), 'utf8')))
  files.push(...await Promise.all(existing.files.filter(file => file.path.startsWith('operators/')).map(async file => ({
    path: file.path, sha256: createHash('sha256').update(await readFile(join(packDir, file.path))).digest('hex'),
  }))))
  await writeFile(join(packDir, 'checksums.json'), `${JSON.stringify({ files }, null, 2)}\n`, 'utf8')
}

function readAllSqliteTablesHash(database: ClinMeshDatabase): string {
  const tables = (database.driver.prepare(`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all() as Array<{ name: string }>).map(row => row.name)

  const snapshot: Record<string, unknown[]> = {}
  for (const table of tables) {
    const quoted = `"${table.replaceAll('"', '""')}"`
    snapshot[table] = database.driver.prepare(`SELECT * FROM ${quoted}`).all()
  }
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
}

function readSqliteTotalChanges(database: ClinMeshDatabase): number {
  const row = database.driver.prepare('SELECT total_changes() AS count').get() as { count: number }
  return row.count
}

function expectPackSchemaInvalid(fn: () => unknown, expectedSubstrings: readonly string[]): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(DiseasePackValidationError)
  const validationError = caught as DiseasePackValidationError
  expect(validationError.code).toBe('PACK_SCHEMA_INVALID')
  for (const fragment of expectedSubstrings) {
    expect(validationError.message).toContain(fragment)
  }
}

describe('W5-1b Disease Pack Declarations & Read Port', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime(extraOptions?: {
    readonly databasePath?: string
    readonly diseasePackDirs?: readonly string[]
    readonly registeredClinicianReviewers?: ReadonlyArray<{
      readonly licenseVerified: true
      readonly nameZh: string
      readonly reviewerId: string
      readonly specialty: string
    }>
  }) {
    let databasePath = extraOptions?.databasePath
    if (databasePath === undefined) {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-'))
      cleanups.push(() => rm(directory, { recursive: true, force: true }))
      databasePath = join(directory, 'clinmesh.sqlite')
    }
    const origin = 'http://localhost'
    const runtime = await createClinMeshRuntime({
      authBaseUrl: origin,
      authSecret: randomUUID() + randomUUID(),
      chatCompletionsProvider: {
        completeJson: async () => {
          throw new Error('W5-1b declaration read port must never invoke a model')
        },
      },
      cursorSecret: randomUUID() + randomUUID(),
      databasePath,
      demoPassword: randomUUID(),
      migrationMode: 'apply',
      skipStartupExamVerification: true,
      trustedOrigins: [origin],
      ...(extraOptions?.diseasePackDirs === undefined ? {} : { diseasePackDirs: extraOptions.diseasePackDirs }),
      ...(extraOptions?.registeredClinicianReviewers === undefined
        ? {}
        : { registeredClinicianReviewers: extraOptions.registeredClinicianReviewers }),
    })
    cleanups.push(() => runtime.close())
    return runtime
  }

  async function cloneOfficialPackAsDraft(sourcePackId: string, newPackId: string) {
    const tmpDir = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-draft-'))
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
    const targetDir = join(tmpDir, newPackId)
    await cp(join(OFFICIAL_PACKS_ROOT, sourcePackId), targetDir, { recursive: true })
    const manifestPath = join(targetDir, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
    manifest.id = newPackId
    manifest.status = 'draft'
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

    const vocabPath = join(targetDir, 'data/vocabulary.json')
    const vocabJson = JSON.parse(await readFile(vocabPath, 'utf8')) as {
      conceptVocabulary: { nodes: Array<{ packId?: string }> }
    }
    for (const node of vocabJson.conceptVocabulary.nodes) {
      if (node.packId !== undefined) node.packId = newPackId
    }
    await writeFile(vocabPath, `${JSON.stringify(vocabJson, null, 2)}\n`, 'utf8')

    await syncDirectoryChecksums(targetDir)
    return targetDir
  }

  it('exposes DiseasePackDeclarationReadPort via clinical-evidence ModuleHost token, serves official packs, enforces deep immutability, and executes zero SQLite writes', async () => {
    const draftPackDir = await cloneOfficialPackAsDraft('familial-hypercholesterolemia', 'draft-lipid-pack')
    const runtime = await bootRuntime({
      diseasePackDirs: [draftPackDir],
    })

    const port: DiseasePackDeclarationReadPort = runtime.moduleHost.ports.resolve(
      DISEASE_PACK_DECLARATION_READ_PORT,
    )
    expect(port).toBe(runtime.clinicalEvidence.packDeclarations)

    const canonicalHashBefore = canonicalStateHash(runtime.database)
    const allTablesHashBefore = readAllSqliteTablesHash(runtime.database)
    const totalChangesBefore = readSqliteTotalChanges(runtime.database)
    const context = new WorkspaceRepository(runtime.database).listActiveWorkspaceEpochs()[0]!

    // 1. listEnabledDeclarations returns only active packs (excludes draft-lipid-pack)
    const hospitalEnabled = port.listEnabledDeclarations(context, { kind: 'hospital' })
    const deptEnabled = port.listEnabledDeclarations(context, { departmentCode: 'CARD', kind: 'department' })
    const enabledIds = hospitalEnabled.map(item => item.manifest.id)
    expect(enabledIds).toEqual([
      'coronary-cad',
      'familial-hypercholesterolemia',
      't2dm-renal-care',
    ])
    expect(deptEnabled.map(item => item.manifest.id)).toEqual(enabledIds)
    for (const item of hospitalEnabled) {
      expect(() => diseasePackDeclarationSchema.parse(item)).not.toThrow()
    }

    // 2. getDeclaration returns full declaration for known (packId, version) and undefined for missing version/pack
    const cadVersion = hospitalEnabled.find(item => item.manifest.id === 'coronary-cad')!.manifest.version
    const cadDecl = port.getDeclaration('coronary-cad', cadVersion)
    expect(cadDecl).toBeDefined()
    expect(cadDecl!.manifest.id).toBe('coronary-cad')
    expect(cadDecl!.manifest.version).toBe(cadVersion)
    expect(port.getDeclaration('coronary-cad', '0.0.0-nonexistent')).toBeUndefined()
    expect(port.getDeclaration('nonexistent-pack', cadVersion)).toBeUndefined()

    const draftPack = runtime.diseasePacks.registry.getEffective('draft-lipid-pack')
    const draftDecl = port.getDeclaration('draft-lipid-pack', draftPack.pack.manifest.version)
    expect(draftDecl).toBeDefined()
    expect(draftDecl!.manifest.status).toBe('draft')

    // 3. Official pack declarations content assertions
    const t2dmDecl = hospitalEnabled.find(item => item.manifest.id === 't2dm-renal-care')!
    const fhDecl = hospitalEnabled.find(item => item.manifest.id === 'familial-hypercholesterolemia')!

    // CAD T+7 / T+14 / T+30 with split minor bleeding, discontinuation intent, and major red flags
    const cadProtocol = cadDecl!.followUpProtocols[0]!
    expect(cadProtocol.candidateTimepoints.map(tp => tp.offsetDays)).toEqual(expect.arrayContaining([7, 14, 30]))
    expect(cadProtocol.abnormalityRules.find(r => r.id === 'cad-fu-major-bleeding')?.severity).toBe('urgent-red-flag')
    expect(cadProtocol.abnormalityRules.find(r => r.id === 'cad-fu-minor-bleeding')?.severity).toBe('same-day-manual')
    const discontRule = cadProtocol.abnormalityRules.find(r => r.id === 'cad-fu-antiplatelet-discontinuation-inquiry')
    expect(discontRule?.operator).toBe('discontinuation-inquiry')
    expect(discontRule?.severity).toBe('same-day-manual')

    // T2DM T+7 / T+14 / T+30 with explicit derivedInput for eGFR and only anchor-backed numeric target (eGFR >= 30)
    const t2dmProtocol = t2dmDecl.followUpProtocols[0]!
    expect(t2dmProtocol.candidateTimepoints.map(tp => tp.offsetDays)).toEqual(expect.arrayContaining([7, 14, 30]))
    expect(t2dmProtocol.derivedInputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'derived-egfr-from-creatinine',
          operatorId: 'ckd-epi-2021',
          outputConceptCode: 'ckd-epi-2021-egfr',
          sourceCollectionConceptCodes: ['2160-0'],
        }),
      ]),
    )
    expect(t2dmDecl.safetyDeclarations).toHaveLength(1)
    expect(t2dmDecl.safetyDeclarations[0]).toMatchObject({
      id: 't2dm-target-metformin-egfr-floor',
      kind: 'numeric-target',
      targetValue: 30,
    })

    // CAD safety declarations carry numeric targets only in phase 1
    expect(cadDecl!.safetyDeclarations.length).toBeGreaterThan(0)
    expect(cadDecl!.safetyDeclarations.every(item => item.kind === 'numeric-target')).toBe(true)

    // FH recognition pack has applicability & pre-visit questions, no fabricated relations or exclusive slots
    expect(fhDecl.preVisitQuestions.length).toBeGreaterThan(0)
    expect(fhDecl.manifest.relations).toEqual([])
    expect(fhDecl.manifest.exclusiveSlots).toEqual([])
    expect(fhDecl.manifest.applicability.departmentCodes.length).toBeGreaterThan(0)

    // 4. findTriggerCandidates: deterministic synonym & concept matching without LLM calls
    const byChestPainText = port.findTriggerCandidates({
      chiefComplaintText: '突发胸痛伴胸闷 2 小时',
      context,
      scope: { kind: 'hospital' },
    })
    expect(byChestPainText.map(item => item.packId)).toEqual(['coronary-cad'])
    expect(byChestPainText[0]!.matchedTriggerIds).toEqual(['acute-chest-pain-workup'])

    const byChestPainConcept = port.findTriggerCandidates({
      conceptCodes: ['R07.4'],
      context,
      scope: { departmentCode: 'CARD', kind: 'department' },
    })
    expect(byChestPainConcept.map(item => item.packId)).toEqual(['coronary-cad'])
    expect(byChestPainConcept[0]!.matchedTriggerIds).toEqual(['acute-chest-pain-workup'])

    const byT2dmText = port.findTriggerCandidates({
      chiefComplaintText: '近期血糖升高伴口干多饮 1 周',
      context,
      scope: { kind: 'hospital' },
    })
    expect(byT2dmText.some(item => item.packId === 't2dm-renal-care')).toBe(true)

    const byFhCode = port.findTriggerCandidates({
      conceptCodes: ['E78.01'],
      context,
      scope: { kind: 'hospital' },
    })
    expect(byFhCode.map(item => item.packId)).toEqual(['familial-hypercholesterolemia'])

    expect(port.findTriggerCandidates({
      chiefComplaintText: '左踝关节扭伤肿痛 1 天',
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])

    expect(port.findTriggerCandidates({
      conceptCodes: ['S93.4'],
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])

    // 5. Deep immutability: mutating nested objects & arrays throws TypeError and never affects subsequent reads
    const assertDeepMutationRejected = (snapshot: DiseasePackDeclaration) => {
      expect(() => {
        ;(snapshot.manifest as { titleZh: string }).titleZh = 'MUTATED'
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.manifest.applicability.departmentCodes as string[]).push('HACK')
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.manifest.applicability.autoActivateOn.confirmedDiagnosisCodePrefixes as string[]).push('Z99')
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.preVisitQuestions[0]!.quickOptions[0] as { labelZh: string }).labelZh = 'MUTATED'
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.followUpProtocols[0]!.candidateTimepoints[0]!.collectionItems[0] as { labelZh: string }).labelZh = 'MUTATED'
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.followUpProtocols[0]!.abnormalityRules[0] as { rationaleZh: string }).rationaleZh = 'MUTATED'
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.safetyDeclarations[0]!.anchor as { quoteFragment: string }).quoteFragment = 'MUTATED'
      }).toThrow(TypeError)
      expect(() => {
        ;(snapshot.safetyDeclarations[0]!.applicabilityCondition as { kind: string }).kind = 'not'
      }).toThrow(TypeError)
    }
    assertDeepMutationRejected(cadDecl!)

    const reread = port.getDeclaration('coronary-cad', cadVersion)!
    expect(reread.manifest.titleZh).toBe(cadDecl!.manifest.titleZh)
    expect(reread.preVisitQuestions[0]!.quickOptions[0]!.labelZh).toBe(cadDecl!.preVisitQuestions[0]!.quickOptions[0]!.labelZh)
    expect(reread.followUpProtocols[0]!.candidateTimepoints[0]!.collectionItems[0]!.labelZh).toBe(
      cadDecl!.followUpProtocols[0]!.candidateTimepoints[0]!.collectionItems[0]!.labelZh,
    )

    // 6. Zero SQLite writes across ALL tables (including non-authoritative tables and write-then-revert via total_changes())
    expect(readSqliteTotalChanges(runtime.database)).toBe(totalChangesBefore)
    expect(readAllSqliteTablesHash(runtime.database)).toBe(allTablesHashBefore)
    expect(canonicalStateHash(runtime.database)).toBe(canonicalHashBefore)
  })

  it('preserves exact contentHash for v2 artifacts without optional manifest declarations, restores persisted approvals across restart, and disables v1 fingerprint fallback when new manifest fields are added', async () => {
    // 1. Parsing must not inject optional manifest defaults into the pinned typed fixture hash.
    const unmodifiedArtifact = readDiseasePackDirectory(SYNTHETIC_PACK_DIR)
    expect(unmodifiedArtifact.contentHash).toBe(SYNTHETIC_PACK_CONTENT_HASH)
    expect(unmodifiedArtifact.manifest.applicability).toBeUndefined()
    expect(unmodifiedArtifact.manifest.relations).toBeUndefined()
    expect(unmodifiedArtifact.manifest.exclusiveSlots).toBeUndefined()
    expect(computeLegacyV1DiseasePackFingerprint(unmodifiedArtifact.pack)).not.toBeNull()

    // 2. Modifying ONLY a new manifest field (e.g. applicability.departmentCodes) MUST NOT reuse v1 fingerprint
    const tmpModified = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-v1-compat-'))
    cleanups.push(() => rm(tmpModified, { recursive: true, force: true }))
    const modifiedDir = join(tmpModified, 'synthetic-test-syndrome-pack')
    await cp(SYNTHETIC_PACK_DIR, modifiedDir, { recursive: true })
    const modManifestPath = join(modifiedDir, 'manifest.json')
    const modManifest = JSON.parse(await readFile(modManifestPath, 'utf8')) as Record<string, unknown>
    modManifest.applicability = {
      autoActivateOn: {
        completedProcedureCodePrefixes: [],
        confirmedDiagnosisCodePrefixes: [],
        hospitalEnrollmentTags: [],
      },
      departmentCodes: ['GM'],
      specialtyClinicCodes: [],
    }
    await writeFile(modManifestPath, `${JSON.stringify(modManifest, null, 2)}\n`, 'utf8')
    const modifiedArtifact = readDiseasePackDirectory(modifiedDir)
    expect(modifiedArtifact.contentHash).not.toBe(SYNTHETIC_PACK_CONTENT_HASH)
    expect(computeLegacyV1DiseasePackFingerprint(modifiedArtifact.pack)).toBeNull()

    // 3. Legacy v2 draft pack with persisted activation row restores to active after runtime restart
    const tmpDraft = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-restore-'))
    cleanups.push(() => rm(tmpDraft, { recursive: true, force: true }))
    const draftDir = join(tmpDraft, 'synthetic-test-syndrome-pack')
    await cp(SYNTHETIC_PACK_DIR, draftDir, { recursive: true })
    const draftManifestPath = join(draftDir, 'manifest.json')
    const draftManifest = JSON.parse(await readFile(draftManifestPath, 'utf8')) as Record<string, unknown>
    draftManifest.status = 'draft'
    await writeFile(draftManifestPath, `${JSON.stringify(draftManifest, null, 2)}\n`, 'utf8')
    const draftArtifact = readDiseasePackDirectory(draftDir)
    const expectedDraftHash = draftArtifact.contentHash

    const dbDir = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-restore-db-'))
    cleanups.push(() => rm(dbDir, { recursive: true, force: true }))
    const dbPath = join(dbDir, 'clinmesh.sqlite')
    const reviewers = [{
      licenseVerified: true as const,
      nameZh: '合成测试审核人',
      reviewerId: 'reviewer-syn-cardio-01',
      specialty: 'cardiology',
    }]

    const runtime1 = await bootRuntime({
      databasePath: dbPath,
      diseasePackDirs: [draftDir],
      registeredClinicianReviewers: reviewers,
    })
    const scopeRow = runtime1.database.driver.prepare(`
      SELECT workspace_id, epoch FROM scenario_run WHERE status = 'active' ORDER BY started_at DESC LIMIT 1
    `).get() as { epoch: string; workspace_id: string }

    // Before persisted activation, draft pack is NOT listed as enabled
    expect(
      runtime1.clinicalEvidence.packDeclarations
        .listEnabledDeclarations({ epoch: scopeRow.epoch, workspaceId: scopeRow.workspace_id }, { kind: 'hospital' })
        .some(item => item.manifest.id === 'synthetic-test-syndrome'),
    ).toBe(false)

    runtime1.database.driver.exec(await readFile(new URL('../drizzle/0131_disease-pack-activation.sql', import.meta.url), 'utf8'))
    runtime1.database.driver.prepare('DELETE FROM runtime_metadata WHERE key=?').run('clinical-evidence.pack-activation-conversion.v1')
    // Simulate pre-existing persisted activation row stored with the exact legacy v2 contentHash
    runtime1.database.driver.prepare(`
      INSERT INTO disease_pack_registry_activation (
        workspace_id, epoch, pack_id, pack_version, source_fingerprint, pack_dir,
        activated_by_actor_id, activated_at, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      scopeRow.workspace_id,
      scopeRow.epoch,
      'synthetic-test-syndrome',
      draftArtifact.manifest.version,
      expectedDraftHash,
      draftDir,
      'actor-administrator',
      '2026-12-09T00:00:00Z',
      'Persisted approval before W5-1b upgrade',
    )
    await runtime1.close()

    // Restart runtime on the same database: persisted approval must match exact contentHash and restore to active
    const runtime2 = await bootRuntime({
      databasePath: dbPath,
      diseasePackDirs: [draftDir],
      registeredClinicianReviewers: reviewers,
    })
    const restoredEnabled = runtime2.clinicalEvidence.packDeclarations.listEnabledDeclarations(
      { epoch: scopeRow.epoch, workspaceId: scopeRow.workspace_id },
      { kind: 'hospital' },
    )
    const restoredPack = restoredEnabled.find(item => item.manifest.id === 'synthetic-test-syndrome')
    expect(restoredPack).toBeDefined()
    expect(restoredPack!.contentHash).toBe(expectedDraftHash)
  })

  it('restricts chiefComplaintText matching strictly to pack-declared vocabulary synonyms (excludes displayZh and hospital overlay vocabulary)', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-synonyms-'))
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))
    const packDir = join(tmpDir, 'coronary-cad')
    await cp(join(OFFICIAL_PACKS_ROOT, 'coronary-cad'), packDir, { recursive: true })

    // Add a node with displayZh='心悸' and EMPTY synonyms=[] matching R07 trigger prefix
    const vocabPath = join(packDir, 'data/vocabulary.json')
    const vocabJson = JSON.parse(await readFile(vocabPath, 'utf8')) as {
      conceptVocabulary: { nodes: Array<Record<string, unknown>> }
    }
    vocabJson.conceptVocabulary.nodes.push({
      code: 'R07.89',
      displayEn: 'Palpitation Only Display',
      displayZh: '心悸',
      domain: 'symptom-or-questionnaire',
      layer: 'disease-pack',
      packId: 'coronary-cad',
      parentCode: null,
      synonyms: [],
    })
    await writeFile(vocabPath, `${JSON.stringify(vocabJson, null, 2)}\n`, 'utf8')
    await syncDirectoryChecksums(packDir)

    const registry = new DiseasePackRegistry({
      includeBuiltinDraftPacks: false,
      overlays: [
        {
          conceptVocabulary: {
            mappings: [],
            nodes: [
              {
                code: 'R07.99',
                displayZh: '院内自定义症状',
                domain: 'symptom-or-questionnaire',
                hospitalId: 'hospital-alpha',
                layer: 'hospital',
                parentCode: null,
                synonyms: ['院内专属主诉词'],
              },
            ],
            version: '1.0.0',
          },
          hospitalId: 'hospital-alpha',
          packId: 'coronary-cad',
          version: '1.0.0',
        },
      ],
      packDirs: [packDir],
    })
    const port = createDiseasePackDeclarationReadPort({ registry })
    const context = { epoch: 'epoch-1', workspaceId: 'workspace-default' }

    // Node with only displayZh='心悸' and empty synonyms MUST NOT match
    expect(port.findTriggerCandidates({
      chiefComplaintText: '患者诉心悸 2 天',
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])

    // Hospital overlay vocabulary synonym MUST NOT match chief complaint
    expect(port.findTriggerCandidates({
      chiefComplaintText: '患者主诉院内专属主诉词',
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])

    // Pack's own declared synonym ('胸痛') still matches cleanly
    const hit = port.findTriggerCandidates({
      chiefComplaintText: '突发胸痛 1 小时',
      context,
      scope: { kind: 'hospital' },
    })
    expect(hit.map(item => item.packId)).toEqual(['coronary-cad'])
  })

  it('fails fast during ModuleHost boot when an injected ClinicalEvidencePort omits packDeclarations', async () => {
    const incompleteStub = {
      externalEvidenceSource: createUnconnectedExternalEvidenceSourceProvider(),
      diseasePacks: { registry: { listEffective: () => [] } },
      attachOutpatientSubjectResolver: () => undefined,
      attachInpatientSubjectResolver: () => undefined,
      attachExternalVisibleHistoryReader: () => undefined,
      attachExamScorer: () => undefined,
    } as unknown as ClinicalEvidencePort

    const identityStubModule: ModuleDefinition = {
      id: 'identity',
      layer: 1,
      tier: 'core',
      worlds: ['sandbox', 'live'],
      requires: [],
      ownedTables: [],
      providesPorts: [IDENTITY_PORT],
      consumesPorts: [],
      register(context) {
        context.ports.register(IDENTITY_PORT, {} as IdentityPort, { providerModuleId: 'identity' })
      },
    }
    const hospitalCatalogStubModule: ModuleDefinition = {
      id: 'hospital-catalog',
      layer: 1,
      tier: 'core',
      worlds: ['sandbox', 'live'],
      requires: ['identity'],
      ownedTables: [],
      providesPorts: [HOSPITAL_CATALOG_PORT],
      consumesPorts: [IDENTITY_PORT],
      register(context) {
        context.ports.register(HOSPITAL_CATALOG_PORT, {} as HospitalCatalogPort, {
          providerModuleId: 'hospital-catalog',
        })
      },
    }

    await expect(ModuleHost.boot({
      enabledModules: ['identity', 'hospital-catalog', 'clinical-evidence'],
      modules: [
        identityStubModule,
        hospitalCatalogStubModule,
        createClinicalEvidenceModule({ clinicalEvidence: incompleteStub }),
      ],
    })).rejects.toThrow(/packDeclarations/)
  })

  it('rejects v2 artifact directories with specific PACK_SCHEMA_INVALID reasons for extra fields, missing unknown options, and canonical/alias disease-name leaks', async () => {
    // 1. Extra field in data/summary-blocks.json
    const tmpExtra = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-extra-'))
    cleanups.push(() => rm(tmpExtra, { recursive: true, force: true }))
    const extraDir = join(tmpExtra, 'coronary-cad')
    await cp(join(OFFICIAL_PACKS_ROOT, 'coronary-cad'), extraDir, { recursive: true })
    const summaryPath = join(extraDir, 'data/summary-blocks.json')
    const summaryJson = JSON.parse(await readFile(summaryPath, 'utf8')) as {
      summaryBlocks: Array<Record<string, unknown>>
    }
    summaryJson.summaryBlocks[0]!.recommendedActionZh = '建议加用阿司匹林'
    await writeFile(summaryPath, `${JSON.stringify(summaryJson, null, 2)}\n`, 'utf8')
    await syncDirectoryChecksums(extraDir)
    expectPackSchemaInvalid(
      () => readDiseasePackDirectory(extraDir),
      ['data/summary-blocks.json', 'recommendedActionZh'],
    )

    // 2. Pre-visit question leaking canonical disease name on coronary-cad ("冠状动脉粥样硬化性心脏病")
    const tmpCadLeak = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-cad-leak-'))
    cleanups.push(() => rm(tmpCadLeak, { recursive: true, force: true }))
    const cadLeakDir = join(tmpCadLeak, 'coronary-cad')
    await cp(join(OFFICIAL_PACKS_ROOT, 'coronary-cad'), cadLeakDir, { recursive: true })
    const cadPreVisitPath = join(cadLeakDir, 'data/pre-visit-questions.json')
    const cadPreVisitJson = JSON.parse(await readFile(cadPreVisitPath, 'utf8')) as {
      preVisitQuestions: Array<{ promptZh: string }>
    }
    cadPreVisitJson.preVisitQuestions[0]!.promptZh = '您患过冠状动脉粥样硬化性心脏病吗？'
    await writeFile(cadPreVisitPath, `${JSON.stringify(cadPreVisitJson, null, 2)}\n`, 'utf8')
    await syncDirectoryChecksums(cadLeakDir)
    expectPackSchemaInvalid(
      () => readDiseasePackDirectory(cadLeakDir),
      ['preVisitQuestions.0.promptZh', '冠状动脉粥样硬化性心脏病'],
    )

    // 3. Pre-visit question leaking patient-common disease alias on t2dm-renal-care ("糖尿病")
    const tmpT2dmLeak = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-t2dm-leak-'))
    cleanups.push(() => rm(tmpT2dmLeak, { recursive: true, force: true }))
    const t2dmLeakDir = join(tmpT2dmLeak, 't2dm-renal-care')
    await cp(join(OFFICIAL_PACKS_ROOT, 't2dm-renal-care'), t2dmLeakDir, { recursive: true })
    const t2dmPreVisitPath = join(t2dmLeakDir, 'data/pre-visit-questions.json')
    const t2dmPreVisitJson = JSON.parse(await readFile(t2dmPreVisitPath, 'utf8')) as {
      preVisitQuestions: Array<{ promptZh: string }>
    }
    t2dmPreVisitJson.preVisitQuestions[0]!.promptZh = '您有糖尿病吗？'
    await writeFile(t2dmPreVisitPath, `${JSON.stringify(t2dmPreVisitJson, null, 2)}\n`, 'utf8')
    await syncDirectoryChecksums(t2dmLeakDir)
    expectPackSchemaInvalid(
      () => readDiseasePackDirectory(t2dmLeakDir),
      ['preVisitQuestions.0.promptZh', '糖尿病'],
    )

    // 4. Pre-visit question missing "没查过" quick option
    const tmpMissingOpt = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-missing-opt-'))
    cleanups.push(() => rm(tmpMissingOpt, { recursive: true, force: true }))
    const missingOptDir = join(tmpMissingOpt, 'coronary-cad')
    await cp(join(OFFICIAL_PACKS_ROOT, 'coronary-cad'), missingOptDir, { recursive: true })
    const missingOptPath = join(missingOptDir, 'data/pre-visit-questions.json')
    const missingOptJson = JSON.parse(await readFile(missingOptPath, 'utf8')) as {
      preVisitQuestions: Array<{ quickOptions: Array<{ unknownKind?: string }> }>
    }
    missingOptJson.preVisitQuestions[0]!.quickOptions = missingOptJson.preVisitQuestions[0]!.quickOptions.filter(
      opt => opt.unknownKind !== 'not-tested',
    )
    await writeFile(missingOptPath, `${JSON.stringify(missingOptJson, null, 2)}\n`, 'utf8')
    await syncDirectoryChecksums(missingOptDir)
    expectPackSchemaInvalid(
      () => readDiseasePackDirectory(missingOptDir),
      ['data/pre-visit-questions.json', 'not-tested'],
    )
  })

  it('expands conceptCodes using approved persisted hospital_concept_mapping per workspace and epoch while isolating unapproved, non-exact, and cross-scope mappings with zero DB writes', async () => {
    const runtime = await bootRuntime()
    const port = runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
    const conceptMappings = runtime.moduleHost.ports.resolve(CONCEPT_MAPPING_PORT)
    const hospitalCatalog = runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT)

    const scopeRow = runtime.database.driver.prepare(`
      SELECT scenario_run_id, workspace_id, epoch FROM scenario_run WHERE status = 'active' LIMIT 1
    `).get() as { epoch: string; scenario_run_id: string; workspace_id: string }
    const context = { epoch: scopeRow.epoch, workspaceId: scopeRow.workspace_id }
    const hospitalId = hospitalCatalog.getActivePack(scopeRow.workspace_id).raw.hospital.id
    const nowIso = '2026-08-25T01:00:00.000Z'

    runtime.database.driver.prepare(`
      INSERT OR IGNORE INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
      VALUES
        (?, 'actor-doctor-mapping-proposer', 'human', 'active', ?),
        (?, 'actor-admin-mapping-approver', 'human', 'active', ?)
    `).run(scopeRow.workspace_id, nowIso, scopeRow.workspace_id, nowIso)

    const proposerContext = {
      actorId: 'actor-doctor-mapping-proposer',
      actorKind: 'human' as const,
      epoch: scopeRow.epoch,
      roleCode: 'outpatient-doctor',
      scenarioRunId: scopeRow.scenario_run_id,
      workspaceId: scopeRow.workspace_id,
    }
    const approverContext = {
      actorId: 'actor-admin-mapping-approver',
      actorKind: 'human' as const,
      epoch: scopeRow.epoch,
      roleCode: 'administrator',
      scenarioRunId: scopeRow.scenario_run_id,
      workspaceId: scopeRow.workspace_id,
    }

    const proposed = conceptMappings.propose(
      proposerContext,
      {
        items: [
          {
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            relation: 'exact',
            sourceCode: 'HOSP-HS-CTNI-APPROVED',
            sourceDisplay: '院内专属高敏肌钙蛋白别名',
            sourceSystem: 'urn:hosp:local:lab',
            targetConceptCode: '89579-7',
          },
          {
            domain: 'diagnosis',
            effectiveDate: '2026-08-24',
            relation: 'exact',
            sourceCode: 'HOSP-CAD-DX-APPROVED',
            sourceDisplay: '院内冠脉缺血本地诊断',
            sourceSystem: 'urn:hosp:local:dx',
            targetConceptCode: 'coronary-artery-disease',
          },
          {
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            relation: 'exact',
            sourceCode: 'HOSP-HS-CTNI-PENDING',
            sourceDisplay: '院内待审高敏肌钙蛋白',
            sourceSystem: 'urn:hosp:local:lab',
            targetConceptCode: '89579-7',
          },
          {
            domain: 'laboratory',
            effectiveDate: '2026-08-24',
            relation: 'broader',
            sourceCode: 'HOSP-HS-CTNI-BROADER',
            sourceDisplay: '院内宽泛心肌损伤谱',
            sourceSystem: 'urn:hosp:local:lab',
            targetConceptCode: '89579-7',
          },
        ],
      },
      `propose-w5-1b-${randomUUID()}`,
    )

    const idBySourceCode = new Map(proposed.data.items.map(item => [item.sourceCode, item.mappingId]))
    conceptMappings.approve(
      approverContext,
      {
        mappingIds: [
          idBySourceCode.get('HOSP-HS-CTNI-APPROVED')!,
          idBySourceCode.get('HOSP-CAD-DX-APPROVED')!,
          idBySourceCode.get('HOSP-HS-CTNI-BROADER')!,
        ],
      },
      `approve-w5-1b-${randomUUID()}`,
    )

    // Seed approved exact mappings in another workspace and another epoch to assert strict scope isolation
    runtime.database.driver.prepare(`
      INSERT INTO workspace (workspace_id, name, active_epoch, created_at)
      VALUES ('workspace-other-isolated', '隔离测试工作区', ?, ?)
    `).run(scopeRow.epoch, nowIso)
    runtime.database.driver.prepare(`
      INSERT INTO workspace_epoch (workspace_id, epoch, state, scenario_id, created_at, activated_at)
      VALUES
        ('workspace-other-isolated', ?, 'active', 'w5-1b-other-ws', ?, ?),
        (?, 'epoch-other-isolated', 'closed', 'w5-1b-other-epoch', ?, ?)
    `).run(scopeRow.epoch, nowIso, nowIso, scopeRow.workspace_id, nowIso, nowIso)
    runtime.database.driver.prepare(`
      INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
      VALUES
        ('workspace-other-isolated', 'actor-admin-other', 'human', 'active', ?),
        ('workspace-other-isolated', 'actor-doc-other', 'human', 'active', ?)
    `).run(nowIso, nowIso)
    runtime.database.driver.prepare(`
      INSERT INTO hospital_concept_mapping (
        workspace_id, epoch, mapping_id, hospital_id, domain,
        source_system, source_code, source_display, target_concept_code,
        relation, review_status, reviewer_id, reviewer_actor_id, proposed_by_actor_id,
        mapping_version, effective_date, supersedes_mapping_id,
        approved_at, rejected_at, deprecated_at, notes_zh, source_kind,
        created_at, updated_at
      ) VALUES
        ('workspace-other-isolated', ?, 'hcm-other-ws', ?, 'laboratory', 'urn:hosp:local:lab', 'HOSP-OTHER-WS-CTNI', '其他工作区肌钙蛋白', '89579-7',
         'exact', 'approved', 'rev-other-ws', 'actor-admin-other', 'actor-doc-other',
         '1.0.0', '2026-08-24', NULL, ?, NULL, NULL, NULL, 'manual', ?, ?),
        (?, 'epoch-other-isolated', 'hcm-other-epoch', ?, 'laboratory', 'urn:hosp:local:lab', 'HOSP-OTHER-EPOCH-CTNI', '其他纪元肌钙蛋白', '89579-7',
         'exact', 'approved', 'rev-other-epoch', 'actor-admin-mapping-approver', 'actor-doctor-mapping-proposer',
         '1.0.0', '2026-08-24', NULL, ?, NULL, NULL, NULL, 'manual', ?, ?)
    `).run(
      scopeRow.epoch,
      hospitalId,
      nowIso,
      nowIso,
      nowIso,
      scopeRow.workspace_id,
      hospitalId,
      nowIso,
      nowIso,
      nowIso,
    )

    const totalChangesBefore = readSqliteTotalChanges(runtime.database)
    const allTablesHashBefore = readAllSqliteTablesHash(runtime.database)

    // 1. Approved exact local lab code mapped to trigger anchor concept ('89579-7') hits coronary-cad
    const labCandidates = port.findTriggerCandidates({
      asOf: '2026-12-11T00:00:00.000Z',
      conceptCodes: ['HOSP-HS-CTNI-APPROVED'],
      context,
      scope: { kind: 'hospital' },
    })
    expect(labCandidates).toEqual([
      {
        matchedTriggerIds: ['acute-chest-pain-workup'],
        packId: 'coronary-cad',
        version: '2026-12-11.r1',
        contentHash: runtime.diseasePacks.registry.getEffective('coronary-cad').contentHash,
        basis: [
          { kind: 'concept-code', inputCode: 'HOSP-HS-CTNI-APPROVED', matchedCode: '89579-7', triggerId: 'acute-chest-pain-workup' },
          { kind: 'concept-code', inputCode: 'HOSP-HS-CTNI-APPROVED', matchedCode: '2100404B', triggerId: 'acute-chest-pain-workup' },
        ],
        evaluation: {
          status: 'candidate-only', evaluatedAsOf: '2026-12-11T00:00:00.000Z', subject: null,
          matchedTriggerIds: [], matchedInapplicableIds: [], matchedTriggers: [], matchedInapplicables: [], basedOnFactVersions: [],
        },
      },
    ])

    // 2. Approved exact local diagnosis code mapped to standard concept ('coronary-artery-disease')
    //    expands through exact equivalence to ICD anchor prefix ('I25.*') and hits coronary-cad
    const dxCandidates = port.findTriggerCandidates({
      conceptCodes: ['HOSP-CAD-DX-APPROVED'],
      context,
      scope: { kind: 'hospital' },
    })
    expect(dxCandidates.find(item => item.packId === 'coronary-cad')?.matchedTriggerIds).toEqual([
      'cad-or-acs-diagnosis',
    ])

    // 3. Unapproved (pending) exact mapping MUST NOT hit
    expect(port.findTriggerCandidates({
      conceptCodes: ['HOSP-HS-CTNI-PENDING'],
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])

    // 4. Approved non-exact (broader) mapping MUST NOT hit
    expect(port.findTriggerCandidates({
      conceptCodes: ['HOSP-HS-CTNI-BROADER'],
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])

    // 5. Approved exact mapping in another workspace or another epoch MUST NOT hit
    expect(port.findTriggerCandidates({
      conceptCodes: ['HOSP-OTHER-WS-CTNI'],
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])
    expect(port.findTriggerCandidates({
      conceptCodes: ['HOSP-OTHER-EPOCH-CTNI'],
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])

    // 6. Chief complaint matching still excludes hospital concept mappings (pack synonyms only)
    expect(port.findTriggerCandidates({
      chiefComplaintText: '患者检测院内专属高敏肌钙蛋白别名异常',
      context,
      scope: { kind: 'hospital' },
    })).toEqual([])

    // 7. Zero DB writes across all reads
    expect(readSqliteTotalChanges(runtime.database)).toBe(totalChangesBefore)
    expect(readAllSqliteTablesHash(runtime.database)).toBe(allTablesHashBefore)
  })
})
