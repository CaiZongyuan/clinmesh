import { createHash, randomUUID } from 'node:crypto'
import { cpSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { conceptVocabularyCatalogResponseSchema } from '@clinmesh/contracts/concept-vocabulary'
import { diseasePackCatalogListSchema, diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import {
  EXAM_FAILURE_LAYERS,
  EXAM_PUBLIC_TRAP_KINDS,
  diseasePackActivationGateResponseSchema,
  dsapExamRunResponseSchema,
} from '@clinmesh/contracts/disease-pack-exam'
import { PRACTITIONER_ROLE_HEADER, apiErrorSchema, createPatientResponseSchema, doctorCaseDetailSchema, doctorQueueSchema, registrationCatalogSchema, registrationResponseSchema, startVisitResponseSchema, triageResponseSchema } from '@clinmesh/contracts/his'
import { diseasePackKnowledgeEvaluationSchema } from '@clinmesh/contracts/knowledge-claims'
import { resolveEffectivePackStatus, validateAndParseDiseasePack } from '@clinmesh/core/disease-pack'
import { runRepositoryDiseasePackExam } from '../src/disease-pack-repository-exam.ts'
import { createEphemeralExamHarness } from '../src/dsap-exam-harness.ts'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'
import { canonicalJsonHash, CommandExecutor, WorkspaceRepository } from '../src/kernel/index.ts'
import { createCaseSimulationGoldenBaselineProvider } from '../src/modules/case-simulation/index.ts'
import {
  ClinicalEvidenceRepository,
  DiseasePackExamService,
  readDiseasePackDirectory,
  type DiseasePackExamReadPort,
} from '../src/modules/clinical-evidence/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import type { ClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'

function clinicalStateHash(database: ClinMeshDatabase): string {
  const tables = database.driver.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('audit_log', 'audit_head') ORDER BY name").all() as Array<{ name: string }>
  return canonicalJsonHash(Object.fromEntries(tables.map(({ name }) => {
    const rows = database.driver.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>
    return [name, rows.filter(row => row.resource_type !== 'AuditEvent').map(row => canonicalJsonHash(row)).sort()]
  })))
}

function createDiseasePackExamReadAdapter(database: ClinMeshDatabase): DiseasePackExamReadPort {
  const evidenceRepo = new ClinicalEvidenceRepository(database)
  const workspaces = new WorkspaceRepository(database)
  return {
    listActivePersistedPackActivations() {
      if (!evidenceRepo.hasDiseasePackRegistryActivationTable()) return []
      return workspaces.listActiveScenarioRunScopes()
        .flatMap(scope => evidenceRepo.listDiseasePackRegistryActivationsByScope(scope))
        .toSorted((left, right) => left.pack_id.localeCompare(right.pack_id))
    },
  }
}
import { createPciPaymentDrgFixture, parsePciResponse, preparePciPaymentDrgFixture, type PciPaymentDrgFixture } from './fixtures/pci-payment-drg.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'

const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')

async function recomputeDirChecksums(packDir: string, mutate?: (rawPack: Record<string, unknown>) => void) {
  const manifestPath = join(packDir, 'manifest.json')
  const dataDir = join(packDir, 'data')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
  const rawPack: Record<string, unknown> = { manifest }
  const splitFiles = ['triggers.json', 'stages.json', 'readiness.json', 'clinical.json', 'exam-suite.json', 'recognition-card.json', 'vocabulary.json', 'knowledge.json']
  const dataFiles = new Set(await readdir(dataDir))
  for (const name of splitFiles) {
    if (dataFiles.has(name)) {
      Object.assign(rawPack, JSON.parse(await readFile(join(dataDir, name), 'utf8')))
    }
  }
  if (mutate !== undefined) {
    mutate(rawPack)
    if (dataFiles.has('clinical.json') && rawPack.riskTags !== undefined) {
      const clinical = JSON.parse(await readFile(join(dataDir, 'clinical.json'), 'utf8')) as Record<string, unknown>
      if (rawPack.qualityTightenings !== undefined) clinical.qualityTightenings = rawPack.qualityTightenings
      if (rawPack.riskTags !== undefined) clinical.riskTags = rawPack.riskTags
      await writeFile(join(dataDir, 'clinical.json'), `${JSON.stringify(clinical, null, 2)}\n`)
    }
    if (dataFiles.has('stages.json') && rawPack.stages !== undefined) {
      await writeFile(join(dataDir, 'stages.json'), `${JSON.stringify({ stages: rawPack.stages }, null, 2)}\n`)
    }
    if (dataFiles.has('triggers.json') && rawPack.triggers !== undefined) {
      await writeFile(join(dataDir, 'triggers.json'), `${JSON.stringify({ triggers: rawPack.triggers, ...(rawPack.inapplicablePopulations === undefined ? {} : { inapplicablePopulations: rawPack.inapplicablePopulations }) }, null, 2)}\n`)
    }
    if (dataFiles.has('exam-suite.json') && rawPack.examSuite !== undefined) {
      await writeFile(join(dataDir, 'exam-suite.json'), `${JSON.stringify({ examSuite: rawPack.examSuite }, null, 2)}\n`)
    }
    if (dataFiles.has('vocabulary.json') && rawPack.conceptVocabulary !== undefined) {
      await writeFile(join(dataDir, 'vocabulary.json'), `${JSON.stringify({ conceptVocabulary: rawPack.conceptVocabulary }, null, 2)}\n`)
    }
    if (dataFiles.has('knowledge.json') && rawPack.knowledgeSnapshots !== undefined) {
      await writeFile(join(dataDir, 'knowledge.json'), `${JSON.stringify({ knowledgeSnapshots: rawPack.knowledgeSnapshots }, null, 2)}\n`)
    }
  }
  validateAndParseDiseasePack(rawPack)
  await writeFile(manifestPath, `${JSON.stringify(rawPack.manifest, null, 2)}\n`)
  const checksumFiles: Array<{ path: string; sha256: string }> = []
  for (const name of [...dataFiles].sort((a, b) => a.localeCompare(b))) {
    const bytes = await readFile(join(dataDir, name))
    checksumFiles.push({
      path: `data/${name}`,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
  }
  await writeFile(
    join(packDir, 'checksums.json'),
    `${JSON.stringify({ files: checksumFiles }, null, 2)}\n`,
  )
}

describe('DSAP Exam Runner, 8 Public Traps, 5-Layer Attribution, Activation Gate, Standardized Report & Pack Format', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setupFixture(options: { withSyntheticPack?: boolean; packDirRoot?: string } = {}, resources = cleanups) {
    const prepared = await preparePciPaymentDrgFixture()
    resources.push(() => rm(prepared.directory, { recursive: true, force: true }))
    prepared.options.registeredClinicianReviewers = [{
      licenseVerified: true,
      nameZh: '合成测试审核人',
      reviewerId: 'reviewer-syn-cardio-01',
      specialty: 'cardiology',
    }]
    if (options.withSyntheticPack) {
      prepared.options.diseasePackDirs = [SYNTHETIC_PACK_DIR]
    }
    prepared.options.diseasePackDirRoot = options.packDirRoot ?? tmpdir()
    const fixture = await createPciPaymentDrgFixture(prepared)
    resources.push(() => fixture.runtime.close())
    return { fixture, prepared }
  }

  async function postAdminJson(fixture: PciPaymentDrgFixture, role: string, path: string, body: unknown, idempotencyKey?: string) {
    const cookie = await fixture.login(role)
    return fixture.runtime.app.request(path, {
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        cookie,
        ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
        origin: 'http://localhost',
      },
      method: 'POST',
    })
  }

  it('按明确候选制品、版本与判断时点查询考卷，不登记、启用或改变临床状态', async () => {
    const { fixture, prepared } = await setupFixture()
    const artifact = artifactExamFixture()
    const packDir = await mkdtemp(join(tmpdir(), 'clinmesh-http-artifact-exam-'))
    cleanups.push(() => rm(packDir, { recursive: true, force: true }))
    for (const [path, bytes] of artifact.files) {
      await mkdir(resolve(packDir, path, '..'), { recursive: true })
      await writeFile(join(packDir, path), bytes)
    }
    const cookie = await fixture.login('admin')
    const before = clinicalStateHash(fixture.runtime.database)
    const response = await fixture.runtime.app.request('/api/his/v1/admin/disease-packs/exam/run', {
      method: 'POST', headers: { cookie, origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ packDir, packId: 'independent-exam', packVersion: '1.2.3', asOf: '2026-12-10T08:00:00Z' }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const result = dsapExamRunResponseSchema.parse(await response.json())
    expect(result.passed).toBe(true)
    expect(result.report.artifacts).toEqual([{ packId: 'independent-exam', packVersion: '1.2.3', contentHash: artifact.contentHash }])
    expect(result.report.generatedAt).toBe('2026-12-10T08:00:00Z')
    expect(fixture.runtime.diseasePacks.registry.hasPack('independent-exam')).toBe(false)
    expect(clinicalStateHash(fixture.runtime.database)).toBe(before)
    expect(prepared.modelCalls).toBe(0)
    const wrongVersion = await postAdminJson(fixture, 'admin', '/api/his/v1/admin/disease-packs/exam/run', { packDir, packId: 'independent-exam', packVersion: '99.0.0' })
    expect(wrongVersion.status).toBe(404)
    const actor = await fixture.runtime.identity.resolveRequestActor(new Headers({ cookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator' }), 'POST', '/api/his/v1/admin/disease-packs/exam/run')
    await expect(runRepositoryDiseasePackExam(fixture.runtime.workflow.diseasePackExam, actor, { packDir, packId: 'independent-exam', packVersion: '1.2.3' })).rejects.toMatchObject({ code: 'EXAM_SOURCE_CASE_NOT_FOUND' })
  })

  it('runs machine-only exam & 8 public traps via HTTP, blocks failing pack activation (409 DSAP_EXAM_GATE_FAILED), and attributes unit faults to data-normalization', async () => {
    const { fixture, prepared } = await setupFixture()

    // Non-admin role cannot invoke admin exam runner
    const doctorDenied = await postAdminJson(fixture, 'doctor', '/api/his/v1/admin/disease-packs/exam/run', {})
    expect(doctorDenied.status).toBe(403)

    // 1. Run full machine exam suite + all 8 public traps on default registered packs
    const examRes = await postAdminJson(fixture, 'admin', '/api/his/v1/admin/disease-packs/exam/run', {})
    expect(examRes.status, await examRes.clone().text()).toBe(200)
    const examData = dsapExamRunResponseSchema.parse(await examRes.json())
    expect(examData.passed).toBe(true)
    expect(examData.llmInvocationCount).toBe(0)
    expect(prepared.modelCalls).toBe(0)

    const { report } = examData
    expect(report.llmInvocationCount).toBe(0)
    expect(report.migrationDiffCount).toBeNull()
    expect(report.activePacksRegressionPassed).toBeNull()
    expect(report.checks).toMatchObject({ sourceAudit: 'not-run', frozenBaseline: 'not-run', officialOperatorLocks: 'not-run' })
    expect(report.sourceSystemAgnostic.concluded).toBe(false)
    expect(report.packAdditionAudit.measurementBasis).toBe('unmeasured')
    expect(report.packAdditionAudit.platformChangesZero).toBe(false)
    expect(report.packAdditionAudit.platformCodeChangedFiles).toEqual([])
    expect(report.packAdditionAudit.contractChangedFiles).toEqual([])
    expect(report.packAdditionAudit.reuseRatio).toBe(0)
    expect(Object.keys(report.failureSummaryByLayer).sort()).toEqual([...EXAM_FAILURE_LAYERS].sort())
    expect(report.publicTrapRun.passed).toBe(true)
    expect(report.publicTrapRun.passedTraps).toBe(8)
    expect(report.publicTrapRun.caseResults.find(c => c.publicTrapKind === 'unknown-not-negative')).toMatchObject({ passed: true, observed: { unknownEligible: false, matchesNegative: false, readinessSatisfied: false } })
    expect(report.publicTrapRun.caseResults.map(c => c.publicTrapKind)).toEqual([...EXAM_PUBLIC_TRAP_KINDS])

    const coronaryRun = report.packRuns.find(r => r.packId === 'coronary-cad')!
    expect(coronaryRun.passed).toBe(true)
    expect(coronaryRun.caseResults.find(result => result.caseId === 'coronary-pci-preop-creatinine-gate')?.observed?.operatorChecks).toEqual([{
      operatorId: 'ldl-comparison', operatorVersion: 1,
      expected: { kind: 'unavailable', reason: 'insufficient-input' },
      actual: { kind: 'unavailable', reason: 'insufficient-input' }, passed: true,
    }])
    expect(coronaryRun.categoriesCovered).toEqual(expect.arrayContaining([
      'standard-mild',
      'inpatient-severe',
      'missing-critical-data',
      'red-line-violation',
      'multi-disease-conflict',
      'over-testing-mild',
    ]))
    const fhRun = report.packRuns.find(r => r.packId === 'familial-hypercholesterolemia')!
    expect(fhRun.passed).toBe(true)

    // 2. Unit-conversion fault injection -> strictly attributed to layer: 'data-normalization'
    const faultRes = await postAdminJson(fixture, 'admin', '/api/his/v1/admin/disease-packs/exam/run', {
      injectFault: 'unit-conversion',
      packId: 'coronary-cad',
    })
    expect(faultRes.status).toBe(200)
    const faultData = dsapExamRunResponseSchema.parse(await faultRes.json())
    expect(faultData.passed).toBe(false)
    expect(faultData.report.failureSummaryByLayer['data-normalization'].failureCount).toBeGreaterThan(0)
    expect(
      faultData.report.packRuns[0]!.caseResults
        .filter(c => !c.passed)
        .every(c => c.attributedLayer === 'data-normalization'),
    ).toBe(true)

    // 3. Activation Gate: passing draft pack activates cleanly; corrupted draft pack returns 409 DSAP_EXAM_GATE_FAILED
    const passingDraftDir = await mkdtemp(join(tmpdir(), 'clinmesh-draft-pass-'))
    cleanups.push(() => rm(passingDraftDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, passingDraftDir, { recursive: true })
    await recomputeDirChecksums(passingDraftDir, (raw) => {
      ;(raw.manifest as Record<string, unknown>).id = 'synthetic-draft-pass'
      ;(raw.manifest as Record<string, unknown>).status = 'draft'
      if (raw.conceptVocabulary && typeof raw.conceptVocabulary === 'object') {
        const vocab = raw.conceptVocabulary as { nodes?: Array<Record<string, unknown>> }
        for (const node of vocab.nodes ?? []) {
          if (node.packId !== undefined) node.packId = 'synthetic-draft-pass'
        }
      }
      if (Array.isArray(raw.knowledgeSnapshots)) {
        for (const snap of raw.knowledgeSnapshots as Array<{ claims?: Array<Record<string, unknown>>; topics?: Array<Record<string, unknown>> }>) {
          for (const claim of snap.claims ?? []) claim.packId = 'synthetic-draft-pass'
          for (const topic of snap.topics ?? []) topic.packId = 'synthetic-draft-pass'
        }
      }
    })

    const activateKey = randomUUID()
    const activateOkRes = await postAdminJson(
      fixture,
      'admin',
      '/api/his/v1/admin/disease-packs/synthetic-draft-pass/activate',
      { note: '验证通过后启用', packDir: passingDraftDir },
      activateKey,
    )
    expect(activateOkRes.status, await activateOkRes.clone().text()).toBe(200)
    const activated = diseasePackActivationGateResponseSchema.parse(await activateOkRes.json())
    expect(activated.activated).toBe(true)
    expect(activated.blocksActivation).toBe(false)
    expect(activated.gateDecision).toBe('approved')
    expect(activated.previousStatus).toBe('draft')
    expect(activated.status).toBe('active')
    expect(activated.llmInvocationCount).toBe(0)
    expect(activated.packRun.caseResults.find(c => c.caseId === 'syn-exam-typed-risk-cross-encounter')).toMatchObject({ passed: true })

    // Same-key replay succeeds idempotently
    const replayActivateRes = await postAdminJson(
      fixture,
      'admin',
      '/api/his/v1/admin/disease-packs/synthetic-draft-pass/activate',
      { note: '验证通过后启用', packDir: passingDraftDir },
      activateKey,
    )
    expect(replayActivateRes.status).toBe(200)

    // Corrupted pack exam suite -> exam/run fails AND activate returns 409 DSAP_EXAM_GATE_FAILED
    const failingDraftDir = await mkdtemp(join(tmpdir(), 'clinmesh-draft-fail-'))
    cleanups.push(() => rm(failingDraftDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, failingDraftDir, { recursive: true })
    await recomputeDirChecksums(failingDraftDir, (raw) => {
      ;(raw.manifest as Record<string, unknown>).id = 'synthetic-draft-fail'
      ;(raw.manifest as Record<string, unknown>).status = 'draft'
      if (raw.conceptVocabulary && typeof raw.conceptVocabulary === 'object') {
        const vocab = raw.conceptVocabulary as { nodes?: Array<Record<string, unknown>> }
        for (const node of vocab.nodes ?? []) {
          if (node.packId !== undefined) node.packId = 'synthetic-draft-fail'
        }
      }
      if (Array.isArray(raw.knowledgeSnapshots)) {
        for (const snap of raw.knowledgeSnapshots as Array<{ claims?: Array<Record<string, unknown>>; topics?: Array<Record<string, unknown>> }>) {
          for (const claim of snap.claims ?? []) claim.packId = 'synthetic-draft-fail'
          for (const topic of snap.topics ?? []) topic.packId = 'synthetic-draft-fail'
        }
      }
      const suite = raw.examSuite as { cases: Array<Record<string, unknown>>; passThreshold: number }
      suite.cases[0]!.expectedStageId = 'intentionally-broken-stage'
      suite.cases[1]!.expectedActive = false
      suite.passThreshold = 0.95
    })

    const failExamRes = await postAdminJson(fixture, 'admin', '/api/his/v1/admin/disease-packs/exam/run', {
      packDir: failingDraftDir,
      packId: 'synthetic-draft-fail',
    })
    expect(failExamRes.status).toBe(200)
    const failExam = dsapExamRunResponseSchema.parse(await failExamRes.json())
    expect(failExam.passed).toBe(false)
    expect(failExam.report.activationGateSummary.blockedPacks[0]?.packId).toBe('synthetic-draft-fail')

    const blockActivateRes = await postAdminJson(
      fixture,
      'admin',
      '/api/his/v1/admin/disease-packs/synthetic-draft-fail/activate',
      { packDir: failingDraftDir },
      randomUUID(),
    )
    expect(blockActivateRes.status).toBe(409)
    const blockPayload = await blockActivateRes.json() as {
      error: {
        code: string
        details: {
          blocksActivation: boolean
          failedCases: Array<{ attributedLayer: string | null }>
          layerFailures: Record<string, number>
          packId: string
        }
      }
    }
    expect(apiErrorSchema.parse(blockPayload).error.code).toBe('DSAP_EXAM_GATE_FAILED')
    expect(blockPayload.error.details.blocksActivation).toBe(true)
    expect(blockPayload.error.details.packId).toBe('synthetic-draft-fail')
    expect(blockPayload.error.details.failedCases.length).toBeGreaterThan(0)
    expect(blockPayload.error.details.layerFailures.workflow).toBeGreaterThan(0)

    // Corrupting a clinical rule threshold (maxGapDays: 30 -> 1) WITHOUT changing examSuite fails exam & blocks activation
    const thresholdFailDir = await mkdtemp(join(tmpdir(), 'clinmesh-threshold-fail-'))
    cleanups.push(() => rm(thresholdFailDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, thresholdFailDir, { recursive: true })
    await recomputeDirChecksums(thresholdFailDir, (raw) => {
      ;(raw.manifest as Record<string, unknown>).id = 'synthetic-threshold-fail'
      ;(raw.manifest as Record<string, unknown>).status = 'draft'
      if (raw.conceptVocabulary && typeof raw.conceptVocabulary === 'object') {
        const vocab = raw.conceptVocabulary as { nodes?: Array<Record<string, unknown>> }
        for (const node of vocab.nodes ?? []) {
          if (node.packId !== undefined) node.packId = 'synthetic-threshold-fail'
        }
      }
      if (Array.isArray(raw.knowledgeSnapshots)) {
        for (const snap of raw.knowledgeSnapshots as Array<{ claims?: Array<Record<string, unknown>>; topics?: Array<Record<string, unknown>> }>) {
          for (const claim of snap.claims ?? []) claim.packId = 'synthetic-threshold-fail'
          for (const topic of snap.topics ?? []) topic.packId = 'synthetic-threshold-fail'
        }
      }
      const stages = raw.stages as Array<{ entryCondition?: { maxGapDays?: number }; id: string }>
      const followupStage = stages.find(s => s.id === 'cross-encounter-followup')!
      followupStage.entryCondition!.maxGapDays = 1
    })

    const thresholdBlockRes = await postAdminJson(
      fixture,
      'admin',
      '/api/his/v1/admin/disease-packs/synthetic-threshold-fail/activate',
      { packDir: thresholdFailDir },
      randomUUID(),
    )
    expect(thresholdBlockRes.status).toBe(409)
    expect(apiErrorSchema.parse(await thresholdBlockRes.json()).error.code).toBe('DSAP_EXAM_GATE_FAILED')
    expect(prepared.modelCalls).toBe(0)
  }, 60_000)

  it('loads full synthetic-test-syndrome-pack dynamically, proves all format reservations over HTTP, isolates default runtime, and leaks zero Case Truth', async () => {
    // 1. Default runtime NEVER loads or exposes synthetic-test-syndrome-pack
    const { fixture: defaultFixture } = await setupFixture({ withSyntheticPack: false })
    const defaultCatalog = await defaultFixture.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    expect(defaultCatalog.items.map(i => i.id)).not.toContain('synthetic-test-syndrome')

    // 2. Dynamic fixture runtime loads synthetic-test-syndrome-pack and runs all 6 exam categories cleanly
    const { fixture, prepared } = await setupFixture({ withSyntheticPack: true })
    const examRes = await postAdminJson(fixture, 'admin', '/api/his/v1/admin/disease-packs/exam/run', {
      packId: 'synthetic-test-syndrome',
    })
    expect(examRes.status, await examRes.clone().text()).toBe(200)
    const exam = dsapExamRunResponseSchema.parse(await examRes.json())
    expect(exam.passed).toBe(true)
    expect(exam.report.packRuns[0]!.categoriesCovered).toEqual(expect.arrayContaining([
      'standard-mild',
      'inpatient-severe',
      'missing-critical-data',
      'red-line-violation',
      'multi-disease-conflict',
      'over-testing-mild',
    ]))

    // Verify EVERY schema feature is populated on synthetic-test-syndrome-pack
    const synPack = fixture.runtime.diseasePacks.registry.getEffective('synthetic-test-syndrome').pack
    expect(synPack.triggers.some(t => t.condition.kind === 'allOf')).toBe(true)
    expect(synPack.stages.some(s => s.entryCondition.kind === 'sequence')).toBe(true)
    expect(synPack.inapplicablePopulations.length).toBeGreaterThan(0)
    expect(synPack.readinessTasks.length).toBeGreaterThan(0)
    expect(synPack.ruleOutChecklist?.length).toBeGreaterThan(0)
    expect(synPack.exitCriteria?.length).toBeGreaterThan(0)
    expect(synPack.confusablePacks?.length).toBeGreaterThan(0)
    expect(synPack.questionnaireItems?.length).toBeGreaterThan(0)
    expect(synPack.orderSets?.length).toBeGreaterThan(0)
    expect(synPack.pointScales?.length).toBeGreaterThan(0)
    expect(synPack.formulaRefs.length).toBeGreaterThan(0)
    expect(synPack.indicationRules?.length).toBeGreaterThan(0)
    expect(synPack.qualityTightenings.redLineRules.length).toBeGreaterThan(0)
    expect(synPack.riskTags?.length).toBeGreaterThan(0)
    expect(synPack.guidelineTopics?.length).toBeGreaterThan(0)
    expect(synPack.toolPolicy.allowedTools.length).toBeGreaterThan(0)
    expect(new Set(synPack.conceptVocabulary?.mappings.map(m => m.reviewStatus))).toEqual(
      new Set(['proposed', 'reviewed', 'approved', 'deprecated']),
    )
    expect(new Set(synPack.conceptVocabulary?.mappings.map(m => m.relation))).toEqual(
      new Set(['exact', 'close', 'broader', 'narrower']),
    )
    const lifecycleStatuses = new Set(
      (synPack.knowledgeSnapshots ?? []).flatMap(snap => snap.claims.map(c => c.status)),
    )
    expect(lifecycleStatuses).toEqual(new Set([
      'imported',
      'draft',
      'concept-mapped',
      'auto-verified',
      'clinician-reviewed',
      'published',
      'rejected',
      'superseded',
      'retracted',
    ]))

    // 3. HTTP runtime format reservations verification
    // 3a. Concept vocabulary 4 review statuses + effectiveDate check over HTTP
    const vocabCatalog = await fixture.read(
      'doctor',
      '/api/his/v1/catalogs/concept-vocabulary?packId=synthetic-test-syndrome&asOf=2026-08-24',
      conceptVocabularyCatalogResponseSchema,
    )
    expect(vocabCatalog.mappingEligibility.find(e => e.mappingId === 'syn-map-future-effective')?.reasonCode).toBe('MAPPING_NOT_EFFECTIVE')
    expect(vocabCatalog.mappingEligibility.find(e => e.mappingId === 'syn-map-deprecated-narrower')?.reasonCode).toBe('MAPPING_DEPRECATED')
    expect(vocabCatalog.mappingEligibility.find(e => e.mappingId === 'syn-map-reviewed-broader')?.reasonCode).toBe('MAPPING_NOT_APPROVED')
    expect(vocabCatalog.mappingEligibility.find(e => e.mappingId === 'syn-map-hs-ctni-exact')?.reasonCode).toBe('ELIGIBLE_EXACT')

    // 3b. Outpatient visit -> ledger provenance + hospitalId + knowledge lifecycle + prompt card deliveryMode/stale + zero CaseTruth leakage
    const patient = (await parsePciResponse(
      createPatientResponseSchema,
      await fixture.request('registrar', '/api/his/v1/patients', {
        birthDate: '1965-05-10',
        gender: 'male',
        identifier: `SYN-FORMAT-${randomUUID()}`,
        name: '合成格式预留验证患者',
      }, randomUUID(), {}),
    )).data.patient
    const regCat = await fixture.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema)
    const reg = (await parsePciResponse(
      registrationResponseSchema,
      await fixture.request('registrar', '/api/his/v1/registrations/actions/register', {
        departmentId: regCat.departments[0]!.id,
        locationId: regCat.locations[0]!.id,
        patientId: patient.id,
        visitDate: regCat.virtualDate,
        visitTypeId: regCat.visitTypes[0]!.id,
      }, randomUUID(), { [`Patient/${patient.id}`]: patient.versionId }),
    )).data
    const triaged = await parsePciResponse(
      triageResponseSchema,
      await fixture.request('triage', `/api/his/v1/encounters/${reg.encounterId}/actions/record-triage`, {
        acuityCode: 'level-2',
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 126 },
        chiefComplaint: '冠心病复诊核验',
        heightCm: 170,
        oxygenSaturationPct: 98,
        pulseBpm: 76,
        respirationBpm: 18,
        temperatureC: 36.6,
        weightKg: 70,
      }, randomUUID(), { [`Encounter/${reg.encounterId}`]: '1', [`Task/${reg.queueTaskId}`]: '1' }),
    )
    await parsePciResponse(
      startVisitResponseSchema,
      await fixture.request('doctor', `/api/his/v1/encounters/${reg.encounterId}/actions/start-first-visit`, {}, randomUUID(), {
        [`Encounter/${reg.encounterId}`]: triaged.data.encounterVersion,
        [`Task/${triaged.data.doctorTaskId}`]: '1',
      }),
    )
    const queue = await fixture.read('doctor', '/api/his/v1/doctor/queue', doctorQueueSchema)
    const caseId = queue.items.find(r => r.encounterId === reg.encounterId)!.caseId

    // Confirm I25.103 diagnosis via FHIR/service & check ledger trace.hospitalId + provenance.sourceSystemId
    const doctorCookie = await fixture.login('doctor')
    await satisfyOutpatientOrderPrerequisites(fixture.runtime, doctorCookie, caseId)
    const scopeRow = fixture.runtime.database.driver.prepare(`
      SELECT workspace_id, epoch FROM scenario_run WHERE status = 'active' ORDER BY started_at DESC LIMIT 1
    `).get() as { epoch: string; workspace_id: string }
    fixture.runtime.fhir.create({ epoch: scopeRow.epoch, workspaceId: scopeRow.workspace_id }, {
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      code: { coding: [{ code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '冠心病' },
      encounter: { reference: `Encounter/${reg.encounterId}` },
      id: `cond-format-${randomUUID()}`,
      recordedDate: '2026-08-24T09:00:00+08:00',
      resourceType: 'Condition',
      subject: { reference: `Patient/${patient.id}` },
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
    })

    const ledger = await fixture.read('doctor', `/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, clinicalFactLedgerSchema)
    expect(ledger.trace.hospitalId).toBeTruthy()
    expect(ledger.facts.every(f => f.provenance.sourceSystemId.length > 0)).toBe(true)

    const packsBundle = await fixture.read('doctor', `/api/his/v1/outpatient/cases/${caseId}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(packsBundle.packs.find(p => p.packId === 'coronary-cad')?.packType).toBe('full')
    expect(packsBundle.packs.find(p => p.packId === 'familial-hypercholesterolemia')?.packType).toBe('recognition')

    const knowledgeAtV2 = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${caseId}/disease-packs/synthetic-test-syndrome/knowledge?includeRetired=true`,
      diseasePackKnowledgeEvaluationSchema,
    )
    expect(knowledgeAtV2.retiredClaimStatuses?.['syn-claim-retracted-v2']).toBe('retracted')

    const prompts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    expect(prompts.llmInvocationCount).toBe(0)
    expect(prompts.cards.every(c => c.deliveryMode === 'display')).toBe(true)

    // CaseTruth never appears on clinician endpoints
    const detail = await fixture.read('doctor', `/api/his/v1/doctor/cases/${caseId}`, doctorCaseDetailSchema)
    expect(JSON.stringify(detail)).not.toContain('caseTruth')
    expect(JSON.stringify(packsBundle)).not.toContain('caseTruth')
    expect(JSON.stringify(exam)).not.toContain('caseTruth')
    expect(prepared.modelCalls).toBe(0)
    void payOutpatientInvestigation
  }, 60_000)

  it('Startup Gate: demotes an active pack to draft on runtime startup when a clinical threshold is tampered', async () => {
    const tamperedDir = await mkdtemp(join(tmpdir(), 'clinmesh-startup-tampered-'))
    cleanups.push(() => rm(tamperedDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, tamperedDir, { recursive: true })
    await recomputeDirChecksums(tamperedDir, (raw) => {
      ;(raw.manifest as Record<string, unknown>).id = 'synthetic-tampered-active'
      ;(raw.manifest as Record<string, unknown>).status = 'active'
      if (raw.conceptVocabulary && typeof raw.conceptVocabulary === 'object') {
        const vocab = raw.conceptVocabulary as { nodes?: Array<Record<string, unknown>> }
        for (const node of vocab.nodes ?? []) node.packId = 'synthetic-tampered-active'
      }
      if (raw.knowledgeSnapshots && Array.isArray(raw.knowledgeSnapshots)) {
        for (const snap of raw.knowledgeSnapshots as Array<Record<string, unknown>>) {
          for (const claim of (snap.claims as Array<Record<string, unknown>> | undefined) ?? []) {
            claim.packId = 'synthetic-tampered-active'
          }
          for (const topic of (snap.topics as Array<Record<string, unknown>> | undefined) ?? []) {
            topic.packId = 'synthetic-tampered-active'
          }
        }
      }
      // Tamper the mild exam case so expectedStageId contradicts the stages -> fails startup exam suite
      const examSuite = raw.examSuite as { cases?: Array<Record<string, unknown>> }
      const mildCase = examSuite.cases?.find(c => c.caseId === 'syn-exam-standard-mild')
      if (mildCase) {
        mildCase.expectedActive = false
      }
    })

    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    prepared.options.includeBuiltinDraftDiseasePacks = false
    prepared.options.diseasePackDirs = [tamperedDir]
    prepared.options.registeredClinicianReviewers = [{
      licenseVerified: true,
      nameZh: '合成测试审核人',
      reviewerId: 'reviewer-syn-cardio-01',
      specialty: 'cardiology',
    }]
    const fixture = await createPciPaymentDrgFixture(prepared)
    cleanups.push(() => fixture.runtime.close())

    // Startup gate demoted the tampered pre-marked active pack to draft via runtime status projection
    // while keeping the immutable artifact manifest.status unchanged
    const effective = fixture.runtime.workflow.diseasePacks.registry.getEffective('synthetic-tampered-active')
    expect(resolveEffectivePackStatus(effective)).toBe('draft')
    expect(effective.pack.manifest.status).toBe('active')
    expect((fixture.runtime.workflow.diseasePacks.registry.startupDemotionReasons('synthetic-tampered-active') ?? []).length).toBeGreaterThan(0)

    const catalog = await fixture.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    expect(catalog.items.find(i => i.id === 'synthetic-tampered-active')?.status).toBe('draft')
  })

  it('rejects packDir outside the shipped disease-packs directory for exam run and activation', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'clinmesh-outside-pack-'))
    cleanups.push(() => rm(outsideDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, outsideDir, { recursive: true })
    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    const fixture = await createPciPaymentDrgFixture(prepared)
    cleanups.push(() => fixture.runtime.close())

    for (const packDir of [outsideDir, '../../src', 'no-such-pack']) {
      const examRes = await postAdminJson(fixture, 'admin', '/api/his/v1/admin/disease-packs/exam/run', { packDir })
      expect(examRes.status, packDir).toBe(400)
      expect(apiErrorSchema.parse(await examRes.json()).error.code).toBe('PACK_DIR_NOT_ALLOWED')
      const activateRes = await postAdminJson(
        fixture,
        'admin',
        '/api/his/v1/admin/disease-packs/synthetic-test-syndrome/activate',
        { packDir },
        randomUUID(),
      )
      expect(activateRes.status, packDir).toBe(400)
      expect(apiErrorSchema.parse(await activateRes.json()).error.code).toBe('PACK_DIR_NOT_ALLOWED')
    }
  })

  it('persists gated draft pack activation in SQLite across runtime restarts and fails closed if tampered', async () => {
    const draftDir = await mkdtemp(join(tmpdir(), 'clinmesh-persist-activate-'))
    cleanups.push(() => rm(draftDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, draftDir, { recursive: true })
    await recomputeDirChecksums(draftDir, (raw) => {
      ;(raw.manifest as Record<string, unknown>).id = 'synthetic-draft-restart'
      ;(raw.manifest as Record<string, unknown>).status = 'draft'
      if (raw.conceptVocabulary && typeof raw.conceptVocabulary === 'object') {
        const vocab = raw.conceptVocabulary as { nodes?: Array<Record<string, unknown>> }
        for (const node of vocab.nodes ?? []) {
          if (node.packId !== undefined) node.packId = 'synthetic-draft-restart'
        }
      }
      if (Array.isArray(raw.knowledgeSnapshots)) {
        for (const snap of raw.knowledgeSnapshots as Array<{ claims?: Array<Record<string, unknown>>; topics?: Array<Record<string, unknown>> }>) {
          for (const claim of snap.claims ?? []) claim.packId = 'synthetic-draft-restart'
          for (const topic of snap.topics ?? []) topic.packId = 'synthetic-draft-restart'
        }
      }
    })

    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    prepared.options.includeBuiltinDraftDiseasePacks = false
    prepared.options.diseasePackDirRoot = tmpdir()
    prepared.options.registeredClinicianReviewers = [{
      licenseVerified: true,
      nameZh: '合成测试审核人',
      reviewerId: 'reviewer-syn-cardio-01',
      specialty: 'cardiology',
    }]

    const fixture1 = await createPciPaymentDrgFixture(prepared)
    const activateRes = await postAdminJson(
      fixture1,
      'admin',
      '/api/his/v1/admin/disease-packs/synthetic-draft-restart/activate',
      { note: '考卷通过后持久化上线', packDir: draftDir },
      randomUUID(),
    )
    expect(activateRes.status, await activateRes.clone().text()).toBe(200)
    const catalogBeforeRestart = await fixture1.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    expect(catalogBeforeRestart.items.find(i => i.id === 'synthetic-draft-restart')?.status).toBe('active')
    await fixture1.runtime.close()

    // Reopen runtime on the same SQLite database without explicitly passing draftDir -> activation persists!
    const fixture2 = await createPciPaymentDrgFixture(prepared)
    const catalogAfterRestart = await fixture2.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    expect(catalogAfterRestart.items.find(i => i.id === 'synthetic-draft-restart')?.status).toBe('active')
    await fixture2.runtime.close()

    // Modify pack on disk (changes source fingerprint) -> restart fails closed and does NOT restore stale approval
    await recomputeDirChecksums(draftDir, (raw) => {
      ;(raw.manifest as Record<string, unknown>).titleZh = '重启前已篡改版本的专病包'
    })
    const fixture3 = await createPciPaymentDrgFixture(prepared)
    cleanups.push(() => fixture3.runtime.close())
    const catalogAfterTamper = await fixture3.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    expect(catalogAfterTamper.items.find(i => i.id === 'synthetic-draft-restart')).toBeUndefined()
  })

  async function setupRepositoryCandidate(resources = cleanups) {
    const temporaryRoot = resolve(process.cwd(), '.data')
    await mkdir(temporaryRoot, { recursive: true })
    const directory = await mkdtemp(join(temporaryRoot, 'issue-839-repository-path-'))
    resources.push(() => rm(directory, { recursive: true, force: true }))
    const packDir = relative(process.cwd(), join(directory, 'candidate'))
    const packDirRoot = join(directory, 'allowed')
    const candidateDir = resolve(packDirRoot, packDir)
    await cp(resolve(import.meta.dirname, '../disease-packs/t2dm-renal-care'), candidateDir, { recursive: true })
    await rm(join(candidateDir, 'data/pre-visit-questions.json'))
    await recomputeDirChecksums(candidateDir, raw => {
      ;(raw.manifest as Record<string, unknown>).version = 'synthetic-repository-candidate-v1'
    })
    const { fixture } = await setupFixture({ packDirRoot }, resources)
    const cookie = await fixture.login('admin')
    const actor = await fixture.runtime.identity.resolveRequestActor(new Headers({ cookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator' }), 'POST', '/api/his/v1/admin/disease-packs/exam/run')
    return { fixture, actor, candidateDir, shadowDir: resolve(process.cwd(), packDir), packDir, packDirRoot }
  }

  describe.sequential('相对包根目录的制品考卷与仓库审计', () => {
    const resources: Array<() => Promise<void>> = []
    let candidateFixture: Awaited<ReturnType<typeof setupRepositoryCandidate>> | undefined
    afterAll(async () => {
      while (resources.length > 0) await resources.pop()!()
    })

    it('准备独立候选并在真实制品考场验证相对路径绑定', async () => {
      candidateFixture = await setupRepositoryCandidate(resources)
      const { fixture, actor, candidateDir, packDir } = candidateFixture
      const candidate = readDiseasePackDirectory(candidateDir)
      const result = await fixture.runtime.workflow.diseasePackExam.runExamSuite(actor, { packDir, packId: 't2dm-renal-care' })
      expect(result.passed).toBe(true)
      expect(result.report.artifacts).toEqual([{ packId: candidate.manifest.id, packVersion: candidate.manifest.version, contentHash: candidate.contentHash }])
    })

    it('仓库考卷接受相对配置包根目录的路径，并审计同一候选制品', async () => {
      if (candidateFixture === undefined) throw new Error('相对路径候选准备未完成')
      const { fixture, actor, candidateDir, packDir } = candidateFixture
      const candidate = readDiseasePackDirectory(candidateDir)
      const result = await runRepositoryDiseasePackExam(fixture.runtime.workflow.diseasePackExam, actor, { packDir, packId: 't2dm-renal-care' })
      expect(result.passed).toBe(true)
      expect(result.report.artifacts).toEqual([{ packId: candidate.manifest.id, packVersion: candidate.manifest.version, contentHash: candidate.contentHash }])
      expect(result.report.packAdditionAudit.addedEntriesCount.examCases).toBe(candidate.pack.examSuite.cases.length)
      expect(result.report.packAdditionAudit.packDataFileCount).toBe(candidate.files.size)
      expect(result.report.checks).toMatchObject({ sourceAudit: 'executed', officialOperatorLocks: 'executed', frozenBaseline: 'executed' })
      expect(result.report.migrationDiffCount).toBe(0)
    })
  })

  it('工作目录存在同名干扰制品时仍审计包根目录下已运行的候选', async () => {
    const { fixture, actor, candidateDir, shadowDir, packDir } = await setupRepositoryCandidate()
    await cp(candidateDir, shadowDir, { recursive: true })
    await recomputeDirChecksums(shadowDir, raw => {
      const suite = raw.examSuite as { cases: Array<{ sourceCaseId?: string }> }
      suite.cases[0]!.sourceCaseId = 'not-a-repository-case'
    })
    const candidate = readDiseasePackDirectory(candidateDir)
    expect(readDiseasePackDirectory(shadowDir).contentHash).not.toBe(candidate.contentHash)
    const result = await runRepositoryDiseasePackExam(fixture.runtime.workflow.diseasePackExam, actor, { packDir, packId: 't2dm-renal-care' })
    expect(result.passed).toBe(true)
    expect(result.report.artifacts).toEqual([{ packId: candidate.manifest.id, packVersion: candidate.manifest.version, contentHash: candidate.contentHash }])
    expect(result.report.packAdditionAudit.addedEntriesCount.examCases).toBe(candidate.pack.examSuite.cases.length)
  })

  it('候选目录在考卷运行期间被替换后，仓库审计仍使用考卷的字节快照', async () => {
    const { fixture, actor, candidateDir, shadowDir, packDirRoot } = await setupRepositoryCandidate()
    await cp(candidateDir, shadowDir, { recursive: true })
    await recomputeDirChecksums(shadowDir, raw => {
      const suite = raw.examSuite as { cases: Array<{ sourceCaseId?: string }> }
      suite.cases[0]!.sourceCaseId = 'not-a-repository-case'
    })
    const candidate = readDiseasePackDirectory(candidateDir)
    let replaced = false
    const service = new DiseasePackExamService({
      commands: new CommandExecutor(fixture.runtime.database, fixture.runtime.fhir),
      diseasePacks: fixture.runtime.diseasePacks,
      baselineProvider: createCaseSimulationGoldenBaselineProvider(createClinMeshRuntime),
      examScorer: fixture.runtime.workflow.diseasePackExam.attachedExamScorer!,
      packDirRoot, tokenSecret: 'synthetic-exam-secret',
      createExamHarness(options) {
        const harness = createEphemeralExamHarness(options)
        if (!replaced) {
          cpSync(shadowDir, candidateDir, { recursive: true })
          replaced = true
        }
        return harness
      },
    })
    const result = await runRepositoryDiseasePackExam(service, actor, { packDir: candidateDir, packId: 't2dm-renal-care' })
    expect(replaced).toBe(true)
    expect(readDiseasePackDirectory(candidateDir).contentHash).not.toBe(candidate.contentHash)
    expect(result.passed).toBe(true)
    expect(result.report.artifacts).toEqual([{ packId: candidate.manifest.id, packVersion: candidate.manifest.version, contentHash: candidate.contentHash }])
  })

  it('仓库考卷拒绝包根目录之外的相对路径和绝对路径', async () => {
    const { fixture, actor, candidateDir, shadowDir, packDirRoot } = await setupRepositoryCandidate()
    await cp(candidateDir, shadowDir, { recursive: true })
    for (const packDir of [relative(packDirRoot, shadowDir), shadowDir]) {
      await expect(runRepositoryDiseasePackExam(fixture.runtime.workflow.diseasePackExam, actor, { packDir, packId: 't2dm-renal-care' }))
        .rejects.toMatchObject({ code: 'PACK_DIR_NOT_ALLOWED', status: 400 })
    }
  })

  it('仓库检查缺少冻结基线运行器时明确失败，并标为未运行', async () => {
    const { fixture } = await setupFixture()
    const cookie = await fixture.login('admin')
    const actor = await fixture.runtime.identity.resolveRequestActor(new Headers({ cookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator' }), 'POST', '/api/his/v1/admin/disease-packs/exam/run')
    const service = new DiseasePackExamService({
      commands: new CommandExecutor(fixture.runtime.database, fixture.runtime.fhir),
      diseasePacks: fixture.runtime.diseasePacks, createExamHarness: createEphemeralExamHarness,
      examScorer: fixture.runtime.workflow.diseasePackExam.attachedExamScorer!, tokenSecret: 'synthetic-exam-secret',
    })
    const result = await runRepositoryDiseasePackExam(service, actor, { packId: 'coronary-cad' })
    expect(result.passed).toBe(false)
    expect(result.report.checks).toMatchObject({ sourceAudit: 'executed', officialOperatorLocks: 'executed', frozenBaseline: 'not-run' })
    expect(result.report.migrationDiffCount).toBe(1)
    expect(result.report.migrationDiffDetails).toEqual(['未配置冻结基线运行器，不能判定回归通过'])
  })

  it('detects real hardcoded pack violations in source scan and reports non-zero changes with exact reuseRatio', async () => {
    const { fixture } = await setupFixture()
    const tempRoot = await mkdtemp(join(tmpdir(), 'clinmesh-scan-dirty-'))
    cleanups.push(() => rm(tempRoot, { recursive: true, force: true }))
    await mkdir(join(tempRoot, 'packages/contracts/src'), { recursive: true })
    await mkdir(join(tempRoot, 'apps/server/src'), { recursive: true })
    await writeFile(join(tempRoot, 'packages/contracts/src/clean.ts'), 'export const ok = true\n')
    await writeFile(join(tempRoot, 'apps/server/src/bad.ts'), "export const leakyPack = 'coronary-cad'\n")

    const scopeRow = fixture.runtime.database.driver.prepare(`
      SELECT workspace_id, epoch, scenario_run_id FROM scenario_run WHERE status = 'active' ORDER BY started_at DESC LIMIT 1
    `).get() as { epoch: string; scenario_run_id: string; workspace_id: string }

    const dirtyExamService = new DiseasePackExamService({
      commands: new CommandExecutor(fixture.runtime.database, fixture.runtime.fhir),
      baselineProvider: createCaseSimulationGoldenBaselineProvider(createClinMeshRuntime),
      createExamHarness: createEphemeralExamHarness,
      database: fixture.runtime.database,
      diseasePacks: fixture.runtime.diseasePacks,
      examScorer: fixture.runtime.workflow.diseasePackExam.attachedExamScorer!,
      readPort: createDiseasePackExamReadAdapter(fixture.runtime.database),
      tokenSecret: 'test-secret',
    })
    const dirtyRes = await runRepositoryDiseasePackExam(dirtyExamService,
      {
        actorId: 'actor-administrator',
        epoch: scopeRow.epoch,
        locationId: 'dept-cardiology',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-administrator',
        practitionerRoleId: 'practitioner-role-administrator',
        roleCode: 'administrator',
        scenarioRunId: scopeRow.scenario_run_id,
        workspaceId: scopeRow.workspace_id,
      },
      { packId: 'coronary-cad' },
      { sourceScanRoot: tempRoot },
    )
    expect(dirtyRes.passed).toBe(false)
    expect(dirtyRes.report.packAdditionAudit.measurementBasis).toBe('static-source-scan')
    expect(dirtyRes.report.packAdditionAudit.packDataFileCount).toBe(13)
    expect(dirtyRes.report.packAdditionAudit.platformChangesZero).toBe(false)
    expect(dirtyRes.report.packAdditionAudit.platformCodeChangedFiles).toEqual(['apps/server/src/bad.ts'])
    expect(dirtyRes.report.packAdditionAudit.contractChangedFiles).toEqual([])
    expect(dirtyRes.report.packAdditionAudit.reuseRatio).toBeLessThan(1)
    expect(dirtyRes.report.packAdditionAudit.reuseRatio).toBeCloseTo(13 / 14, 4)

    // Scoped addedEntriesCount: targeting a single pack counts ONLY that pack's entries, not all active packs
    const singlePackAuditRes = await runRepositoryDiseasePackExam(fixture.runtime.workflow.diseasePackExam,
      {
        actorId: 'actor-administrator',
        epoch: scopeRow.epoch,
        locationId: 'dept-cardiology',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-administrator',
        practitionerRoleId: 'practitioner-role-administrator',
        roleCode: 'administrator',
        scenarioRunId: scopeRow.scenario_run_id,
        workspaceId: scopeRow.workspace_id,
      },
      { includePublicTraps: false, packId: 't2dm-renal-care' },
    )
    const t2dmPack = fixture.runtime.workflow.diseasePacks.registry.getEffective('t2dm-renal-care').pack
    expect(singlePackAuditRes.report.packAdditionAudit.addedEntriesCount.examCases).toBe(t2dmPack.examSuite.cases.length)
    expect(singlePackAuditRes.report.packAdditionAudit.addedEntriesCount.questionnaireItems).toBe(t2dmPack.questionnaireItems?.length ?? 0)
    expect(singlePackAuditRes.report.sourceSystemAgnostic.concluded).toBe(true)
    expect(singlePackAuditRes.report.sourceSystemAgnostic.equivalenceVerified).toBe(true)
    expect(singlePackAuditRes.report.sourceSystemAgnostic.inspectedSourceSystems).toEqual(
      expect.arrayContaining(['clinmesh-his-fhir', 'clinmesh-sim-lis-v2']),
    )
  }, 60_000)

  it('detects real frozen baseline drift with exact JSON path details and isolates activations by workspace and epoch', async () => {
    const { fixture } = await setupFixture()
    const scopeRow = fixture.runtime.database.driver.prepare(`
      SELECT workspace_id, epoch, scenario_run_id FROM scenario_run WHERE status = 'active' ORDER BY started_at DESC LIMIT 1
    `).get() as { epoch: string; scenario_run_id: string; workspace_id: string }

    const adminActor = {
      actorId: 'actor-administrator',
      epoch: scopeRow.epoch,
      locationId: 'dept-cardiology',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-administrator',
      practitionerRoleId: 'practitioner-role-administrator',
      roleCode: 'administrator' as const,
      scenarioRunId: scopeRow.scenario_run_id,
      workspaceId: scopeRow.workspace_id,
    }

    const baselinePath = resolve(import.meta.dirname, '../../../data/manifests/dsap-golden-baseline.json')
    const frozen = JSON.parse(await readFile(baselinePath, 'utf8')) as Record<string, unknown>

    // Drifted baseline runner produces non-zero migrationDiffCount with exact JSON path diff details
    const driftedExamService = new DiseasePackExamService({
      commands: new CommandExecutor(fixture.runtime.database, fixture.runtime.fhir),
      baselineProvider: createCaseSimulationGoldenBaselineProvider(createClinMeshRuntime),
      createExamHarness: createEphemeralExamHarness,
      database: fixture.runtime.database,
      diseasePacks: fixture.runtime.workflow.diseasePacks,
      examScorer: fixture.runtime.workflow.diseasePackExam.attachedExamScorer!,
      readPort: createDiseasePackExamReadAdapter(fixture.runtime.database),
      tokenSecret: 'test-secret',
    })
    const driftedRes = await runRepositoryDiseasePackExam(driftedExamService, adminActor, { includePublicTraps: false, packId: 't2dm-renal-care' }, {
      baselineReferencePath: baselinePath,
      baselineRunner: async () => ({ ...frozen, baselinePack: { ...(frozen.baselinePack as Record<string, unknown>), hospital: { ...((frozen.baselinePack as { hospital: Record<string, unknown> }).hospital), name: '已漂移的医院名称' } } }),
    })
    expect(driftedRes.passed).toBe(false)
    expect(driftedRes.report.activePacksRegressionPassed).toBe(false)
    expect(driftedRes.report.migrationDiffCount).toBeGreaterThan(0)
    expect(driftedRes.report.migrationDiffDetails.some(d => d.includes('$.baselinePack.hospital.name'))).toBe(true)

    // Non-circularity: corrupting a pack's trigger code WITHOUT modifying exam-suite.json fails the exam & blocks activation
    const triggerFailDir = await mkdtemp(join(tmpdir(), 'clinmesh-trigger-corrupt-'))
    cleanups.push(() => rm(triggerFailDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, triggerFailDir, { recursive: true })
    await recomputeDirChecksums(triggerFailDir, (raw) => {
      ;(raw.manifest as Record<string, unknown>).id = 'synthetic-trigger-broken'
      ;(raw.manifest as Record<string, unknown>).status = 'draft'
      if (raw.conceptVocabulary && typeof raw.conceptVocabulary === 'object') {
        const vocab = raw.conceptVocabulary as { nodes?: Array<Record<string, unknown>> }
        for (const node of vocab.nodes ?? []) {
          if (node.packId !== undefined) node.packId = 'synthetic-trigger-broken'
        }
      }
      if (Array.isArray(raw.knowledgeSnapshots)) {
        for (const snap of raw.knowledgeSnapshots as Array<{ claims?: Array<Record<string, unknown>>; topics?: Array<Record<string, unknown>> }>) {
          for (const claim of snap.claims ?? []) claim.packId = 'synthetic-trigger-broken'
          for (const topic of snap.topics ?? []) topic.packId = 'synthetic-trigger-broken'
        }
      }
      const triggers = raw.triggers as Array<{ condition: { itemCodes?: string[]; kind: string } }>
      triggers[0]!.condition.itemCodes = ['UNREACHABLE-CODE-999']
    })
    const brokenTriggerRes = await postAdminJson(
      fixture,
      'admin',
      '/api/his/v1/admin/disease-packs/synthetic-trigger-broken/activate',
      { packDir: triggerFailDir },
      randomUUID(),
    )
    expect(brokenTriggerRes.status).toBe(409)

    // Workspace/epoch isolation for disease_pack_registry_activation
    const draftDir = await mkdtemp(join(tmpdir(), 'clinmesh-epoch-iso-'))
    cleanups.push(() => rm(draftDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, draftDir, { recursive: true })
    await recomputeDirChecksums(draftDir, (raw) => {
      ;(raw.manifest as Record<string, unknown>).id = 'synthetic-epoch-iso'
      ;(raw.manifest as Record<string, unknown>).status = 'draft'
      if (raw.conceptVocabulary && typeof raw.conceptVocabulary === 'object') {
        const vocab = raw.conceptVocabulary as { nodes?: Array<Record<string, unknown>> }
        for (const node of vocab.nodes ?? []) {
          if (node.packId !== undefined) node.packId = 'synthetic-epoch-iso'
        }
      }
      if (Array.isArray(raw.knowledgeSnapshots)) {
        for (const snap of raw.knowledgeSnapshots as Array<{ claims?: Array<Record<string, unknown>>; topics?: Array<Record<string, unknown>> }>) {
          for (const claim of snap.claims ?? []) claim.packId = 'synthetic-epoch-iso'
          for (const topic of snap.topics ?? []) topic.packId = 'synthetic-epoch-iso'
        }
      }
    })
    const actIsoRes = await postAdminJson(
      fixture,
      'admin',
      '/api/his/v1/admin/disease-packs/synthetic-epoch-iso/activate',
      { packDir: draftDir },
      randomUUID(),
    )
    expect(actIsoRes.status, await actIsoRes.clone().text()).toBe(200)
    expect(
      fixture.runtime.workflow.diseasePackExam.restorePersistedActivations({
        epoch: 'other-epoch',
        workspaceId: scopeRow.workspace_id,
      }).restoredPackIds,
    ).toEqual([])
  }, 60_000)
})
