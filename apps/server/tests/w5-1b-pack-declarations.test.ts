import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  diseasePackDeclarationSchema,
  type DiseasePackDeclaration,
} from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError } from '@clinmesh/core/disease-pack'
import { canonicalStateHash } from '../src/infrastructure/sqlite/database.ts'
import {
  DISEASE_PACK_DECLARATION_READ_PORT,
  readDiseasePackDirectory,
  type DiseasePackDeclarationReadPort,
} from '../src/modules/clinical-evidence/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

const OFFICIAL_PACKS_ROOT = resolve(import.meta.dirname, '../disease-packs')

async function syncDirectoryChecksums(packDir: string) {
  const dataDir = join(packDir, 'data')
  const names = (await readdir(dataDir)).sort((a, b) => a.localeCompare(b))
  const files = await Promise.all(names.map(async (name) => ({
    path: `data/${name}`,
    sha256: createHash('sha256').update(await readFile(join(dataDir, name))).digest('hex'),
  })))
  await writeFile(join(packDir, 'checksums.json'), `${JSON.stringify({ files }, null, 2)}\n`, 'utf8')
}

describe('W5-1b Disease Pack Declarations & Read Port', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime(extraOptions?: {
    readonly diseasePackDirs?: readonly string[]
  }) {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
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
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: randomUUID(),
      migrationMode: 'apply',
      skipStartupExamVerification: true,
      trustedOrigins: [origin],
      ...(extraOptions?.diseasePackDirs === undefined ? {} : { diseasePackDirs: extraOptions.diseasePackDirs }),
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

  it('exposes DiseasePackDeclarationReadPort via clinical-evidence ModuleHost token, serves official packs, excludes draft packs, enforces immutability, and writes zero DB bytes', async () => {
    const draftPackDir = await cloneOfficialPackAsDraft('familial-hypercholesterolemia', 'draft-lipid-pack')
    const runtime = await bootRuntime({
      diseasePackDirs: [draftPackDir],
    })

    const port: DiseasePackDeclarationReadPort = runtime.moduleHost.ports.resolve(
      DISEASE_PACK_DECLARATION_READ_PORT,
    )
    expect(port).toBe(runtime.clinicalEvidence.packDeclarations)

    const hashBefore = canonicalStateHash(runtime.database)
    const context = { epoch: 'epoch-1', workspaceId: 'workspace-default' }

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

    // Draft pack is readable by exact (packId, version) via getDeclaration, but excluded from listEnabledDeclarations & findTriggerCandidates
    const draftPack = runtime.diseasePacks.registry.getEffective('draft-lipid-pack')
    const draftDecl = port.getDeclaration('draft-lipid-pack', draftPack.pack.manifest.version)
    expect(draftDecl).toBeDefined()
    expect(draftDecl!.manifest.status).toBe('draft')

    // 3. Official pack declarations content assertions
    const t2dmDecl = hospitalEnabled.find(item => item.manifest.id === 't2dm-renal-care')!
    const fhDecl = hospitalEnabled.find(item => item.manifest.id === 'familial-hypercholesterolemia')!

    // CAD & T2DM each have a follow-up protocol covering T+7, T+14, T+30
    expect(cadDecl!.followUpProtocols.length).toBeGreaterThanOrEqual(1)
    expect(cadDecl!.followUpProtocols[0]!.candidateTimepoints.map(tp => tp.offsetDays)).toEqual(
      expect.arrayContaining([7, 14, 30]),
    )
    expect(t2dmDecl.followUpProtocols.length).toBeGreaterThanOrEqual(1)
    expect(t2dmDecl.followUpProtocols[0]!.candidateTimepoints.map(tp => tp.offsetDays)).toEqual(
      expect.arrayContaining([7, 14, 30]),
    )

    // Pre-visit questions, summary blocks, safety declarations (numeric targets only in phase 1)
    expect(cadDecl!.preVisitQuestions.length).toBeGreaterThan(0)
    expect(cadDecl!.summaryBlocks.length).toBeGreaterThan(0)
    expect(cadDecl!.safetyDeclarations.length).toBeGreaterThan(0)
    expect(cadDecl!.safetyDeclarations.every(item => item.kind === 'numeric-target')).toBe(true)

    expect(t2dmDecl.preVisitQuestions.length).toBeGreaterThan(0)
    expect(t2dmDecl.summaryBlocks.length).toBeGreaterThan(0)
    expect(t2dmDecl.safetyDeclarations.length).toBeGreaterThan(0)
    expect(t2dmDecl.safetyDeclarations.every(item => item.kind === 'numeric-target')).toBe(true)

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

    // Draft pack must NOT appear in findTriggerCandidates even when its code matches
    const byFhCode = port.findTriggerCandidates({
      conceptCodes: ['E78.01'],
      context,
      scope: { kind: 'hospital' },
    })
    expect(byFhCode.map(item => item.packId)).toEqual(['familial-hypercholesterolemia'])

    const byUnrelatedComplaint = port.findTriggerCandidates({
      chiefComplaintText: '左踝关节扭伤肿痛 1 天',
      context,
      scope: { kind: 'hospital' },
    })
    expect(byUnrelatedComplaint).toEqual([])

    const byUnrelatedConcept = port.findTriggerCandidates({
      conceptCodes: ['S93.4'],
      context,
      scope: { kind: 'hospital' },
    })
    expect(byUnrelatedConcept).toEqual([])

    // 5. Immutability: returned snapshots are frozen and mutating attempts never affect subsequent reads
    const originalTitleZh = cadDecl!.manifest.titleZh
    const originalQuestionCount = cadDecl!.preVisitQuestions.length
    expect(Object.isFrozen(cadDecl)).toBe(true)
    expect(Object.isFrozen(cadDecl!.manifest)).toBe(true)
    expect(Object.isFrozen(cadDecl!.preVisitQuestions)).toBe(true)
    expect(Object.isFrozen(cadDecl!.followUpProtocols)).toBe(true)
    expect(Object.isFrozen(cadDecl!.summaryBlocks)).toBe(true)
    expect(Object.isFrozen(cadDecl!.safetyDeclarations)).toBe(true)

    const attemptMutation = (snapshot: DiseasePackDeclaration) => {
      try {
        ;(snapshot.manifest as { titleZh: string }).titleZh = 'MUTATED'
      } catch {
        // Expected in strict mode when frozen
      }
      try {
        ;(snapshot.preVisitQuestions as unknown[]).push({ id: 'injected' })
      } catch {
        // Expected in strict mode when frozen
      }
    }
    attemptMutation(cadDecl!)

    const reread = port.getDeclaration('coronary-cad', cadVersion)!
    expect(reread.manifest.titleZh).toBe(originalTitleZh)
    expect(reread.preVisitQuestions).toHaveLength(originalQuestionCount)

    // 6. Zero database writes across all three port methods
    const hashAfter = canonicalStateHash(runtime.database)
    expect(hashAfter).toBe(hashBefore)
  })

  it('rejects v2 artifact directories with extra fields, missing unknown options, or disease-name leaks in new declaration sections', async () => {
    // Extra field in data/summary-blocks.json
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
    expect(() => readDiseasePackDirectory(extraDir)).toThrow(DiseasePackValidationError)

    // Pre-visit question containing pack disease name
    const tmpLeak = await mkdtemp(join(tmpdir(), 'clinmesh-w5-1b-leak-'))
    cleanups.push(() => rm(tmpLeak, { recursive: true, force: true }))
    const leakDir = join(tmpLeak, 'coronary-cad')
    await cp(join(OFFICIAL_PACKS_ROOT, 'coronary-cad'), leakDir, { recursive: true })
    const preVisitPath = join(leakDir, 'data/pre-visit-questions.json')
    const preVisitJson = JSON.parse(await readFile(preVisitPath, 'utf8')) as {
      preVisitQuestions: Array<{ promptZh: string }>
    }
    preVisitJson.preVisitQuestions[0]!.promptZh = '您以前是否确诊过冠心病？'
    await writeFile(preVisitPath, `${JSON.stringify(preVisitJson, null, 2)}\n`, 'utf8')
    await syncDirectoryChecksums(leakDir)
    expect(() => readDiseasePackDirectory(leakDir)).toThrow(DiseasePackValidationError)

    // Pre-visit question missing "没查过" quick option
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
    expect(() => readDiseasePackDirectory(missingOptDir)).toThrow(DiseasePackValidationError)
  })
})
