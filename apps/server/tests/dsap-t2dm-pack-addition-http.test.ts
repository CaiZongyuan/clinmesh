import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { diseasePackCatalogListSchema, diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { dsapExamRunResponseSchema } from '@clinmesh/contracts/disease-pack-exam'
import { SIMULATION_TRIAL_DISCLAIMER_ZH } from '@clinmesh/contracts/knowledge-claims'
import { orderSetDraftBundleSchema, orderSetTemplateListSchema } from '@clinmesh/contracts/order-set-templates'
import {
  PRACTITIONER_ROLE_HEADER,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { runRepositoryDiseasePackExam } from '../src/disease-pack-repository-exam.ts'
import { DiseasePackRegistry, computeDiseasePackContentHash } from '../src/modules/clinical-evidence/index.ts'
import { listGuidelineTopicDefinitions, type GuidelineDocument } from '../src/modules/cds/index.ts'
import { listHospitalGeneralLabPanels } from '../src/modules/pharmacy/index.ts'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { findHardcodedPackIdViolations } from '../../../scripts/verify/verify-no-hardcoded-pack-ids.ts'
import {
  createPciPaymentDrgFixture,
  parsePciResponse,
  preparePciPaymentDrgFixture,
  adoptVisitPack,
  type PciPaymentDrgFixture,
} from './fixtures/pci-payment-drg.ts'

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

function currentScope(fixture: PciPaymentDrgFixture) {
  const row = fixture.runtime.database.driver.prepare(`
    SELECT workspace_id, epoch FROM scenario_run
    WHERE status = 'active'
    ORDER BY started_at DESC LIMIT 1
  `).get() as { epoch: string; workspace_id: string }
  const timeRow = fixture.runtime.database.driver.prepare(`
    SELECT virtual_time FROM scenario_epoch_state
    WHERE workspace_id = ? AND epoch = ?
  `).get(row.workspace_id, row.epoch) as { virtual_time: string }
  return { epoch: row.epoch, virtualTime: timeRow.virtual_time, workspaceId: row.workspace_id }
}

async function createOutpatientPatient(fixture: PciPaymentDrgFixture, label = '糖尿病肾病评估患者') {
  return (await parsePciResponse(
    createPatientResponseSchema,
    await fixture.request('registrar', '/api/his/v1/patients', {
      birthDate: '1966-05-12',
      gender: 'male',
      identifier: `SYN-DM-${randomUUID()}`,
      name: `${label}-${randomUUID().slice(0, 6)}`,
    }, randomUUID(), {}),
  )).data.patient
}

async function startOutpatientVisitForPatient(
  fixture: PciPaymentDrgFixture,
  patient: { id: string; versionId: string },
  chiefComplaint: string,
) {
  const catalog = await fixture.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema)
  const registered = (await parsePciResponse(
    registrationResponseSchema,
    await fixture.request('registrar', '/api/his/v1/registrations/actions/register', {
      departmentId: catalog.departments[0]!.id,
      locationId: catalog.locations[0]!.id,
      patientId: patient.id,
      visitDate: catalog.virtualDate,
      visitTypeId: catalog.visitTypes[0]!.id,
    }, randomUUID(), {
      [`Patient/${patient.id}`]: patient.versionId,
    }),
  )).data

  const triaged = await parsePciResponse(
    triageResponseSchema,
    await fixture.request('triage', `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
      acuityCode: 'level-3',
      bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
      chiefComplaint,
      heightCm: 170,
      oxygenSaturationPct: 98,
      pulseBpm: 76,
      respirationBpm: 18,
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
  const item = queue.items.find(row => row.encounterId === registered.encounterId)!
  const detail = await fixture.read('doctor', `/api/his/v1/doctor/cases/${item.caseId}`, doctorCaseDetailSchema)
  return { caseId: item.caseId, detail, encounterId: registered.encounterId, patientId: registered.patientId }
}

function insertCondition(
  fixture: PciPaymentDrgFixture,
  input: { code: string; display: string; encounterId: string; patientId: string },
) {
  const scope = currentScope(fixture)
  fixture.runtime.fhir.create({ epoch: scope.epoch, workspaceId: scope.workspaceId }, {
    clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
    code: { coding: [{ code: input.code, display: input.display, system: 'http://hl7.org/fhir/sid/icd-10' }], text: input.display },
    encounter: { reference: `Encounter/${input.encounterId}` },
    id: `cond-${randomUUID()}`,
    recordedDate: scope.virtualTime,
    resourceType: 'Condition',
    subject: { reference: `Patient/${input.patientId}` },
    verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
  })
}

function insertSerumCreatinineObservation(
  fixture: PciPaymentDrgFixture,
  input: { encounterId: string; patientId: string; valueUmolL: number },
) {
  const scope = currentScope(fixture)
  fixture.runtime.fhir.create({ epoch: scope.epoch, workspaceId: scope.workspaceId }, {
    category: [{ coding: [{ code: 'laboratory', system: 'http://terminology.hl7.org/CodeSystem/observation-category' }] }],
    code: { coding: [{ code: '2160-0', display: '血清肌酐', system: 'http://loinc.org' }], text: '血清肌酐' },
    effectiveDateTime: scope.virtualTime,
    encounter: { reference: `Encounter/${input.encounterId}` },
    id: `obs-scr-${randomUUID()}`,
    interpretation: [{ coding: [{ code: input.valueUmolL >= 133 ? 'H' : 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
    issued: scope.virtualTime,
    resourceType: 'Observation',
    status: 'final',
    subject: { reference: `Patient/${input.patientId}` },
    valueQuantity: { code: 'umol/L', system: 'http://unitsofmeasure.org', unit: 'umol/L', value: input.valueUmolL },
  })
}

function findPackAdditionCommitChangedFiles(): string[] | undefined {
  try {
    const [commitHash = '', parentsRaw = '', ...subjectParts] = execFileSync(
      'git',
      ['log', '--diff-filter=A', '-n', '1', '--pretty=format:%H%x09%P%x09%s', '--', 'apps/server/disease-packs/t2dm-renal-care/manifest.json'],
      { cwd: REPOSITORY_ROOT, encoding: 'utf8' },
    ).trim().split('\t')
    if (!/^[0-9a-f]{40}$/.test(commitHash) || parentsRaw.split(/\s+/).filter(Boolean).length !== 1
      || !subjectParts.join('\t').includes('新增纯JSON 2型糖尿病肾功能用药专病包')) return undefined
    return execFileSync('git', ['show', '--name-only', '--pretty=format:', commitHash], { cwd: REPOSITORY_ROOT, encoding: 'utf8' })
      .split('\n').map(line => line.trim()).filter(Boolean)
  } catch {
    return undefined
  }
}

describe('DSAP Standalone Pure-JSON T2DM Renal Care Pack Addition', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('proves t2dm-renal-care is pure JSON in v2 artifact layout, loads as an unseen pack slug without platform edits', async () => {
    const packDir = resolve(REPOSITORY_ROOT, 'apps/server/disease-packs/t2dm-renal-care')
    const topEntries = (await readdir(packDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    expect(topEntries.map(entry => entry.name)).toEqual(['checksums.json', 'data', 'manifest.json'])
    for (const entry of topEntries) {
      if (entry.name === 'data') {
        expect(entry.isDirectory(), 'Expected data/ directory in v2 pack root').toBe(true)
      } else {
        expect(entry.isFile(), `Expected regular file in t2dm-renal-care pack root: ${entry.name}`).toBe(true)
        expect(entry.name.endsWith('.json'), `Expected pure JSON file in t2dm-renal-care pack root: ${entry.name}`).toBe(true)
      }
    }

    const dataDir = join(packDir, 'data')
    const dataEntries = await readdir(dataDir, { withFileTypes: true })
    expect(dataEntries.length).toBeGreaterThanOrEqual(7)
    for (const entry of dataEntries) {
      expect(entry.isFile(), `Expected regular file in t2dm-renal-care/data: ${entry.name}`).toBe(true)
      expect(entry.name.endsWith('.json'), `Expected pure JSON file in t2dm-renal-care/data: ${entry.name}`).toBe(true)
    }
    const dataNames = new Set(dataEntries.map(entry => entry.name))
    for (const requiredFile of [
      'triggers.json',
      'stages.json',
      'readiness.json',
      'clinical.json',
      'knowledge.json',
      'vocabulary.json',
      'exam-suite.json',
    ]) {
      expect(dataNames.has(requiredFile), `Missing expected split pack data file: data/${requiredFile}`).toBe(true)
    }

    expect(findHardcodedPackIdViolations(REPOSITORY_ROOT)).toEqual([])

    const ephemeralSlug = 'ephemeral-renal-pack'
    const ephemeralParentDir = await mkdtemp(join(tmpdir(), 'clinmesh-ephemeral-renal-pack-'))
    cleanups.push(() => rm(ephemeralParentDir, { recursive: true, force: true }))
    const ephemeralPackDir = join(ephemeralParentDir, ephemeralSlug)
    const ephemeralDataDir = join(ephemeralPackDir, 'data')
    await mkdir(ephemeralDataDir, { recursive: true })
    const manifestRaw = (await readFile(join(packDir, 'manifest.json'), 'utf8')).replaceAll('t2dm-renal-care', ephemeralSlug)
    await writeFile(join(ephemeralPackDir, 'manifest.json'), manifestRaw, 'utf8')
    const checksumFiles: Array<{ path: string; sha256: string }> = []
    for (const entry of dataEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      const content = (await readFile(join(dataDir, entry.name), 'utf8')).replaceAll('t2dm-renal-care', ephemeralSlug)
      await writeFile(join(ephemeralDataDir, entry.name), content, 'utf8')
      checksumFiles.push({
        path: `data/${entry.name}`,
        sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
      })
    }
    await writeFile(
      join(ephemeralPackDir, 'checksums.json'),
      `${JSON.stringify({ files: checksumFiles }, null, 2)}\n`,
      'utf8',
    )

    const verifiedRegistry = new DiseasePackRegistry({
      includeBuiltinDraftPacks: false,
      packDirs: [ephemeralPackDir],
    })
    const verifiedEffective = verifiedRegistry.getEffective(ephemeralSlug)
    const expectedContentHash = computeDiseasePackContentHash(
      verifiedEffective.pack.manifest,
      checksumFiles,
    )
    expect(verifiedEffective.pack.manifest.id).toBe(ephemeralSlug)
    expect(verifiedEffective.contentHash).toBe(expectedContentHash)
    expect(verifiedEffective.pack.stages.map(stage => stage.id)).toEqual([
      'initial-renal-glycemic-eval',
      'inpatient-renal-adjustment',
    ])
    expect(verifiedEffective.pack.readinessTasks.map(task => task.taskId)).toContain('t2dm-renal-medication')
    expect(verifiedEffective.pack.guidelineTopics?.map(topic => topic.id)).toContain('t2dm-renal-medication')
    expect((verifiedEffective.pack.knowledgeSnapshots ?? []).length).toBeGreaterThanOrEqual(1)
    expect((verifiedEffective.pack.conceptVocabulary?.nodes ?? []).length).toBeGreaterThanOrEqual(1)
    expect(verifiedEffective.pack.examSuite.cases.length).toBeGreaterThanOrEqual(6)
  })

  // 需要完整 PR 分支历史：CI 默认浅克隆（fetch-depth 1）与合并后的 squash 提交都不满足，此时显式跳过而不是静默通过；
  // 纯 JSON 与未见包加载的断言由上面的用例在 CI 上执行。
  const packAdditionChangedFiles = findPackAdditionCommitChangedFiles()
  it.skipIf(packAdditionChangedFiles === undefined)(
    'the pack-addition commit only touches the pack directory and the old topic registry (skipped without the original PR commit in git history)',
    () => {
      const changedFiles = packAdditionChangedFiles!
      expect(changedFiles.length).toBeGreaterThanOrEqual(8)
      for (const filePath of changedFiles) {
        const allowed = filePath.startsWith('apps/server/disease-packs/t2dm-renal-care/')
          || filePath === 'apps/server/src/application/guideline-topic-registry.ts'
        expect(allowed, `Unexpected file changed in T2DM pack-addition commit: ${filePath}`).toBe(true)
      }
      expect(changedFiles.some(f => f.startsWith('packages/contracts/'))).toBe(false)
      expect(changedFiles.some(f => f.startsWith('packages/core/'))).toBe(false)
    },
  )

  it('activates T2DM pack without CAD, shows side-by-side multi-pack cards for CAD+T2DM, keeps ortho at 0 packs with general panels, and passes all exams with 0 LLM calls', async () => {
    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    const guidelineDbPath = join(prepared.directory, 'guidelines.sqlite')
    const bySource = new Map<string, { pages: Map<number, Set<string>>; sha256: string; sourceId: string; title: string; version: string }>()
    for (const definition of listGuidelineTopicDefinitions(new DiseasePackRegistry())) {
      for (const ref of definition.references) {
        const key = `${ref.sourceId}#${ref.version}#${ref.sha256}`
        let entry = bySource.get(key)
        if (entry === undefined) {
          entry = { pages: new Map(), sha256: ref.sha256, sourceId: ref.sourceId, title: ref.title, version: ref.version }
          bySource.set(key, entry)
        }
        const fragments = entry.pages.get(ref.page) ?? new Set<string>()
        for (const fragment of ref.fragments) fragments.add(fragment)
        entry.pages.set(ref.page, fragments)
      }
    }
    const documents: GuidelineDocument[] = [...bySource.values()].map(entry => ({
      passages: [...entry.pages.entries()].sort(([a], [b]) => a - b).map(([page, fragments]) => ({
        locator: `PDF 物理第 ${page} 页`,
        text: [...fragments].join('\n'),
      })),
      source: {
        documentType: 'guideline',
        format: 'pdf',
        id: entry.sourceId,
        license: { id: 'CC0', url: 'https://example.test/license', usage: 'open' },
        population: 'adult',
        publisher: '合成测试机构',
        scope: '仅用于合成测试验证',
        sha256: entry.sha256,
        specialty: 'cardiology',
        status: 'active',
        title: entry.title,
        topics: [],
        url: `https://example.test/${entry.sourceId}`,
        version: entry.version,
      },
    }))
    const writer = new GuidelineCorpus({ databasePath: guidelineDbPath })
    cleanups.push(async () => writer.close())
    writer.importDocuments(documents)
    prepared.options.guidelineDatabasePath = guidelineDbPath
    const fixture = await createPciPaymentDrgFixture(prepared)
    cleanups.push(() => fixture.runtime.close())

    // Auto-discovered pure-JSON t2dm-renal-care has valid SHA-256 fingerprint
    const catalog = await fixture.read('doctor', '/api/his/v1/catalogs/disease-packs', diseasePackCatalogListSchema)
    const t2dmMeta = catalog.items.find(item => item.id === 't2dm-renal-care')
    expect(t2dmMeta).toBeDefined()
    expect(t2dmMeta?.status).toBe('active')
    const t2dmEffective = fixture.runtime.workflow.diseasePacks.registry.getEffective('t2dm-renal-care')
    expect(t2dmEffective.contentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(t2dmMeta?.contentHash).toBe(t2dmEffective.contentHash)
    expect(t2dmMeta?.fingerprint).toBe(t2dmEffective.contentHash)

    // 1. T2DM-only CKD patient (no CAD) activates t2dm-renal-care (coronary-cad inactive) and displays glucose-lowering renal knowledge card
    const t2dmPatient = await createOutpatientPatient(fixture, '单纯糖肾')
    const t2dmVisit = await startOutpatientVisitForPatient(fixture, t2dmPatient, '2 型糖尿病伴肾功能异常门诊随诊')
    insertCondition(fixture, { code: 'E11.2', display: '2 型糖尿病伴肾病并发症', encounterId: t2dmVisit.encounterId, patientId: t2dmPatient.id })
    insertCondition(fixture, { code: 'N18.3', display: '慢性肾脏病 3 期', encounterId: t2dmVisit.encounterId, patientId: t2dmPatient.id })
    insertSerumCreatinineObservation(fixture, { encounterId: t2dmVisit.encounterId, patientId: t2dmPatient.id, valueUmolL: 168 })

    const t2dmBundle = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${t2dmVisit.caseId}/disease-packs`,
      diseasePackRuntimeBundleSchema,
    )
    expect(t2dmBundle.packs.find(p => p.packId === 't2dm-renal-care')?.activationStatus).toBe('active')
    expect(t2dmBundle.packs.find(p => p.packId === 'coronary-cad')?.activationStatus).toBe('inactive')

    const t2dmPrompts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${t2dmVisit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    const t2dmKnowledgeCards = t2dmPrompts.cards.filter(c => c.packId === 't2dm-renal-care')
    expect(t2dmKnowledgeCards.length).toBeGreaterThanOrEqual(1)
    expect(t2dmKnowledgeCards.some(c => c.summary.includes('二甲双胍') || c.detail.includes('降糖') || c.detail.includes('eGFR'))).toBe(true)
    expect(
      t2dmKnowledgeCards.every(
        c =>
          c.knowledgeStatus === 'auto-verified'
          && c.trialBadgeZh === '试用版'
          && c.trialDisclaimerZh === SIMULATION_TRIAL_DISCLAIMER_ZH,
      ),
    ).toBe(true)

    // 2. Stable CAD without chest pain activates ONLY coronary-cad; orthopedic control activates 0 packs yet keeps hospital general lab panels & templates
    const stableCadPatient = await createOutpatientPatient(fixture, '无胸痛稳定冠心病')
    const stableCadVisit = await startOutpatientVisitForPatient(fixture, stableCadPatient, '择期拟行 PCI，目前无胸痛')
    await adoptVisitPack(fixture, `/api/his/v1/outpatient/cases/${stableCadVisit.caseId}`, 'coronary-cad')
    insertCondition(fixture, { code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', encounterId: stableCadVisit.encounterId, patientId: stableCadPatient.id })
    const stableCadBundle = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${stableCadVisit.caseId}/disease-packs`,
      diseasePackRuntimeBundleSchema,
    )
    expect(stableCadBundle.packs.find(p => p.packId === 'coronary-cad')?.activationStatus).toBe('active')
    expect(stableCadBundle.packs.find(p => p.packId === 't2dm-renal-care')?.activationStatus).toBe('inactive')

    const orthoStay = await fixture.admitSyntheticCase(['I10.x09'], 'bed-general-1')
    insertCondition(fixture, { code: 'S72.0', display: '股骨颈骨折', encounterId: orthoStay.admissionId, patientId: orthoStay.patientId })
    const orthoPacks = await fixture.read('inpatient-doctor', `${orthoStay.path}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(orthoPacks.packs.every(p => p.activationStatus !== 'active')).toBe(true)

    const hospitalTemplates = await fixture.read('inpatient-doctor', '/api/his/v1/catalogs/order-set-templates?scope=inpatient', orderSetTemplateListSchema)
    expect(hospitalTemplates.items.map(t => t.id)).toContain('general-surgery-postop-standard')
    const orthoDrafts = await fixture.read('inpatient-doctor', `${orthoStay.path}/order-set-drafts`, orderSetDraftBundleSchema)
    expect(orthoDrafts.packId).toBeUndefined()
    expect(listHospitalGeneralLabPanels().map(p => p.code)).toEqual([
      'CN-LAB-CBC',
      'CN-LAB-CBC-5DIFF',
      'CN-LAB-LIVER',
      'CN-LAB-RENAL',
      'CN-LAB-ELECTROLYTES',
      'CN-LAB-COAGULATION',
    ])

    // 3. CAD + T2DM comorbidity activates BOTH coronary-cad and t2dm-renal-care and renders side-by-side cards with packId & riskTags
    const dualPatient = await createOutpatientPatient(fixture, '冠心病合并糖肾')
    const dualVisit = await startOutpatientVisitForPatient(fixture, dualPatient, '稳定性冠心病合并 2 型糖尿病肾病复查')
    insertCondition(fixture, { code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', encounterId: dualVisit.encounterId, patientId: dualPatient.id })
    insertCondition(fixture, { code: 'E11.9', display: '2 型糖尿病', encounterId: dualVisit.encounterId, patientId: dualPatient.id })
    insertSerumCreatinineObservation(fixture, { encounterId: dualVisit.encounterId, patientId: dualPatient.id, valueUmolL: 165 })

    const dualBundle = await fixture.read(
      'doctor',
      `/api/his/v1/outpatient/cases/${dualVisit.caseId}/disease-packs`,
      diseasePackRuntimeBundleSchema,
    )
    expect(dualBundle.packs.find(p => p.packId === 'coronary-cad')?.activationStatus).toBe('active')
    expect(dualBundle.packs.find(p => p.packId === 't2dm-renal-care')?.activationStatus).toBe('active')

    const dualPrompts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${dualVisit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    const cadCards = dualPrompts.cards.filter(c => c.packId === 'coronary-cad')
    const dmCards = dualPrompts.cards.filter(c => c.packId === 't2dm-renal-care')
    expect(cadCards.length).toBeGreaterThanOrEqual(1)
    expect(dmCards.length).toBeGreaterThanOrEqual(1)
    expect(cadCards.some(c => c.riskTags.length > 0)).toBe(true)
    expect(dmCards.some(c => c.riskTags.length > 0)).toBe(true)
    expect(cadCards.some(c => c.sideBySideGroupKey !== null)).toBe(true)
    expect(dmCards.some(c => c.sideBySideGroupKey !== null)).toBe(true)

    // 4. Full exam suite & 8 public traps pass across all active packs with 0 coronary regression and 0 LLM calls
    const adminCookie = await fixture.login('admin')
    const examRes = await fixture.runtime.app.request('/api/his/v1/admin/disease-packs/exam/run', {
      body: JSON.stringify({}),
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(examRes.status, await examRes.clone().text()).toBe(200)
    const examData = dsapExamRunResponseSchema.parse(await examRes.json())
    expect(examData.passed).toBe(true)
    expect(examData.llmInvocationCount).toBe(0)
    expect(prepared.modelCalls).toBe(0)
    expect(examData.report.activePacksRegressionPassed).toBeNull()
    expect(examData.report.publicTrapRun.passedTraps).toBe(8)
    expect(examData.report.packAdditionAudit.measurementBasis).toBe('unmeasured')
    const actor = await fixture.runtime.identity.resolveRequestActor(new Headers({ cookie: adminCookie, [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator' }), 'POST', '/api/his/v1/admin/disease-packs/exam/run')
    const repository = await runRepositoryDiseasePackExam(fixture.runtime.workflow.diseasePackExam, actor, {})
    expect(repository.passed).toBe(true)
    expect(repository.report.activePacksRegressionPassed).toBe(true)
    expect(repository.report.packAdditionAudit.platformChangesZero).toBe(true)
    expect(repository.report.checks).toMatchObject({ sourceAudit: 'executed', officialOperatorLocks: 'executed', frozenBaseline: 'executed' })
    expect(repository.report.sourceSystemAgnostic.concluded).toBe(true)
    expect(repository.report.sourceSystemAgnostic.equivalenceVerified).toBe(true)
    expect(repository.report.sourceSystemAgnostic.inspectedSourceSystems).toEqual(
      expect.arrayContaining(['clinmesh-his-fhir', 'clinmesh-sim-lis-v2']),
    )

    const t2dmExamRun = examData.report.packRuns.find(r => r.packId === 't2dm-renal-care')
    expect(t2dmExamRun?.passed).toBe(true)
    expect(t2dmExamRun?.categoriesCovered).toEqual(expect.arrayContaining([
      'missing-critical-data',
      'standard-mild',
      'inpatient-severe',
      'red-line-violation',
      'multi-disease-conflict',
      'over-testing-mild',
    ]))
  }, 60_000)
})
