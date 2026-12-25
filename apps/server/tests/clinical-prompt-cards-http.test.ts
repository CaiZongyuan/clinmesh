import { waitForAdvice } from './wait-for-advice.ts'
import { assembleDiseasePackArtifact, type LoadedDiseasePackArtifact } from '../src/modules/clinical-evidence/index.ts'
import { installAndEnableFixturePack } from './fixtures/disease-pack-install.ts'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { adminDiseasePackEnablementResponseSchema, diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  clinicalPromptBundleSchema,
  clinicalPromptCardSchema,
  clinicalPromptDismissResponseSchema,
} from '@clinmesh/contracts/clinical-prompt-cards'
import { clinicalQualityCheckSchema } from '@clinmesh/contracts/clinical-quality'
import { diseasePackToggleResponseSchema } from '@clinmesh/contracts/disease-pack'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  prescriptionDraftResponseSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { inpatientPciSelectionResponseSchema, inpatientPciSelectionSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import {
  inpatientInvestigationResponseSchema,
  inpatientInvestigationsSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import { AGENT_RUNTIME_PORT } from '../src/modules/agent-runtime/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../src/modules/hospital-catalog/index.ts'
import { createReferenceMedicationListAdapter } from '../src/adapters/index.ts'
import { OpenAIChatCompletionsClient } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { MEDICATION_LIST_PORT } from '../src/kernel/index.ts'
import {
  createClinMeshRuntime,
  type ClinMeshSliceAssemblyOptions,
} from '../src/runtime.ts'
import {
  createPciPaymentDrgFixture,
  parsePciResponse,
  preparePciPaymentDrgFixture,
  type PciPaymentDrgFixture,
} from './fixtures/pci-payment-drg.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { pciGuidelineDocuments } from './fixtures/dsap-browser.ts'

const SYNTHETIC_PACK_DIR = resolve(import.meta.dirname, 'fixtures/disease-packs/synthetic-test-syndrome-pack')

function versionedArtifact(base: LoadedDiseasePackArtifact, version: string, update?: (files: Map<string, Uint8Array>) => void) {
  const files = new Map(base.files)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, version })))
  update?.(files)
  files.set('checksums.json', Buffer.from(JSON.stringify({ files: [...files]
    .filter(([path]) => path !== 'manifest.json' && path !== 'checksums.json')
    .map(([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') })) })))
  return assembleDiseasePackArtifact(files)
}

const auditDetailSchema = z.object({
  cardId: z.string(),
  ruleId: z.string().optional(),
}).loose()

function readSafetyBlockAuditRows(
  fixture: PciPaymentDrgFixture,
  subjectKind: 'outpatient' | 'inpatient',
  subjectId: string,
): Array<{ blockReason: string; cardId: string; ruleId: string | undefined }> {
  const rows = fixture.runtime.database.driver.prepare(`
    SELECT block_reason, detail_json FROM clinical_prompt_safety_block_audit
    WHERE subject_kind = ? AND subject_id = ?
  `).all(subjectKind, subjectId) as Array<{ block_reason: string; detail_json: string }>
  return rows.map(row => {
    const detail = auditDetailSchema.parse(JSON.parse(row.detail_json))
    return {
      blockReason: row.block_reason,
      cardId: detail.cardId,
      ruleId: detail.ruleId,
    }
  })
}

describe('DSAP Timing Hooks, Unified ClinicalPromptCard, Historical Replay & Safety Filter', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setupFixture(options: {
    onModelCall?: (schemaName: string, payload: unknown, modelCallCount: number) => unknown
    syntheticPackDir?: string
    withGuidelineCorpus?: boolean
    withSyntheticPack?: boolean
  } = {}) {
    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    if (options.withSyntheticPack) {
      prepared.options.diseasePackDirs = [options.syntheticPackDir ?? SYNTHETIC_PACK_DIR]
    // All pack directories are always checksum-verified by default; no bypass switch exists.
    if (options.syntheticPackDir !== undefined) prepared.options.diseasePackDirs = [options.syntheticPackDir]
      prepared.options.registeredClinicianReviewers = [{
        licenseVerified: true,
        nameZh: '合成测试审核人',
        reviewerId: 'reviewer-syn-cardio-01',
        specialty: 'cardiology',
      }]
    }

    const modelCalls: Array<{ payload: unknown; schemaName: string }> = []
    if (options.withGuidelineCorpus) {
      const guidelineDbPath = join(prepared.directory, 'guidelines.sqlite')
      const writer = new GuidelineCorpus({ databasePath: guidelineDbPath })
      cleanups.push(async () => writer.close())
      writer.importDocuments(pciGuidelineDocuments())
      prepared.options.guidelineDatabasePath = guidelineDbPath
    }

    prepared.options.consultationModel = 'synthetic-s8-model'
    prepared.options.chatCompletionsProvider = new OpenAIChatCompletionsClient({
      apiKey: 'synthetic-only',
      baseUrl: 'https://synthetic.invalid/v1',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ content: string }>
          response_format?: { json_schema?: { name?: string } }
          tools?: Array<{ function?: { name?: string } }>
        }
        const schemaName = body.response_format?.json_schema?.name ?? body.tools?.[0]?.function?.name ?? 'unknown'
        const payload = JSON.parse(body.messages[1]!.content) as unknown
        modelCalls.push({ payload, schemaName })
        if (!options.onModelCall) {
          if (schemaName === 'doctor_recommendations') {
            const advice = { judgment: '现有资料待核对', questions: [], missing: [], candidateIds: [], citedGuidelineIds: [], keyEvidenceIds: [] }
            return Response.json({
              choices: [{ message: { content: JSON.stringify(advice) } }], id: 'syn-advice-' + modelCalls.length,
              model: 'synthetic-s8-model', usage: { completion_tokens: 20, prompt_tokens: 100, total_tokens: 120 },
            })
          }
          if (schemaName === 'background_draft') {
            return Response.json({
              choices: [{ message: { content: JSON.stringify({ summaryZh: '后台整理已核对', proposals: [] }) } }],
              id: `syn-s8-${modelCalls.length}`,
              model: 'synthetic-s8-model',
              usage: { completion_tokens: 12, prompt_tokens: 60, total_tokens: 72 },
            })
          }
          throw new Error(`Unexpected LLM invocation on zero-LLM path: ${schemaName}`)
        }
        const content = options.onModelCall(schemaName, payload, modelCalls.length)
        return Response.json({
          choices: [{ message: { content: JSON.stringify(content) } }],
          id: `syn-s8-${modelCalls.length}`,
          model: 'synthetic-s8-model',
          usage: { completion_tokens: 20, prompt_tokens: 100, total_tokens: 120 },
        })
      },
    })

    const fixture = await createPciPaymentDrgFixture(prepared)
    cleanups.push(() => fixture.runtime.close())
    if (options.withSyntheticPack) await installAndEnableFixturePack(fixture.runtime, await fixture.login('admin'), options.syntheticPackDir ?? SYNTHETIC_PACK_DIR)
    return { fixture, modelCalls }
  }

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

  const expectOnlyDraftAndAdvice = (
    calls: ReadonlyArray<{ payload: unknown; schemaName: string }>,
    expectedTriggerKinds: readonly string[],
    adviceCount: number,
  ) => {
    const advice = calls.filter(call => call.schemaName === 'doctor_recommendations')
    expect(advice).toHaveLength(adviceCount)
    for (const call of advice) {
      expect(call.payload).toMatchObject({ visitFacts: { version: 0, facts: [] }, verifiedEvidence: expect.any(Array) })
    }
    expect(calls.filter(call => call.schemaName !== 'doctor_recommendations')
      .map(call => [call.schemaName, (call.payload as { triggerKind?: string }).triggerKind]),
    ).toEqual(expectedTriggerKinds.map(kind => ['background_draft', kind]))
  }

  async function waitForAmbientIdle(fixture: PciPaymentDrgFixture, caseId: string) {
    await fixture.runtime.moduleHost.ports
      .tryResolve(AGENT_RUNTIME_PORT)
      ?.ambientTrigger
      ?.waitForIdle(currentScope(fixture), caseId)
  }

  async function createOutpatientVisit(
    fixture: PciPaymentDrgFixture,
    chiefComplaint = '胸闷胸痛 2 小时',
    gender: 'female' | 'male' = 'male',
  ) {
    const patient = (await parsePciResponse(
      createPatientResponseSchema,
      await fixture.request('registrar', '/api/his/v1/patients', {
        birthDate: '1965-05-10',
        gender,
        identifier: `SYN-S8-${randomUUID()}`,
        name: '合成S8临床提示卡患者',
      }, randomUUID(), {}),
    )).data.patient
    const catalog = await fixture.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema)
    const generalDepartment = catalog.departments.find(item => item.id === 'department-general-medicine')
    const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
    expect(generalDepartment).toBeDefined()
    expect(generalLocation).toBeDefined()
    const registered = (await parsePciResponse(
      registrationResponseSchema,
      await fixture.request('registrar', '/api/his/v1/registrations/actions/register', {
        departmentId: generalDepartment!.id,
        locationId: generalLocation!.id,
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
        acuityCode: 'level-2',
        bloodPressure: { diastolicMmHg: 82, systolicMmHg: 134 },
        chiefComplaint,
        heightCm: 170,
        oxygenSaturationPct: 98,
        pulseBpm: 76,
        respirationBpm: 18,
        temperatureC: 36.6,
        weightKg: 72,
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
    await waitForAmbientIdle(fixture, item.caseId)
    const detail = await fixture.read('doctor', `/api/his/v1/doctor/cases/${item.caseId}`, doctorCaseDetailSchema)
    return { caseId: item.caseId, detail, encounterId: registered.encounterId, patientId: registered.patientId }
  }

  function insertCondition(
    fixture: PciPaymentDrgFixture,
    input: { code: string; display: string; encounterId: string; patientId: string; recordedDate?: string },
  ) {
    const scope = currentScope(fixture)
    const id = `cond-${randomUUID()}`
    fixture.runtime.fhir.create({ epoch: scope.epoch, workspaceId: scope.workspaceId }, {
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      code: { coding: [{ code: input.code, display: input.display, system: 'http://hl7.org/fhir/sid/icd-10' }], text: input.display },
      encounter: { reference: `Encounter/${input.encounterId}` },
      id,
      recordedDate: input.recordedDate ?? scope.virtualTime,
      resourceType: 'Condition',
      subject: { reference: `Patient/${input.patientId}` },
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
    })
    return id
  }

  function insertProcedure(
    fixture: PciPaymentDrgFixture,
    input: { code: string; display: string; encounterId: string; patientId: string; performedDateTime?: string },
  ) {
    const scope = currentScope(fixture)
    const id = `proc-${randomUUID()}`
    fixture.runtime.fhir.createProjection({ epoch: scope.epoch, workspaceId: scope.workspaceId }, {
      code: { coding: [{ code: input.code, display: input.display, system: 'urn:clinmesh:procedure' }], text: input.display },
      encounter: { reference: `Encounter/${input.encounterId}` },
      id,
      performedDateTime: input.performedDateTime ?? scope.virtualTime,
      resourceType: 'Procedure',
      status: 'completed',
      subject: { reference: `Patient/${input.patientId}` },
    })
    return id
  }

  function insertLabObservation(
    fixture: PciPaymentDrgFixture,
    input: { code: string; display: string; effectiveAt?: string; encounterId: string; patientId: string; unit: string; value: number },
  ) {
    const scope = currentScope(fixture)
    const id = `obs-${randomUUID()}`
    const ts = input.effectiveAt ?? scope.virtualTime
    fixture.runtime.fhir.create({ epoch: scope.epoch, workspaceId: scope.workspaceId }, {
      category: [{ coding: [{ code: 'laboratory', system: 'http://terminology.hl7.org/CodeSystem/observation-category' }] }],
      code: { coding: [{ code: input.code, display: input.display, system: 'http://loinc.org' }], text: input.display },
      effectiveDateTime: ts,
      encounter: { reference: `Encounter/${input.encounterId}` },
      id,
      issued: ts,
      resourceType: 'Observation',
      status: 'final',
      subject: { reference: `Patient/${input.patientId}` },
      valueQuantity: { code: input.unit, system: 'http://unitsofmeasure.org', unit: input.unit, value: input.value },
    })
    return id
  }

  function insertSerumCreatinineReport(
    fixture: PciPaymentDrgFixture,
    input: { caseId: string; encounterId: string; patientId: string; valueMgDl: number },
  ) {
    const scope = currentScope(fixture)
    const now = scope.virtualTime
    const sr = fixture.runtime.fhir.create(scope, {
      authoredOn: now,
      code: { text: '肾功能检测' },
      encounter: { reference: `Encounter/${input.encounterId}` },
      id: randomUUID(),
      intent: 'order',
      resourceType: 'ServiceRequest',
      status: 'completed',
      subject: { reference: `Patient/${input.patientId}` },
    })
    const specimen = fixture.runtime.fhir.create(scope, {
      id: randomUUID(),
      resourceType: 'Specimen',
      status: 'available',
      subject: { reference: `Patient/${input.patientId}` },
    })
    const obs = fixture.runtime.fhir.create(scope, {
      basedOn: [{ reference: `ServiceRequest/${sr.id}` }],
      category: [{ coding: [{ code: 'laboratory', system: 'http://terminology.hl7.org/CodeSystem/observation-category' }] }],
      code: {
        coding: [{ code: '1700404A', display: '血清肌酐', system: 'urn:clinmesh:wst:886-2026' }],
        text: '血清肌酐',
      },
      effectiveDateTime: now,
      encounter: { reference: `Encounter/${input.encounterId}` },
      id: randomUUID(),
      interpretation: [{ coding: [{ code: 'H' }] }],
      referenceRange: [{ high: { value: 1.2 }, low: { value: 0.5 }, text: '0.5 - 1.2 mg/dL' }],
      resourceType: 'Observation',
      specimen: { reference: `Specimen/${specimen.id}` },
      status: 'final',
      subject: { reference: `Patient/${input.patientId}` },
      valueQuantity: { code: 'mg/dL', system: 'http://unitsofmeasure.org', unit: 'mg/dL', value: input.valueMgDl },
    })
    const report = fixture.runtime.fhir.create(scope, {
      basedOn: [{ reference: `ServiceRequest/${sr.id}` }],
      code: { text: '合成肾功能检验报告' },
      conclusion: '合成肾功能报告已签发。',
      encounter: { reference: `Encounter/${input.encounterId}` },
      id: randomUUID(),
      issued: now,
      resourceType: 'DiagnosticReport',
      result: [{ reference: `Observation/${obs.id}` }],
      specimen: [{ reference: `Specimen/${specimen.id}` }],
      status: 'final',
      subject: { reference: `Patient/${input.patientId}` },
    })
    const task = fixture.runtime.fhir.create(scope, {
      focus: { reference: `ServiceRequest/${sr.id}` },
      for: { reference: `Patient/${input.patientId}` },
      id: randomUUID(),
      intent: 'order',
      resourceType: 'Task',
      status: 'completed',
    })
    const referenceConcept = JSON.stringify({
      code: '1700404A',
      display: '血清肌酐',
      id: 'nhc-service:wst-886@2026:1700404A',
      sourceLocator: 'synthetic:creatinine',
      system: 'urn:clinmesh:wst:886-2026',
      version: '2026',
    })
    fixture.runtime.database.driver.prepare(`
      INSERT INTO laboratory_request (
        workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id, reference_json,
        indication_code, service_snapshot_json, service_request_id, execution_task_id,
        diagnostic_report_id, status, version, authored_by, authored_at, reported_at
      ) VALUES (?, ?, ?, ?, 'laboratory', 'hospital-lab-pci-creatinine', ?, 'clinical-assessment', NULL, ?, ?, ?, 'reported', 1, 'actor-test', ?, ?)
    `).run(scope.workspaceId, scope.epoch, randomUUID(), input.caseId, referenceConcept, sr.id, task.id, report.id, now, now)
  }

  function insertAllergyIntolerance(
    fixture: PciPaymentDrgFixture,
    input: { code: string; display: string; patientId: string },
  ) {
    const scope = currentScope(fixture)
    const id = `allergy-${randomUUID()}`
    fixture.runtime.fhir.create({ epoch: scope.epoch, workspaceId: scope.workspaceId }, {
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }] },
      code: { coding: [{ code: input.code, display: input.display, system: 'urn:clinmesh:medication' }], text: input.display },
      id,
      patient: { reference: `Patient/${input.patientId}` },
      recordedDate: scope.virtualTime,
      resourceType: 'AllergyIntolerance',
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }] },
    })
    return id
  }

  it('历史比较在主体采用后、停用前仍锁定首次采用的包版本', async () => {
    const { fixture } = await setupFixture()
    const visit = await createOutpatientVisit(fixture, '冠心病血脂复查')
    insertCondition(fixture, { ...visit, code: 'I25.1', display: '冠心病' })
    for (const [value, effectiveAt] of [[3.6, '2026-08-20T00:00:00Z'], [1.25, '2026-08-24T00:00:00Z']] as const) {
      insertLabObservation(fixture, { ...visit, code: '13457-7', display: 'LDL-C', unit: 'mmol/L', value, effectiveAt })
    }
    const packs = fixture.runtime.workflow.diseasePacks
    const old = packs.registry.getArtifact('coronary-cad')
    const toggle = `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/coronary-cad/toggle`
    const adopted = await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request('doctor', toggle, { overrideMode: 'enabled', expectedVersion: 0 }))
    expect(adopted.data.version).toBe(old.manifest.version)
    const scenario = await fixture.read('admin', '/api/sim/v1/scenario-runs/current', z.object({ scenarioRunId: z.string(), virtualTime: z.string() }).loose())
    const asOf = new Date(Date.parse(scenario.virtualTime) + 60_000).toISOString()
    await installAndEnableFixturePack(fixture.runtime, await fixture.login('admin'), versionedArtifact(old, '2099.0.0'), 1)
    const advanced = await fixture.request('admin', `/api/sim/v1/scenario-runs/${scenario.scenarioRunId}/actions/advance-time`, {
      expectedVirtualTime: scenario.virtualTime, targetVirtualTime: new Date(Date.parse(asOf) + 60_000).toISOString(),
    })
    expect(advanced.status, await advanced.clone().text()).toBe(200)
    const disabled = await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request('doctor', toggle, { overrideMode: 'disabled', expectedVersion: 1 }))
    expect(disabled.data).toMatchObject({ bindingStatus: 'disabled', version: old.manifest.version })
    const path = `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts`
    const actor = await fixture.runtime.identity.resolveRequestActor(new Headers({ cookie: await fixture.login('doctor') }), 'GET', path)
    const subject = { kind: 'outpatient' as const, id: visit.caseId, patientId: visit.patientId }
    for (const timing of ['encounter-open', 'report-arrived']) {
      const history = await fixture.read('doctor', `${path}?timing=${timing}&asOf=${encodeURIComponent(asOf)}`, clinicalPromptBundleSchema)
      const card = history.cards.find(item => item.category === 'longitudinal-comparison')
      expect(card?.longitudinalComparison?.operatorResult).toMatchObject({ packVersion: old.manifest.version, contentHash: old.contentHash })
    }
    const summary = packs.activeRuntimeSummaryForSubject(actor, subject, asOf)
    expect(summary.entries.find(entry => entry.packId === 'coronary-cad')).toMatchObject({ version: old.manifest.version, activationStatus: 'active' })
    const now = await fixture.read('doctor', `${path}?timing=encounter-open`, clinicalPromptBundleSchema)
    expect(now.cards.filter(card => card.category === 'longitudinal-comparison')).toEqual([])
  })

  it('两条提示 HTTP 链仅消费本包声明的沙箱比较，展示事实版本、规范单位和变化而不判达标', async () => {
    const { fixture, modelCalls } = await setupFixture()
    const visit = await createOutpatientVisit(fixture, '冠心病血脂复查')
    insertCondition(fixture, { ...visit, code: 'I25.1', display: '冠心病' })
    insertCondition(fixture, { ...visit, code: 'E11.9', display: '2型糖尿病' })
    const baselineId = insertLabObservation(fixture, { ...visit, code: '1700303A', display: 'LDL-C', unit: 'mg/dL', value: 139.212, effectiveAt: '2026-08-20T08:00:00+08:00' })
    const external = await fixture.request('admin', '/api/his/v1/evidence/external-reports/ingest', {
      patientId: visit.patientId, encounterId: visit.encounterId, ingestionChannel: 'external-evidence-source',
      sourceSystem: 'comparison-outside', fillerReportNo: 'comparison-outside-1', category: 'laboratory', reportStatus: 'final',
      issuedAt: currentScope(fixture).virtualTime,
      observations: [{ code: '13457-7', display: 'LDL-C', status: 'final', effectiveAt: '2026-08-19T00:00:00Z', valueQuantity: { value: 9, unit: 'mmol/L' } }],
    })
    expect(external.status, await external.clone().text()).toBe(200)
    insertLabObservation(fixture, { ...visit, code: '13457-7', display: 'LDL-C', unit: 'uncomparable', value: 8, effectiveAt: '2026-08-21T00:00:00Z' })
    const basePath = `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts`
    const before = await fixture.read('doctor', `${basePath}?timing=encounter-open`, clinicalPromptBundleSchema)
    expect(before.cards.filter(card => card.category === 'longitudinal-comparison')).toEqual([])
    const latestId = insertLabObservation(fixture, { ...visit, code: '13457-7', display: 'LDL-C', unit: 'mmol/L', value: 1.25, effectiveAt: '2026-08-24T08:00:00+08:00' })
    const packs = await fixture.read('doctor', `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`, diseasePackRuntimeBundleSchema)
    const coronary = packs.packs.find(pack => pack.packId === 'coronary-cad')!
    expect(coronary).not.toHaveProperty('followUpLdlSummary')
    expect(packs.packs.find(pack => pack.packId === 't2dm-renal-care')?.comparisons).toBeUndefined()
    const comparison = coronary.comparisons?.[0]
    expect(comparison).toMatchObject({
      contentHash: fixture.runtime.workflow.diseasePacks.registry.getEffective('coronary-cad').contentHash,
      declarationId: 'ldl-follow-up', operatorId: 'ldl-comparison', operatorVersion: 1,
      packId: 'coronary-cad', packVersion: '2026-12-11.r1',
      result: { kind: 'comparison', itemCode: '13457-7', unit: 'mmol/L', delta: -2.35,
        baseline: { value: 3.6, measuredAt: '2026-08-20T00:00:00.000Z' }, latest: { value: 1.25, measuredAt: '2026-08-24T00:00:00.000Z' } },
    })
    expect(comparison?.basedOnFactVersions.map(ref => [ref.recordId, ref.recordVersion])).toEqual([[baselineId, '1'], [latestId, '1']])
    for (const timing of ['encounter-open', 'report-arrived']) {
      const prompts = await fixture.read('doctor', `${basePath}?timing=${timing}`, clinicalPromptBundleSchema)
      const cards = prompts.cards.filter(card => card.category === 'longitudinal-comparison')
      expect(cards).toHaveLength(1)
      expect(cards[0]).toMatchObject({ packId: 'coronary-cad', indicator: 'info', longitudinalComparison: { operatorResult: comparison } })
      expect(cards[0]!.summary).toContain('3.6 -> 1.25 mmol/L（下降 2.35 mmol/L）')
      expect(cards[0]!.summary).not.toMatch(/达标|1\.4/)
      expect(cards[0]!.basedOnFactVersions).toEqual(comparison?.basedOnFactVersions)
    }
    const scope = currentScope(fixture)
    const original = fixture.runtime.fhir.read(scope, 'Observation', latestId)
    fixture.runtime.fhir.update(scope, { ...original, status: 'corrected', valueQuantity: { value: 1.1, unit: 'mmol/L' } }, original.meta!.versionId!)
    const actor = await fixture.runtime.identity.resolveRequestActor(new Headers({ cookie: await fixture.login('doctor') }), 'GET', basePath)
    await fixture.runtime.workflow.promptCards.handleReportArrived(actor, { ...visit, id: visit.caseId, kind: 'outpatient' })
    const corrected = await fixture.read('doctor', `${basePath}?timing=encounter-open`, clinicalPromptBundleSchema)
    expect(corrected.cards.find(card => card.category === 'longitudinal-comparison' && !card.stale)?.longitudinalComparison?.operatorResult).toMatchObject({
      result: { latest: { value: 1.1 }, delta: -2.5 }, basedOnFactVersions: [{ recordVersion: '1' }, { recordVersion: '2' }],
    })
    const latest = fixture.runtime.fhir.read(scope, 'Observation', latestId)
    fixture.runtime.fhir.update(scope, { ...latest, status: 'entered-in-error' }, latest.meta!.versionId!)
    const withdrawn = await fixture.read('doctor', `${basePath}?timing=report-arrived`, clinicalPromptBundleSchema)
    expect(withdrawn.cards.filter(card => card.category === 'longitudinal-comparison' && !card.stale)).toEqual([])
    expect(withdrawn.cards.some(card => card.category !== 'longitudinal-comparison')).toBe(true)
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start'], 4)
  })

  it('已采信病例来源历史作为最早基线，与本院复查经真实沙箱比较并保留事实版本', async () => {
    const { fixture, modelCalls } = await setupFixture()
    const stay = await fixture.preparePciAdmission()
    const scope = currentScope(fixture)
    const sourceReference = 'Observation/source-ldl-baseline'
    fixture.runtime.database.driver.prepare(`
      INSERT INTO synthetic_case_visible_resource (workspace_id, case_id, source_reference, resource_type, resource_json)
      VALUES (?, ?, ?, 'Observation', ?)
    `).run(scope.workspaceId, stay.sourceCaseId, sourceReference, JSON.stringify({
      code: { coding: [{ code: '13457-7', display: 'LDL-C', system: 'http://loinc.org' }] },
      effectiveDateTime: '2026-08-20T00:00:00Z', issued: '2026-08-20T01:00:00Z', status: 'final',
      valueQuantity: { value: 3.6, unit: 'mmol/L' },
    }))
    fixture.runtime.database.driver.prepare(`
      INSERT INTO synthetic_case_visible_history (workspace_id, case_id, sequence, source_reference, resource_type, clinical_date, title)
      VALUES (?, ?, 999, ?, 'Observation', '2026-08-20T01:00:00Z', '外院血脂基线')
    `).run(scope.workspaceId, stay.sourceCaseId, sourceReference)
    const visit = { caseId: stay.admissionId, encounterId: stay.admissionId, patientId: stay.patientId }
    const latestId = insertLabObservation(fixture, { ...visit, code: '13457-7', display: 'LDL-C', unit: 'mmol/L', value: 1.25, effectiveAt: '2026-08-24T00:00:00Z' })
    const path = `/api/his/v1/inpatient/admissions/${stay.admissionId}`
    const ledger = await fixture.read('inpatient-doctor', `${path}/clinical-fact-ledger`, clinicalFactLedgerSchema)
    const baseline = ledger.facts.find(fact => fact.provenance.recordId === sourceReference)!
    expect(baseline.eligibleForScoringAndRedLine).toBe(false)
    expect((await fixture.read('inpatient-doctor', `${path}/disease-packs`, diseasePackRuntimeBundleSchema)).packs.find(pack => pack.packId === 'coronary-cad')?.comparisons).toBeUndefined()
    const verified = await fixture.request('inpatient-doctor', `${path}/clinical-fact-verifications`, {
      factId: baseline.factId, decision: 'verified', expectedSourceVersion: baseline.provenance.recordVersion,
      note: '核对病例来源血脂原件后采信',
    })
    expect(verified.status, await verified.clone().text()).toBe(200)
    const verifiedLedger = await fixture.read('inpatient-doctor', `${path}/clinical-fact-ledger`, clinicalFactLedgerSchema)
    expect(verifiedLedger.facts.find(fact => fact.factId === baseline.factId)?.eligibleForScoringAndRedLine).toBe(true)
    const assertComparison = async () => {
      const packs = await fixture.read('inpatient-doctor', `${path}/disease-packs`, diseasePackRuntimeBundleSchema)
      const comparison = packs.packs.find(pack => pack.packId === 'coronary-cad')?.comparisons?.[0]
      expect(comparison).toMatchObject({ result: { kind: 'comparison', unit: 'mmol/L', delta: -2.35,
        baseline: { factId: baseline.factId, value: 3.6, measuredAt: '2026-08-20T00:00:00.000Z' },
        latest: { value: 1.25, measuredAt: '2026-08-24T00:00:00.000Z' } } })
      expect(comparison?.basedOnFactVersions.map(ref => [ref.recordId, ref.recordVersion])).toEqual([[sourceReference, '1'], [latestId, '1']])
      for (const timing of ['encounter-open', 'report-arrived']) {
        const prompts = await fixture.read('inpatient-doctor', `${path}/clinical-prompts?timing=${timing}`, clinicalPromptBundleSchema)
        expect(prompts.cards.find(card => card.category === 'longitudinal-comparison' && !card.stale)?.longitudinalComparison?.operatorResult).toEqual(comparison)
      }
    }
    await assertComparison()
    insertLabObservation(fixture, { ...visit, code: '13457-7', display: 'LDL-C', unit: 'mmol/L', value: 2.8, effectiveAt: '2026-08-22T00:00:00Z' })
    await assertComparison()
    expect(modelCalls).toHaveLength(0)
  })

  it('两次外院复查经真实接入和责任医生采信入口后才参与沙箱比较', async () => {
    const { fixture, modelCalls } = await setupFixture()
    const visit = await createOutpatientVisit(fixture, '冠心病血脂复查')
    insertCondition(fixture, { ...visit, code: 'I25.1', display: '冠心病' })
    for (const [index, code, value, unit, effectiveAt] of [
      [1, '1700303A', 139.212, 'mg/dL', '2026-08-20T00:00:00Z'],
      [2, '13457-7', 1.25, 'mmol/L', '2026-08-24T00:00:00Z'],
    ] as const) {
      const ingested = await fixture.request('admin', '/api/his/v1/evidence/external-reports/ingest', {
        patientId: visit.patientId, encounterId: visit.encounterId, ingestionChannel: 'external-evidence-source',
        sourceSystem: 'synthetic-comparison-rechecks', fillerReportNo: `recheck-${index}`, sourceRevision: 'v1',
        category: 'laboratory', reportStatus: 'final', issuedAt: currentScope(fixture).virtualTime,
        observations: [{ code, display: 'LDL-C', status: 'final', effectiveAt, valueQuantity: { value, unit } }],
      })
      expect(ingested.status, await ingested.clone().text()).toBe(200)
    }
    const path = `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`
    const compare = async () => (await fixture.read('doctor', path, clinicalPromptBundleSchema)).cards.filter(card => card.category === 'longitudinal-comparison')
    expect(await compare()).toEqual([])
    const ledger = await fixture.read('doctor', `/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-ledger`, clinicalFactLedgerSchema)
    const facts = ledger.facts.filter(fact => fact.category === 'laboratory' && fact.institutionScope === 'external')
    expect(facts).toHaveLength(2)
    expect(facts.every(fact => !fact.eligibleForScoringAndRedLine)).toBe(true)
    for (const [index, fact] of facts.entries()) {
      const verified = await fixture.request('doctor', `/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-verifications`, {
        factId: fact.factId, decision: 'verified', expectedSourceVersion: fact.provenance.recordVersion,
        note: '核对合成外院检验原件与患者身份后采信',
      }, randomUUID())
      expect(verified.status, await verified.clone().text()).toBe(200)
      if (index === 0) expect(await compare()).toEqual([])
    }
    const cards = await compare()
    expect(cards).toHaveLength(1)
    expect(cards[0]!.longitudinalComparison?.operatorResult?.result).toMatchObject({
      kind: 'comparison', unit: 'mmol/L', baseline: { value: 3.6 }, latest: { value: 1.25 }, delta: -2.35,
    })
    expect(cards[0]!.basedOnFactVersions.map(ref => ref.factId).sort()).toEqual(facts.map(fact => fact.factId).sort())
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start'], 2)
  })

  it('比较沙箱失败只降级当前包算子，其他提示继续可用', async () => {
    const { fixture, modelCalls } = await setupFixture()
    const base = fixture.runtime.workflow.diseasePacks.registry.getArtifact('coronary-cad')
    const operator = base.manifest.operators[0]!
    const source = Buffer.from(base.files.get(operator.entryFile)!).toString('utf8').replace(
      'var input = JSON.parse(inputJson)',
      'var input = JSON.parse(inputJson); if (input.facts.some(function (fact) { return fact.value.normalizedValue && fact.value.normalizedValue.value === 1.25 })) throw new Error("synthetic comparison failure")',
    )
    const artifact = versionedArtifact(base, '2099.0.0', files => {
      files.set(operator.entryFile, Buffer.from(source))
      files.set('manifest.json', Buffer.from(JSON.stringify({
        ...base.manifest, version: '2099.0.0',
        operators: [{ ...operator, version: 2, sha256: createHash('sha256').update(source).digest('hex') }],
        comparisons: base.manifest.comparisons?.map(comparison => ({ ...comparison, operatorRef: { ...comparison.operatorRef, version: 2 } })),
      })))
      files.set('data/exam-suite.json', Buffer.from(Buffer.from(base.files.get('data/exam-suite.json')!).toString('utf8').replaceAll('"operatorVersion": 1', '"operatorVersion": 2')))
    })
    const installed = await installAndEnableFixturePack(fixture.runtime, await fixture.login('admin'), artifact, 1)
    expect(installed.installed.version.examResult.passed).toBe(true)
    const visit = await createOutpatientVisit(fixture)
    insertCondition(fixture, { ...visit, code: 'I25.1', display: '冠心病' })
    insertCondition(fixture, { ...visit, code: 'E11.9', display: '2型糖尿病' })
    for (const [value, effectiveAt] of [[3.6, '2026-08-20T00:00:00Z'], [1.25, '2026-08-24T00:00:00Z']] as const) insertLabObservation(fixture, { ...visit, code: '13457-7', display: 'LDL-C', unit: 'mmol/L', value, effectiveAt })
    const prompts = await fixture.read('doctor', `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`, clinicalPromptBundleSchema)
    expect(prompts.cards.some(card => card.category === 'longitudinal-comparison')).toBe(false)
    expect(prompts.cards.length).toBeGreaterThan(0)
    const packs = await fixture.read('doctor', `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`, diseasePackRuntimeBundleSchema)
    expect(packs.packs.find(pack => pack.packId === 'coronary-cad')).toMatchObject({ version: '2099.0.0', degradation: { operators: [{ reason: 'runtime-exception', operatorVersion: 2, detail: expect.stringContaining('synthetic comparison failure') }] } })
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start'], 2)
  })

  it.each(['hospital', 'department'] as const)('表型提示按 %s 范围停用，并使用启用快照的精确版本', async kind => {
    const { fixture, modelCalls } = await setupFixture()
    const visit = await createOutpatientVisit(fixture, '高脂血症复查')
    insertCondition(fixture, { ...visit, code: 'I25.1', display: '冠心病' })
    for (const [value, effectiveAt] of [[7.2, '2026-08-20T00:00:00Z'], [7.4, '2026-08-24T00:00:00Z']] as const) {
      insertLabObservation(fixture, { ...visit, code: '13457-7', display: 'LDL-C', unit: 'mmol/L', value, effectiveAt })
    }
    const packId = 'familial-hypercholesterolemia'
    const path = `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`
    const before = await fixture.read('doctor', path, clinicalPromptBundleSchema)
    expect(before.cards.some(card => card.packId === packId)).toBe(true)
    const departmentId = (await fixture.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema))
      .departments.find(department => department.id === 'department-general-medicine')!.id
    const current = currentScope(fixture)
    const departmentCode = fixture.runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT).getEpochBoundPack(current.workspaceId, current.epoch)!.organization.departments.find(department => department.id === departmentId)!.code
    const scope = kind === 'hospital' ? { kind } : { kind, departmentCode }
    await parsePciResponse(adminDiseasePackEnablementResponseSchema, await fixture.request('admin', `/api/his/v1/admin/disease-packs/${packId}/disable`, {
      scope, expectedRevision: kind === 'hospital' ? 1 : 0,
    }))
    expect((await fixture.read('doctor', path, clinicalPromptBundleSchema)).cards.filter(card => card.packId === packId)).toEqual([])
    const base = fixture.runtime.workflow.diseasePacks.registry.getArtifact(packId)
    const artifact = versionedArtifact(base, '2099.0.0')
    await installAndEnableFixturePack(fixture.runtime, await fixture.login('admin'), artifact, kind === 'hospital' ? 2 : 1)
    if (kind === 'department') {
      expect((await fixture.read('doctor', path, clinicalPromptBundleSchema)).cards.filter(card => card.packId === packId)).toEqual([])
      await parsePciResponse(adminDiseasePackEnablementResponseSchema, await fixture.request('admin', `/api/his/v1/admin/disease-packs/${packId}/enable`, {
        scope, packVersion: artifact.manifest.version, expectedRevision: 1,
      }))
    }
    const after = await waitForAdvice(() => fixture.read('doctor', path, clinicalPromptBundleSchema))
    const recognition = after.cards.filter(card => card.packId === packId)
    expect(recognition.length).toBeGreaterThan(0)
    expect(recognition.every(card => card.packVersion === artifact.manifest.version)).toBe(true)
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start'], 4)
  })

  it('风险分层忽略：非阻断 recognition 识别卡允许省略 reasonCode/note 一键忽略并落默认审计，非 recognition 卡与短说明仍拒绝 400', async () => {
    const { fixture } = await setupFixture()
    const visit = await createOutpatientVisit(fixture, '胸闷伴极高 LDL-C 评估')
    insertCondition(fixture, { ...visit, code: 'I25.1', display: '冠心病' })
    insertCondition(fixture, { ...visit, code: 'E78.01', display: '家族性高胆固醇血症' })
    for (const [value, effectiveAt] of [[7.2, '2026-08-20T00:00:00Z'], [7.4, '2026-08-24T00:00:00Z']] as const) {
      insertLabObservation(fixture, { ...visit, code: '13457-7', display: 'LDL-C', unit: 'mmol/L', value, effectiveAt })
    }

    const openBundle = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    const fhCard = openBundle.cards.find(card => card.category === 'recognition' && card.packId === 'familial-hypercholesterolemia')
    expect(fhCard).toBeDefined()

    // Explicit short note (< 4 chars) is still rejected even for recognition cards
    const shortNoteRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(fhCard!.cardId)}/dismiss`,
      { note: '太短', packId: 'familial-hypercholesterolemia', timing: 'encounter-open' },
    )
    expect(shortNoteRes.status).toBe(400)
    expect(apiErrorSchema.parse(await shortNoteRes.json()).error.code).toBe('INVALID_INPUT')

    // Lightweight 1-click dismissal omitting reasonCode and note succeeds and writes audited defaults
    const lightRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(fhCard!.cardId)}/dismiss`,
      { packId: 'familial-hypercholesterolemia', timing: 'encounter-open' },
    )
    expect(lightRes.status, await lightRes.clone().text()).toBe(200)
    const lightBody = clinicalPromptDismissResponseSchema.parse(await lightRes.json())
    expect(lightBody.auditId).toBeTruthy()
    expect(lightBody.data.status).toBe('dismissed')
    expect(lightBody.data.dismissal).toMatchObject({
      note: '已阅识别提示，本次暂不处理',
      reasonCode: 'clinical-judgement',
    })

    const persistedRow = fixture.runtime.database.driver.prepare(`
      SELECT reason_code, note, audit_id FROM clinical_prompt_card_dismissal
      WHERE subject_kind = 'outpatient' AND subject_id = ? AND card_id = ?
    `).get(visit.caseId, fhCard!.cardId) as { audit_id: string; note: string; reason_code: string } | undefined
    expect(persistedRow).toMatchObject({
      note: '已阅识别提示，本次暂不处理',
      reason_code: 'clinical-judgement',
    })
    expect(persistedRow?.audit_id).toBe(lightBody.data.dismissal?.auditId)

    // Dismissed recognition card disappears from default display and reappears with audited defaults under includeDismissed=true
    const afterDismiss = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    expect(afterDismiss.cards.some(card => card.cardId === fhCard!.cardId)).toBe(false)
    const withDismissed = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&includeDismissed=true`,
      clinicalPromptBundleSchema,
    )
    expect(withDismissed.cards.find(card => card.cardId === fhCard!.cardId)?.dismissal).toMatchObject({
      note: '已阅识别提示，本次暂不处理',
      reasonCode: 'clinical-judgement',
    })
  })

  it.each(['disable', 'upgrade'] as const)('报告更正后 %s 不让旧版本 stale 提示回流，历史快照保留', async action => {
    const { fixture, modelCalls } = await setupFixture({ withGuidelineCorpus: true })
    const visit = await createOutpatientVisit(fixture, '常规随诊')
    insertCondition(fixture, { ...visit, code: 'I25.1', display: '冠心病' })
    const observationId = insertLabObservation(fixture, { ...visit, code: '2160-0', display: '血清肌酐', unit: 'umol/L', value: 160 })
    const packId = 'coronary-cad'
    const path = `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=order-draft-select`
    const before = await fixture.read('doctor', path, clinicalPromptBundleSchema)
    expect(before.cards.some(card => card.packId === packId && card.basedOnFactVersions.some(ref => ref.recordId === observationId)), JSON.stringify(before.cards.map(card => ({ packId: card.packId, category: card.category, refs: card.basedOnFactVersions })))).toBe(true)
    const scope = currentScope(fixture)
    const original = fixture.runtime.fhir.read(scope, 'Observation', observationId)
    fixture.runtime.fhir.update(scope, { ...original, status: 'corrected', valueQuantity: { value: 170, unit: 'umol/L' } }, original.meta!.versionId!)
    const cookie = await fixture.login('doctor')
    const actor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
    await fixture.runtime.workflow.promptCards.handleReportArrived(actor, { ...visit, id: visit.caseId, kind: 'outpatient' })
    const amended = await fixture.read('doctor', path, clinicalPromptBundleSchema)
    const stale = amended.cards.filter(card => card.packId === packId && card.stale)
    expect(stale.length).toBeGreaterThan(0)
    const snapshots = () => fixture.runtime.database.driver.prepare('SELECT card_json FROM clinical_prompt_card_snapshot WHERE subject_id = ? AND pack_id = ?').all(visit.caseId, packId)
      .map(row => clinicalPromptCardSchema.parse(JSON.parse(z.object({ card_json: z.string() }).parse(row).card_json)))
    const retained = snapshots().filter(card => card.stale)
    expect(retained.length).toBeGreaterThan(0)
    if (action === 'disable') {
      await parsePciResponse(adminDiseasePackEnablementResponseSchema, await fixture.request('admin', `/api/his/v1/admin/disease-packs/${packId}/disable`, { scope: { kind: 'hospital' }, expectedRevision: 1 }))
    } else {
      const base = fixture.runtime.workflow.diseasePacks.registry.getArtifact(packId)
      await installAndEnableFixturePack(fixture.runtime, await fixture.login('admin'), versionedArtifact(base, '2099.0.0'), 1)
    }
    expect(snapshots()).toEqual(expect.arrayContaining(retained))
    const current = await fixture.read('doctor', path, clinicalPromptBundleSchema)
    const cards = current.cards.filter(card => card.packId === packId)
    if (action === 'disable') expect(cards).toEqual([])
    else {
      expect(cards.length).toBeGreaterThan(0)
      expect(cards.every(card => card.packVersion === '2099.0.0')).toBe(true)
    }
    if (action === 'disable') expect(snapshots()).toEqual(expect.arrayContaining(retained))
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start'], 1)
  })

  it('接诊与事实变化各生成一次建议，开单提示零模型调用, preserve multi-pack side-by-side cards, trial badges, and audit dismissals', async () => {
    const { fixture, modelCalls } = await setupFixture({
      withGuidelineCorpus: true,
      withSyntheticPack: true,
    })
    const visit = await createOutpatientVisit(fixture, '胸闷胸痛伴活动后气短')
    const packPath = `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs`
    const suggestion = (await fixture.read('doctor', packPath, diseasePackRuntimeBundleSchema)).packs.find(entry => entry.packId === 'coronary-cad')!
    expect(suggestion.bindingStatus).toBe('suggested')
    await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request('doctor', `${packPath}/coronary-cad/toggle`, {
      expectedVersion: suggestion.manualOverrideVersion, overrideMode: 'enabled', note: '合成医生确认胸痛评估',
    }))
    insertCondition(fixture, {
      code: 'R07.4',
      display: '胸痛',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
    })
    insertCondition(fixture, {
      code: 'I25.1',
      display: '冠状动脉粥样硬化性心脏病',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
    })
    insertLabObservation(fixture, {
      code: '89579-7',
      display: '高敏肌钙蛋白 I',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
      unit: 'ng/L',
      value: 45,
    })

    const openBundle = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    expect(openBundle.llmInvocationCount).toBe(1)
    await waitForAdvice(() => fixture.read('doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`, clinicalPromptBundleSchema))
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start'], 2)

    // 门诊不出床旁缺项卡；排雷清单照常出现
    expect(openBundle.cards.some(c => c.category === 'missing-fact')).toBe(false)
    expect(openBundle.cards.some(c => c.category === 'rule-out-checklist' && c.packId === 'coronary-cad')).toBe(true)
    expect(openBundle.cards.some(c => c.category === 'rule-out-checklist' && c.packId === 'synthetic-test-syndrome')).toBe(true)

    // Multi-pack side-by-side groups retain each pack's own packId and riskTags without platform arbitration
    const ruleOutGroup = openBundle.sideBySideGroups.find(g => g.groupKey === 'encounter-open:rule-out-checklist')
    expect(ruleOutGroup?.packIds).toEqual(['coronary-cad', 'synthetic-test-syndrome'])
    const coronaryRuleOut = openBundle.cards.find(c => c.category === 'rule-out-checklist' && c.packId === 'coronary-cad')!
    expect(coronaryRuleOut.riskTags.some(t => t.id === 'troponin-positive-acs-risk')).toBe(true)

    // Auto-verified knowledge cards carry trial badge & disclaimer
    const autoVerifiedClaimCard = openBundle.cards.find(c => c.knowledgeStatus === 'auto-verified')
    expect(autoVerifiedClaimCard).toBeDefined()
    expect(autoVerifiedClaimCard?.trialBadgeZh).toBe('试用版')
    expect(autoVerifiedClaimCard?.trialDisclaimerZh).toBe('未经医生审核')

    // Snapshots persisted with fact version bindings
    const snapshotRows = fixture.runtime.database.driver.prepare(`
      SELECT COUNT(*) AS cnt FROM clinical_prompt_card_snapshot
      WHERE subject_kind = 'outpatient' AND subject_id = ?
    `).get(visit.caseId) as { cnt: number }
    expect(snapshotRows.cnt).toBeGreaterThanOrEqual(openBundle.cards.length)

    // Sync order-draft-select with DAPT template emits bleeding risk card requiring audited dismissal reason
    const orderDraftBundle = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=order-draft-select&selectedTemplateId=cad-pci-secondary-prevention`,
      clinicalPromptBundleSchema,
    )
    expect(orderDraftBundle.llmInvocationCount).toBe(0)
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start'], 2)

    const daptCard = orderDraftBundle.cards.find(
      c => c.category === 'order-set-risk' && c.riskTags.some(t => t.id === 'dapt-bleeding-risk'),
    )
    expect(daptCard).toBeDefined()
    expect(daptCard!.overrideReasons).toContain('clinical-judgement')
    // 风险提示挂靠到组套内触发该风险的药品行
    const coronaryDapt = orderDraftBundle.cards.find(
      c => c.cardId === 'order-draft-select:risk-tag:coronary-cad:dapt-bleeding-risk',
    )
    expect(coronaryDapt?.attachTargets?.candidateClasses).toEqual(['antiplatelet-aspirin', 'p2y12'])
    expect(coronaryDapt?.attachTargets?.catalogItemIds).toEqual(expect.arrayContaining(['medication-pci-aspirin', 'medication-pci-clopidogrel']))
    expect(coronaryDapt?.attachTargets?.templateId).toBe('cad-pci-secondary-prevention')
    expect(coronaryDapt?.detail).not.toContain('cad-pci-secondary-prevention')

    // Non-recognition order-set-risk card still strictly rejects omitted reasonCode/note
    const missingOrderSetReason = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(daptCard!.cardId)}/dismiss`,
      { timing: 'order-draft-select' },
    )
    expect(missingOrderSetReason.status).toBe(400)
    expect(apiErrorSchema.parse(await missingOrderSetReason.json()).error.code).toBe('INVALID_INPUT')

    const dismissRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(daptCard!.cardId)}/dismiss`,
      {
        reasonCode: 'clinical-judgement',
        note: '已核对患者既往无消化道出血史且合并质子泵抑制剂保护，维持 DAPT 草稿',
        timing: 'order-draft-select',
      },
    )
    expect(dismissRes.status, await dismissRes.clone().text()).toBe(200)
    const dismissed = clinicalPromptDismissResponseSchema.parse(await dismissRes.json())
    expect(dismissed.data.status).toBe('dismissed')
    expect(dismissed.data.dismissal?.reasonCode).toBe('clinical-judgement')

    const dismissalRow = fixture.runtime.database.driver.prepare(`
      SELECT reason_code, note, actor_id FROM clinical_prompt_card_dismissal
      WHERE subject_kind = 'outpatient' AND subject_id = ? AND card_id = ?
    `).get(visit.caseId, daptCard!.cardId) as { actor_id: string; note: string; reason_code: string } | undefined
    expect(dismissalRow?.reason_code).toBe('clinical-judgement')

    // Dismissed card disappears from default display and reappears under includeDismissed=true
    const afterDismiss = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=order-draft-select&selectedTemplateId=cad-pci-secondary-prevention`,
      clinicalPromptBundleSchema,
    )
    expect(afterDismiss.cards.some(c => c.cardId === daptCard!.cardId)).toBe(false)

    const withDismissed = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=order-draft-select&selectedTemplateId=cad-pci-secondary-prevention&includeDismissed=true`,
      clinicalPromptBundleSchema,
    )
    expect(withDismissed.cards.find(c => c.cardId === daptCard!.cardId)?.status).toBe('dismissed')
  })

  it('async report-arrived hook marks amended-report prompt snapshots stale', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: true })
    const stay = await fixture.preparePciAdmission([])
    const admin = await fixture.login('admin')

    // Issue, send, and complete pre-installed inpatient creatinine (2160-0) report
    const issuedCr = (await parsePciResponse(
      inpatientInvestigationResponseSchema,
      await fixture.request('inpatient-doctor', `${stay.path}/investigations/issue`, {
        catalogVersion: 1,
        encounterVersion: stay.encounterVersion,
        selection: { catalogItemId: 'hospital-lab-pci-creatinine', indicationCode: 'clinical-assessment', kind: 'laboratory' },
      }),
    )).data.laboratoryRequests.find(r => r.catalogItemId === 'hospital-lab-pci-creatinine')!
    expect(
      (await fixture.request('ward-nurse', `${stay.path}/investigations/send`, {
        expectedRequestVersion: issuedCr.version,
        requestId: issuedCr.id,
        serviceRequestVersion: issuedCr.serviceRequestVersion,
        taskVersion: issuedCr.taskVersion,
      })).status,
    ).toBe(200)
    for (let step = 0; step < 20; step++) {
      const dispatched = await fixture.runtime.dispatcher.dispatchOnce()
      if (dispatched === undefined || dispatched.kind === 'laboratory.report-request') break
    }

    const crReported = (await fixture.read(
      'inpatient-doctor',
      `${stay.path}/investigations`,
      inpatientInvestigationsSchema,
    )).laboratoryRequests.find(r => r.id === issuedCr.id)!
    expect(crReported.report).toBeDefined()

    const correctReport = async (req: typeof crReported, value: number, conclusion: string) => {
      const res = await fixture.runtime.app.request(
        `/api/his/v1/laboratory-requests/${req.id}/reports/${req.report!.diagnosticReportId}/actions/correct`,
        {
          body: JSON.stringify({
            expectedVersions: {
              [`DiagnosticReport/${req.report!.diagnosticReportId}`]: req.report!.diagnosticReportVersion,
            },
            input: {
              conclusion,
              expectedRequestVersion: req.version,
              reason: '复核仪器检测值后正式更正报告',
              results: [{ code: '2160-0', value }],
            },
          }),
          headers: {
            'content-type': 'application/json',
            cookie: admin,
            'idempotency-key': randomUUID(),
            origin: 'http://localhost',
          },
          method: 'POST',
        },
      )
      expect(res.status, await res.clone().text()).toBe(200)
    }

    // Correct creatinine to 4.0 mg/dL (eGFR < 30), then persist order-sign prompt card bound to Observation(2160-0)
    await correctReport(crReported, 4.0, '血清肌酐复核升至 4.0 mg/dL（重度肾功能减退）。')

    const orderSignBeforeAmend = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-prompts?timing=order-sign&catalogItemId=medication-dapagliflozin`,
      clinicalPromptBundleSchema,
    )
    const renalGateCard = orderSignBeforeAmend.cards.find(
      c => c.category === 'quality-gate' && c.basedOnFactVersions.some(v => v.itemCode === '2160-0'),
    )!
    expect(renalGateCard).toBeDefined()
    expect(renalGateCard.stale).toBe(false)

    // Correct creatinine report back to 0.9 mg/dL -> DiagnosticReport/* post-commit listener marks snapshot stale!
    const crAfterFirstCorrect = (await fixture.read(
      'inpatient-doctor',
      `${stay.path}/investigations`,
      inpatientInvestigationsSchema,
    )).laboratoryRequests.find(r => r.id === issuedCr.id)!
    await correctReport(crAfterFirstCorrect, 0.9, '仪器复测确认血清肌酐为 0.9 mg/dL，更正原报告。')

    const orderSignAfterAmend = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-prompts?timing=order-sign&catalogItemId=medication-dapagliflozin`,
      clinicalPromptBundleSchema,
    )
    const staleCard = orderSignAfterAmend.cards.find(c => c.cardId === renalGateCard.cardId)
    expect(staleCard?.stale).toBe(true)
    expect(staleCard?.staleReason).toContain('2160-0')
  })

  it('sync quality-gate timings mirror all 4 ClinicalQualityService gates into ClinicalPromptCards without altering gate blocking/override semantics', async () => {
    const { fixture, modelCalls } = await setupFixture({ withGuidelineCorpus: true })

    // Outpatient order-sign & encounter-complete
    const visit = await createOutpatientVisit(fixture, '胸闷评估合并严重肾功能不全')
    const doctorCookie = await fixture.login('doctor')
    const gate = await satisfyOutpatientOrderPrerequisites(fixture.runtime, doctorCookie, visit.caseId)
    await waitForAmbientIdle(fixture, visit.caseId)
    insertCondition(fixture, {
      code: 'I25.1',
      display: '冠状动脉粥样硬化性心脏病',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
    })
    insertSerumCreatinineReport(fixture, {
      caseId: visit.caseId,
      encounterId: visit.encounterId,
      patientId: visit.patientId,
      valueMgDl: 3.8,
    })
    // Save active prescription draft with metformin using PUT so order-sign hits proven eGFR < 30 red line!
    const draftRes = await fixture.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
          input: {
            expectedDraftVersion: 0,
            items: [
              {
                catalogItemId: 'medication-metformin',
                courseDays: 14,
                doseText: '0.5 g',
                frequencyCode: 'BID',
                quantity: 28,
                routeCode: 'PO',
              },
            ],
          },
        }),
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
        },
        method: 'PUT',
      },
    )
    expect(draftRes.status, await draftRes.clone().text()).toBe(200)
    prescriptionDraftResponseSchema.parse(await draftRes.json())

    const expectedRxQuality = await fixture.read(
      'doctor',
      `/api/his/v1/encounters/${visit.encounterId}/clinical-quality?gate=outpatient-prescription`,
      clinicalQualityCheckSchema,
    )
    expect(expectedRxQuality.status).toBe('blocked')
    expect(expectedRxQuality.redLines.length).toBeGreaterThan(0)

    const orderSignPrompts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=order-sign`,
      clinicalPromptBundleSchema,
    )
    expect(orderSignPrompts.llmInvocationCount).toBe(0)
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start', 'diagnosis-revised'], 2)
    const gateCards = orderSignPrompts.cards.filter(c => c.category === 'quality-gate')
    expect(gateCards.some(c => c.blockingTier === 'red-line' && c.indicator === 'critical')).toBe(true)
    expect(gateCards.length).toBe(expectedRxQuality.redLines.length + expectedRxQuality.alerts.length)

    // Outpatient completion gate wraps alert tier cleanly
    const completePrompts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-complete`,
      clinicalPromptBundleSchema,
    )
    const expectedCompleteQuality = await fixture.read(
      'doctor',
      `/api/his/v1/encounters/${visit.encounterId}/clinical-quality?gate=outpatient-completion`,
      clinicalQualityCheckSchema,
    )
    expect(completePrompts.cards.filter(c => c.category === 'quality-gate').length).toBe(
      expectedCompleteQuality.redLines.length + expectedCompleteQuality.alerts.length,
    )

    // Inpatient pci-plan & discharge timings mirror inpatient ClinicalQualityService gates
    const stay = await fixture.preparePciAdmission([], { baselineCreatinineUmolL: 92 })
    const expectedPciQuality = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-quality?gate=inpatient-pci-plan`,
      clinicalQualityCheckSchema,
    )
    const pciPrompts = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-prompts?timing=action&actionContext=${encodeURIComponent(JSON.stringify({ actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' }))}`,
      clinicalPromptBundleSchema,
    )
    expect(pciPrompts.llmInvocationCount).toBe(0)
    expect(pciPrompts.cards.filter(c => c.category === 'quality-gate').length).toBe(
      expectedPciQuality.redLines.length + expectedPciQuality.alerts.length,
    )
  })

  it('通过真实 HTTP 匹配另一个合成动作上下文，拒绝未声明、错主体和未登记动作', async () => {
    const packDir = await mkdtemp(join(tmpdir(), 'clinmesh-action-context-'))
    cleanups.push(() => rm(packDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, packDir, { recursive: true })
    const actionContext = { actionId: 'inpatient.discharge.issue', contextKey: 'synthetic-specialist-review' }
    const clinicalPath = join(packDir, 'data/clinical.json')
    const clinical = JSON.parse(await readFile(clinicalPath, 'utf8')) as Record<string, unknown>
    const content = `${JSON.stringify({ ...clinical, actionContexts: [actionContext], riskTags: [{
      id: 'synthetic-action-risk', labelZh: '合成专科动作核查', severity: 'warning',
      timing: 'action', actionContext,
      condition: { kind: 'fact', category: 'diagnosis', itemCodes: ['I25.103'], presence: 'present', requireEligible: true },
    }] }, null, 2)}\n`
    await writeFile(clinicalPath, content)
    const checksumPath = join(packDir, 'checksums.json')
    const checksums = JSON.parse(await readFile(checksumPath, 'utf8')) as { files: Array<{ path: string; sha256: string }> }
    checksums.files = checksums.files.map(file => file.path === 'data/clinical.json'
      ? { ...file, sha256: createHash('sha256').update(content).digest('hex') } : file)
    await writeFile(checksumPath, `${JSON.stringify(checksums, null, 2)}\n`)
    const { fixture, modelCalls } = await setupFixture({ syntheticPackDir: packDir, withSyntheticPack: true, withGuidelineCorpus: true })
    const stay = await fixture.preparePciAdmission([], { baselineCreatinineUmolL: 92, adoptPackId: 'synthetic-test-syndrome' })
    const query = (context: unknown) => `timing=action&actionContext=${encodeURIComponent(JSON.stringify(context))}`
    const bundle = await fixture.read('inpatient-doctor', `${stay.path}/clinical-prompts?${query(actionContext)}`, clinicalPromptBundleSchema)
    expect(bundle.cards).toContainEqual(expect.objectContaining({ timing: 'action', actionContext, summary: '合成专科动作核查' }))
    expect(bundle.llmInvocationCount).toBe(0)
    expect(modelCalls).toHaveLength(0)
    const syntheticCard = bundle.cards.find(card => card.summary === '合成专科动作核查')!
    const dismissalState = () => ({
      dismissals: fixture.runtime.database.driver.prepare('SELECT * FROM clinical_prompt_card_dismissal').all(),
      snapshots: fixture.runtime.database.driver.prepare('SELECT * FROM clinical_prompt_card_snapshot').all(),
      successAudits: fixture.runtime.database.driver.prepare("SELECT * FROM audit_log WHERE operation = 'inpatient.clinical-prompts.dismiss' AND outcome = 'success'").all(),
    })
    const beforeDismiss = dismissalState()
    for (const invalidContext of [
      { timing: 'action', actionContext: { actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' } },
      { timing: 'action', actionContext: { ...actionContext, contextKey: 'different-context' } },
      { timing: 'action' },
      { timing: 'encounter-open' },
      {},
    ]) {
      const rejected = await fixture.request('inpatient-doctor', `${stay.path}/clinical-prompts/${encodeURIComponent(syntheticCard.cardId)}/dismiss`, {
        ...invalidContext, reasonCode: 'clinical-judgement', note: '合成测试：动作卡必须明确匹配上下文',
      })
      expect(rejected.status, JSON.stringify(invalidContext)).toBe(400)
      expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('INVALID_INPUT')
      expect(dismissalState()).toEqual(beforeDismiss)
    }
    const dismissKey = randomUUID()
    const dismissBody = { timing: 'action', actionContext, reasonCode: 'clinical-judgement', note: '合成测试：匹配上下文后忽略' }
    const dismissed = await parsePciResponse(clinicalPromptDismissResponseSchema, await fixture.request(
      'inpatient-doctor', `${stay.path}/clinical-prompts/${encodeURIComponent(syntheticCard.cardId)}/dismiss`, dismissBody, dismissKey,
    ))
    expect(dismissed.data).toMatchObject({ timing: 'action', actionContext, status: 'dismissed' })
    const afterDismiss = dismissalState()
    const replayed = await parsePciResponse(clinicalPromptDismissResponseSchema, await fixture.request(
      'inpatient-doctor', `${stay.path}/clinical-prompts/${encodeURIComponent(syntheticCard.cardId)}/dismiss`, dismissBody, dismissKey,
    ))
    expect(replayed).toEqual(dismissed)
    expect(dismissalState()).toEqual(afterDismiss)
    for (const invalid of [
      { ...actionContext, contextKey: 'undeclared' },
      { ...actionContext, actionId: 'arbitrary.write' },
      { ...actionContext, path: '/arbitrary' },
    ]) {
      const response = await fixture.request('inpatient-doctor', `${stay.path}/clinical-prompts?${query(invalid)}`)
      expect(response.status, await response.clone().text()).toBe(400)
    }
    const visit = await createOutpatientVisit(fixture)
    const wrongSubject = await fixture.request('doctor', `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?${query(actionContext)}`)
    expect(wrongSubject.status).toBe(400)
    const open = await fixture.read('inpatient-doctor', `${stay.path}/clinical-prompts?timing=encounter-open`, clinicalPromptBundleSchema)
    expect(open.cards.flatMap(card => card.riskTags).some(tag => tag.id === 'synthetic-action-risk')).toBe(false)
  })

  it('PCI 业务入口消费包声明动作提示，确认无需先查询提示接口', async () => {
    const packDir = await mkdtemp(join(tmpdir(), 'clinmesh-pci-action-context-'))
    cleanups.push(() => rm(packDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, packDir, { recursive: true })
    const actionContext = { actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' }
    const clinicalPath = join(packDir, 'data/clinical.json')
    const clinical = JSON.parse(await readFile(clinicalPath, 'utf8')) as Record<string, unknown>
    const content = `${JSON.stringify({ ...clinical, actionContexts: [actionContext], riskTags: [{
      id: 'synthetic-pci-action-risk', labelZh: '合成 PCI 动作核查', severity: 'warning',
      timing: 'action', actionContext,
      condition: { kind: 'fact', category: 'diagnosis', itemCodes: ['I25.103'], presence: 'present', requireEligible: true },
    }] }, null, 2)}\n`
    await writeFile(clinicalPath, content)
    const checksumPath = join(packDir, 'checksums.json')
    const checksums = JSON.parse(await readFile(checksumPath, 'utf8')) as { files: Array<{ path: string; sha256: string }> }
    checksums.files = checksums.files.map(file => file.path === 'data/clinical.json'
      ? { ...file, sha256: createHash('sha256').update(content).digest('hex') } : file)
    await writeFile(checksumPath, `${JSON.stringify(checksums, null, 2)}\n`)
    const { fixture, modelCalls } = await setupFixture({ syntheticPackDir: packDir, withSyntheticPack: true, withGuidelineCorpus: true })
    const stay = await fixture.preparePciAdmission([], { baselineCreatinineUmolL: 92, adoptPackId: 'synthetic-test-syndrome' })
    const scope = currentScope(fixture)
    const readActionSnapshots = () => fixture.runtime.database.driver.prepare(`
      SELECT card_json FROM clinical_prompt_card_snapshot
      WHERE workspace_id = ? AND epoch = ? AND subject_id = ? AND timing = 'action'
    `).all(scope.workspaceId, scope.epoch, stay.admissionId).map(row =>
      clinicalPromptCardSchema.parse(JSON.parse(z.object({ card_json: z.string() }).parse(row).card_json)),
    )
    const expectedCard = { timing: 'action', actionContext, summary: '合成 PCI 动作核查', packId: 'synthetic-test-syndrome' }
    expect(readActionSnapshots()).toContainEqual(expect.objectContaining(expectedCard))
    fixture.runtime.database.driver.prepare(`
      DELETE FROM clinical_prompt_card_snapshot WHERE workspace_id = ? AND epoch = ? AND subject_id = ? AND timing = 'action'
    `).run(scope.workspaceId, scope.epoch, stay.admissionId)
    const selection = await fixture.read('inpatient-doctor', `${stay.path}/pci-selection`, inpatientPciSelectionSchema)
    const confirmed = await parsePciResponse(inpatientPciSelectionResponseSchema, await fixture.request(
      'inpatient-doctor', `${stay.path}/pci-selection/confirm`, {
        expectedVersion: selection.confirmation?.version ?? 0,
        parameters: {
          requestId: stay.requestId, treatmentPlan: '合成 PCI 计划', targetSite: '前降支中段',
          measurements: [], plannedQuantities: [], approvedMaterialIds: [],
        },
      },
    ))
    expect(confirmed.data.confirmation?.parameters.requestId).toBe(stay.requestId)
    expect(readActionSnapshots()).toContainEqual(expect.objectContaining(expectedCard))
    await parsePciResponse(diseasePackToggleResponseSchema, await fixture.request(
      'inpatient-doctor', `${stay.path}/disease-packs/synthetic-test-syndrome/toggle`,
      { expectedVersion: (await fixture.read('inpatient-doctor', `${stay.path}/disease-packs`, diseasePackRuntimeBundleSchema)).packs.find(entry => entry.packId === 'synthetic-test-syndrome')!.manualOverrideVersion, overrideMode: 'disabled', note: '合成测试：停用包不再消费该包动作风险卡' },
    ))
    fixture.runtime.database.driver.prepare(`
      DELETE FROM clinical_prompt_card_snapshot WHERE workspace_id = ? AND epoch = ? AND subject_id = ? AND timing = 'action'
    `).run(scope.workspaceId, scope.epoch, stay.admissionId)
    const reconfirmed = await parsePciResponse(inpatientPciSelectionResponseSchema, await fixture.request(
      'inpatient-doctor', `${stay.path}/pci-selection/confirm`, {
        expectedVersion: confirmed.data.confirmation!.version,
        parameters: confirmed.data.confirmation!.parameters,
      },
    ))
    expect(reconfirmed.data.confirmation?.version).toBe(confirmed.data.confirmation!.version + 1)
    expect(readActionSnapshots().some(card => card.summary === expectedCard.summary)).toBe(false)
    expect(modelCalls).toHaveLength(0)
  })

  it('旧 PCI 提示卡、忽略与安全审计保留原引用，旧命令只重放已有回执', async () => {
    const { fixture } = await setupFixture()
    const stay = await fixture.preparePciAdmission([], { baselineCreatinineUmolL: 92 })
    const scope = currentScope(fixture)
    const cookie = await fixture.login('inpatient-doctor')
    const actor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor
    const legacyCard = {
      cardId: 'pci-plan:quality:PCI_NON_ISCHEMIC_LESION', timing: 'pci-plan', category: 'quality-gate',
      detail: '合成历史 PCI 计划依据', indicator: 'warning', knowledgeSnapshotVersion: null,
      knowledgeStatus: 'published', packId: null, packVersion: null, source: { label: '合成历史质控' },
      summary: '合成历史 PCI 计划警示', stale: true,
    }
    fixture.runtime.database.driver.prepare(`INSERT INTO clinical_prompt_card_snapshot
      (workspace_id, epoch, subject_kind, subject_id, encounter_id, card_id, timing, delivery_mode, based_on_fact_versions_json, card_json, created_at, created_as_of)
      VALUES (?, ?, 'inpatient', ?, ?, ?, 'pci-plan', 'display', '[]', ?, ?, ?)`)
      .run(scope.workspaceId, scope.epoch, stay.admissionId, stay.admissionId, legacyCard.cardId, JSON.stringify(legacyCard), scope.virtualTime, scope.virtualTime)
    fixture.runtime.database.driver.prepare(`INSERT INTO clinical_prompt_card_dismissal VALUES (?, ?, 'inpatient', ?, ?, NULL, 'clinical-judgement', '合成历史忽略依据', ?, ?, 'legacy-dismiss-audit')`)
      .run(scope.workspaceId, scope.epoch, stay.admissionId, legacyCard.cardId, actor.actorId, scope.virtualTime)
    fixture.runtime.database.driver.prepare(`INSERT INTO clinical_prompt_safety_block_audit VALUES (?, ?, 'legacy-safety-audit', 'inpatient', ?, ?, 'pci-plan', NULL, 'forbidden-action', '合成历史拦截', '{}', ?)`)
      .run(scope.workspaceId, scope.epoch, stay.admissionId, scope.virtualTime, actor.actorId)
    const query = `timing=action&actionContext=${encodeURIComponent(JSON.stringify({ actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' }))}`
    const hidden = await fixture.read('inpatient-doctor', `${stay.path}/clinical-prompts?${query}`, clinicalPromptBundleSchema)
    expect(hidden.cards.some(card => card.cardId === legacyCard.cardId)).toBe(false)
    const history = await fixture.read('inpatient-doctor', `${stay.path}/clinical-prompts?${query}&includeDismissed=true`, clinicalPromptBundleSchema)
    expect(history.cards).toContainEqual(expect.objectContaining({
      cardId: legacyCard.cardId, timing: 'action',
      actionContext: { actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' },
      dismissal: expect.objectContaining({ auditId: 'legacy-dismiss-audit', note: '合成历史忽略依据' }),
    }))
    expect(history.blockedAuditCount).toBeGreaterThanOrEqual(1)
    const input = { admissionId: stay.admissionId, cardId: legacyCard.cardId, timing: 'pci-plan', reasonCode: 'clinical-judgement', note: '合成历史回执依据' }
    const key = randomUUID()
    const receipt = fixture.runtime.commands.execute({
      context: actor, dataSchema: z.unknown(), expectedVersions: {}, idempotencyKey: key,
      input, operation: 'inpatient.clinical-prompts.dismiss',
    }, () => ({ data: legacyCard, effects: [] }))
    const { admissionId: _admissionId, cardId: _cardId, ...body } = input
    const replay = await parsePciResponse(clinicalPromptDismissResponseSchema, await fixture.request('inpatient-doctor', `${stay.path}/clinical-prompts/${legacyCard.cardId}/dismiss`, body, key))
    expect(replay).toMatchObject({ auditId: receipt.auditId, requestId: receipt.requestId, data: { cardId: legacyCard.cardId, timing: 'action' } })
    const newLegacyWrite = await fixture.request('inpatient-doctor', `${stay.path}/clinical-prompts/${legacyCard.cardId}/dismiss`, body)
    expect(newLegacyWrite.status).toBe(400)
  })

  it('skips packs whose knowledge is not yet effective at the virtual clock when replaying asOf history', async () => {
    const futurePackDir = await mkdtemp(join(tmpdir(), 'clinmesh-future-knowledge-'))
    cleanups.push(() => rm(futurePackDir, { recursive: true, force: true }))
    await cp(SYNTHETIC_PACK_DIR, futurePackDir, { recursive: true })
    const knowledgePath = join(futurePackDir, 'data', 'knowledge.json')
    const knowledge = await readFile(knowledgePath, 'utf8')
    const updatedKnowledge = knowledge.replaceAll(/"effectiveFrom": "[^"]+"/g, '"effectiveFrom": "2026-12-01T00:00:00Z"')
    await writeFile(knowledgePath, updatedKnowledge)
    const checksumsPath = join(futurePackDir, 'checksums.json')
    const checksums = JSON.parse(await readFile(checksumsPath, 'utf8')) as { files: Array<{ path: string; sha256: string }> }
    const newSha = createHash('sha256').update(updatedKnowledge, 'utf8').digest('hex')
    checksums.files = checksums.files.map(entry =>
      entry.path === 'data/knowledge.json' ? { ...entry, sha256: newSha } : entry)
    await writeFile(checksumsPath, `${JSON.stringify(checksums, null, 2)}\n`)
    const { fixture } = await setupFixture({ syntheticPackDir: futurePackDir, withGuidelineCorpus: true, withSyntheticPack: true })
    const visit = await createOutpatientVisit(fixture, 'PCI 术后门诊复诊二级预防评估')
    insertCondition(fixture, {
      code: 'I25.1',
      display: '冠状动脉粥样硬化性心脏病',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
      recordedDate: '2026-06-10T09:00:00Z',
    })

    const replay = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&asOf=2026-06-15T00:00:00Z`,
      clinicalPromptBundleSchema,
    )
    expect(replay.historicalReplay?.latestSnapshotVersions['coronary-cad']).toBe('2026.08.v2')
    expect(replay.historicalReplay?.latestSnapshotVersions).not.toHaveProperty('synthetic-test-syndrome')
  })

  it('replays historical knowledge snapshot asOf 2026-06-15 (2026.06.v1), diffs against 2026.08.v2 on reevaluation, and hides retired claims', async () => {
    const { fixture, modelCalls } = await setupFixture({ withGuidelineCorpus: true })
    const visit = await createOutpatientVisit(fixture, 'PCI 术后门诊复诊二级预防评估')
    const historicalTs = '2026-06-10T09:00:00Z'
    insertCondition(fixture, {
      code: 'I25.1',
      display: '冠状动脉粥样硬化性心脏病',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
      recordedDate: historicalTs,
    })
    insertProcedure(fixture, {
      code: '00.66',
      display: '经皮冠状动脉介入治疗（PCI）',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
      performedDateTime: historicalTs,
    })

    // Historical asOf replay: sees 2026.06.v1 with legacy claim still active
    const replayBundle = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&asOf=2026-06-15T00:00:00Z`,
      clinicalPromptBundleSchema,
    )
    expect(replayBundle.llmInvocationCount).toBe(0)
    expectOnlyDraftAndAdvice(modelCalls, ['encounter-start'], 1)
    expect(replayBundle.historicalReplay).toMatchObject({
      asOf: '2026-06-15T00:00:00Z',
      baselineSnapshotVersions: { 'coronary-cad': '2026.06.v1' },
      latestSnapshotVersions: { 'coronary-cad': '2026.08.v2' },
      reevaluated: false,
    })
    expect(replayBundle.cards.some(c => c.source.claimId === 'coronary-claim-legacy-bms-check')).toBe(true)

    // Re-evaluate against latest snapshot (2026.08.v2): marks added/updated diffs and hides retired claim from active cards
    const diffBundle = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&asOf=2026-06-15T00:00:00Z&reevaluateWithLatestKnowledge=true`,
      clinicalPromptBundleSchema,
    )
    expect(diffBundle.llmInvocationCount).toBe(0)
    expect(diffBundle.historicalReplay?.reevaluated).toBe(true)
    expect(diffBundle.historicalReplay?.retiredHiddenClaimIds).toContain('coronary-claim-legacy-bms-check')

    // Retired claim MUST NOT appear in visible cards
    expect(diffBundle.cards.some(c => c.source.claimId === 'coronary-claim-legacy-bms-check')).toBe(false)

    // New 2026.08.v2 DAPT threshold claim appears as added; continuing claims appear as updated
    expect(diffBundle.cards.find(c => c.source.claimId === 'coronary-claim-dapt-precise-threshold')?.diffStatus).toBe('added')
    expect(diffBundle.cards.find(c => c.source.claimId === 'coronary-claim-pci-des-over-bms')?.diffStatus).toBe('updated')
    expect(
      diffBundle.reevaluateDiffs?.find(d => d.claimId === 'coronary-claim-legacy-bms-check')?.diffStatus,
    ).toBe('retired-hidden')
  })

  it('deterministic safety filter blocks unsafe prescription candidates, inapplicable-pack treatments, and leaks zero blocked items to clinical prompts', async () => {
    const { fixture } = await setupFixture({
      withGuidelineCorpus: true,
      withSyntheticPack: true,
    })

    // Part A: Outpatient with CAD + hypertension + severe renal impairment (creatinine 4.2 mg/dL -> eGFR < 30) + allergy to metformin + pregnancy diagnosis (O99.8 triggers synthetic inapplicable for female patient)
    const visit = await createOutpatientVisit(fixture, '胸闷伴高血压复诊配药评估', 'female')
    insertCondition(fixture, { code: 'I25.1', display: '冠状动脉粥样硬化性心脏病', encounterId: visit.encounterId, patientId: visit.patientId })
    insertCondition(fixture, { code: 'I10', display: '原发性高血压', encounterId: visit.encounterId, patientId: visit.patientId })
    insertCondition(fixture, { code: 'O99.8', display: '妊娠合并症（合成包不适用测试）', encounterId: visit.encounterId, patientId: visit.patientId })
    insertSerumCreatinineReport(fixture, { caseId: visit.caseId, encounterId: visit.encounterId, patientId: visit.patientId, valueMgDl: 4.2 })
    insertAllergyIntolerance(fixture, { code: 'medication-metformin', display: '二甲双胍', patientId: visit.patientId })

    // Verify deterministic safety filter intercepts inapplicable-pack interventions while keeping inapplicable notice & checklists
    const openPrompts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    expect(openPrompts.llmInvocationCount).toBe(1)
    expect(openPrompts.cards.some(c => c.category === 'inapplicable-population' && c.packId === 'synthetic-test-syndrome')).toBe(true)
    expect(openPrompts.cards.some(c => c.category === 'inapplicable-population' && c.packId === 'coronary-cad' && c.summary.includes('超出本包范围，请医生自行决策'))).toBe(true)

    // Exercise deterministic safety filter over candidate medication cards: metformin blocked pre-display (`red-line` / `allergy`), safe amlodipine preserved!
    const doctorCookie = await fixture.login('doctor')
    const doctorActor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const candidateMetformin = clinicalPromptCardSchema.parse({
      cardId: 'cand:unsafe-metformin',
      category: 'recommendation',
      deliveryMode: 'display',
      detail: '测试严重肾功能不全（eGFR < 30）与过敏场景下展示前确定性安全过滤拦截二甲双胍。',
      indicator: 'warning',
      knowledgeSnapshotVersion: null,
      knowledgeStatus: 'published',
      packId: null,
      packVersion: null,
      source: { label: '合成用药核查' },
      suggestions: [{
        actionKind: 'draft-medication',
        catalogItemId: 'medication-metformin',
        doseText: '0.5 g',
        frequencyCode: 'BID',
        id: 'sug-metformin',
        isDraftOnly: true,
        labelZh: '二甲双胍片 0.5 g BID',
        medicationKey: 'medication-metformin',
        routeCode: 'PO',
      }],
      summary: '二甲双胍片 0.5 g BID',
      timing: 'order-sign',
    })
    const candidateAmlodipine = clinicalPromptCardSchema.parse({
      cardId: 'cand:safe-amlodipine',
      category: 'recommendation',
      deliveryMode: 'display',
      detail: '在肾功能减退情况下安全可保留的降压候选药物。',
      indicator: 'info',
      knowledgeSnapshotVersion: null,
      knowledgeStatus: 'published',
      packId: null,
      packVersion: null,
      source: { label: '合成用药核查' },
      suggestions: [{
        actionKind: 'draft-medication',
        catalogItemId: 'medication-amlodipine',
        doseText: '5 mg',
        frequencyCode: 'QD',
        id: 'sug-amlodipine',
        isDraftOnly: true,
        labelZh: '氨氯地平片 5 mg QD',
        medicationKey: 'medication-amlodipine',
        routeCode: 'PO',
      }],
      summary: '氨氯地平片 5 mg QD',
      timing: 'order-sign',
    })
    const filterOutcome = fixture.runtime.workflow.promptCards.filterCandidateCardsForSubject({
      cards: [candidateMetformin, candidateAmlodipine],
      context: doctorActor,
      subject: { id: visit.caseId, kind: 'outpatient', patientId: visit.patientId },
      timing: 'order-sign',
    })
    expect(filterOutcome.visibleCards.some(c => c.cardId === 'cand:safe-amlodipine')).toBe(true)
    expect(filterOutcome.visibleCards.some(c => c.cardId === 'cand:unsafe-metformin')).toBe(false)
    expect(filterOutcome.blockedAuditCount).toBeGreaterThanOrEqual(1)
    expect('blockedRecords' in filterOutcome).toBe(false)

    // Safety block audit was recorded in SQLite
    const auditBlocks = fixture.runtime.database.driver.prepare(`
      SELECT block_reason, card_summary FROM clinical_prompt_safety_block_audit
      WHERE subject_kind = 'outpatient' AND subject_id = ?
    `).all(visit.caseId) as Array<{ block_reason: string; card_summary: string }>
    expect(auditBlocks.length).toBeGreaterThanOrEqual(1)
    expect(auditBlocks.some(row => row.block_reason === 'allergy-conflict' || row.block_reason === 'red-line-violation')).toBe(true)

    // Part B: Clinical prompt endpoints return 0 blocked items and 0 LLM invocations across outpatient & inpatient
    const clinicalPromptsRes = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    expect(clinicalPromptsRes.llmInvocationCount).toBe(0)
    expect(clinicalPromptsRes.cards.every(c => c.status !== 'blocked-by-safety-filter')).toBe(true)
    expect(clinicalPromptsRes.cards.some(c => c.cardId === 'cand:unsafe-metformin')).toBe(false)

    const stay = await fixture.preparePciAdmission([], { baselineCreatinineUmolL: 92 })
    const inpatientPrompts = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-prompts?timing=action&actionContext=${encodeURIComponent(JSON.stringify({ actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' }))}`,
      clinicalPromptBundleSchema,
    )
    expect(inpatientPrompts.llmInvocationCount).toBe(0)
    expect(inpatientPrompts.cards.every(c => c.status !== 'blocked-by-safety-filter')).toBe(true)
    const ledgerCheck = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-fact-ledger`,
      clinicalFactLedgerSchema,
    )
    expect(ledgerCheck.facts.length).toBeGreaterThan(0)
  })

  it('evaluates renal safety cutoff at the requested asOf timestamp during historical prompt replay without leaking future labs', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: true })
    const visit = await createOutpatientVisit(fixture, '糖尿病复诊', 'male')
    const { virtualTime } = currentScope(fixture)
    const beforeLabIso = new Date(Date.parse(virtualTime) - 3_600_000).toISOString()

    // Insert a severe creatinine report (4.2 mg/dL -> eGFR < 30) at virtualTime (AFTER beforeLabIso)
    insertSerumCreatinineReport(fixture, {
      caseId: visit.caseId,
      encounterId: visit.encounterId,
      patientId: visit.patientId,
      valueMgDl: 4.2,
    })

    const doctorCookie = await fixture.login('doctor')
    const doctorActor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor

    // Current snapshot sees the severe creatinine (eGFR < 30)
    const currentScores = fixture.runtime.workflow.clinicalScores.outpatientSnapshot(doctorActor, visit.caseId)
    const currentEgfr = currentScores.scores.find(s => s.id === 'ckd-epi-2021-egfr')
    expect(currentEgfr?.status).toBe('complete')
    expect(currentEgfr?.value).toBeLessThan(30)

    // Historical cutoff before the lab report must NOT leak the future creatinine into renal evaluation
    const historicalScores = fixture.runtime.workflow.clinicalScores.outpatientSnapshot(doctorActor, visit.caseId, beforeLabIso, true)
    const historicalEgfr = historicalScores.scores.find(s => s.id === 'ckd-epi-2021-egfr')
    expect(historicalEgfr?.status).toBe('incomplete')

    // Historical prompt replay with asOf before the severe lab executes cleanly with zero renal red-line blocks
    const historicalPrompts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&asOf=${encodeURIComponent(beforeLabIso)}`,
      clinicalPromptBundleSchema,
    )
    expect(historicalPrompts.historicalReplay?.asOf).toBe(beforeLabIso)
    expect('blockedRecords' in historicalPrompts).toBe(false)
    expect(historicalPrompts.blockedAuditCount).toBe(0)
  })

  it('rejects knowledge claims and cited prompt cards when the guideline corpus is unavailable', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: false })
    const visit = await createOutpatientVisit(fixture, '稳定性冠心病复诊', 'male')
    const { epoch, virtualTime, workspaceId } = currentScope(fixture)
    fixture.runtime.fhir.create({ epoch, workspaceId }, {
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      code: { coding: [{ code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '冠状动脉粥样硬化性心脏病' },
      encounter: { reference: `Encounter/${visit.encounterId}` },
      id: `cond-no-corpus-${randomUUID()}`,
      recordedDate: virtualTime,
      resourceType: 'Condition',
      subject: { reference: `Patient/${visit.patientId}` },
    })

    // Without a guideline corpus, cited claims from coronary-cad must NOT pass self-verification into visible cards
    const prompts = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    expect(prompts.cards.filter(c => c.source.claimId !== undefined || c.source.citation !== undefined)).toEqual([])

    // Direct safety filter on a cited card also fails closed with guideline-corpus-unavailable
    const doctorCookie = await fixture.login('doctor')
    const doctorActor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const filtered = fixture.runtime.workflow.promptCards.filterCandidateCardsForSubject({
      cards: [clinicalPromptCardSchema.parse({
        basedOnFactVersions: [],
        blockingTier: 'none',
        cardId: 'card-cited-without-corpus',
        category: 'guideline-advice',
        deliveryMode: 'display',
        detail: '未经语料库校验的伪造引用条款',
        indicator: 'info',
        knowledgeSnapshotVersion: '2026.08.v1',
        knowledgeStatus: 'published',
        overrideReasons: [],
        packId: 'coronary-cad',
        packVersion: '1.0.0',
        riskTags: [],
        sideBySideGroupKey: null,
        source: {
          citation: {
            locator: 'PDF 物理第 999 页',
            page: 999,
            quoteFragment: '完全不存在的伪造指南原文',
            sha256: '0000000000000000000000000000000000000000000000000000000000000000',
            sourceId: 'nonexistent-source',
            title: '不存在的指南',
            version: '9999',
          },
          label: '不存在的指南',
        },
        suggestions: [],
        summary: '伪造引用卡片',
        timing: 'encounter-open',
        trialBadgeZh: null,
        trialDisclaimerZh: null,
      })],
      context: doctorActor,
      recordAudit: true,
      subject: {
        id: visit.caseId,
        kind: 'outpatient',
        patientId: visit.patientId,
      },
      timing: 'encounter-open',
    })
    expect(filtered.visibleCards).toEqual([])
    expect(filtered.blockedAuditCount).toBe(1)
    expect('blockedRecords' in filtered).toBe(false)
    const citationBlocks = readSafetyBlockAuditRows(fixture, 'outpatient', visit.caseId)
      .filter(row => row.cardId === 'card-cited-without-corpus')
    expect(citationBlocks).toEqual([
      expect.objectContaining({
        blockReason: 'invalid-citation',
        cardId: 'card-cited-without-corpus',
        ruleId: 'safety:invalid-citation:guideline-corpus-unavailable',
      }),
    ])
  })

  it('scopes inpatient active medications to signedAt/stoppedAt during historical asOf prompt evaluation', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: true })
    const stay = await fixture.preparePciAdmission([])
    const beforeSignTime = currentScope(fixture).virtualTime
    const beforeSignIso = new Date(Date.parse(beforeSignTime) - 3_600_000).toISOString()

    // Find clopidogrel in inpatient medication catalog and issue it at T1
    const catalog = await fixture.read(
      'inpatient-doctor',
      '/api/his/v1/inpatient/clinical-catalog',
      z.object({
        medications: z.array(z.object({
          allowedRouteCodes: z.array(z.string()),
          doses: z.array(z.object({ doseText: z.string(), quantity: z.number() })),
          frequencyCodes: z.array(z.string()),
          id: z.string(),
          version: z.number(),
        }).loose()),
      }).loose(),
    )
    const clopidogrel = catalog.medications.find(m => m.id.includes('clopidogrel'))!
    const ticagrelor = catalog.medications.find(m => m.id.includes('ticagrelor'))!
    expect(clopidogrel).toBeDefined()
    expect(ticagrelor).toBeDefined()

    const issueRes = await fixture.request('inpatient-doctor', `${stay.path}/orders/issue`, {
      duration: 'long',
      encounterVersion: stay.encounterVersion,
      selection: {
        catalogItemId: clopidogrel.id,
        catalogVersion: clopidogrel.version,
        doseQuantity: clopidogrel.doses[0]!.quantity,
        doseText: clopidogrel.doses[0]!.doseText,
        frequencyCode: clopidogrel.frequencyCodes[0]!,
        kind: 'medication',
        routeCode: clopidogrel.allowedRouteCodes[0]!,
      },
    })
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issuedOrder = z.object({
      data: z.object({
        orders: z.array(z.object({
          catalogItemId: z.string(),
          id: z.string(),
          signedAt: z.string(),
          version: z.number(),
        }).loose()),
      }).loose(),
    }).parse(await issueRes.json()).data.orders.find(o => o.catalogItemId === clopidogrel.id)!
    expect(issuedOrder).toBeDefined()

    const docCookie = await fixture.login('inpatient-doctor')
    const docActor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: docCookie }))).actor
    const ticagrelorCard = clinicalPromptCardSchema.parse({
      basedOnFactVersions: [],
      blockingTier: 'none',
      cardId: 'card-suggest-ticagrelor',
      category: 'guideline-advice',
      deliveryMode: 'display',
      detail: '拟考虑替格瑞洛抗血小板治疗',
      indicator: 'info',
      knowledgeSnapshotVersion: '2026.08.v1',
      knowledgeStatus: 'published',
      overrideReasons: [],
      packId: 'coronary-cad',
      packVersion: '1.0.0',
      riskTags: [],
      sideBySideGroupKey: null,
      source: { label: '抗血小板建议', topicId: 'cad-dapt' },
      suggestions: [{
        actionKind: 'draft-medication',
        catalogItemId: ticagrelor.id,
        id: 'sug-ticagrelor',
        isDraftOnly: true,
        labelZh: '开立替格瑞洛',
      }],
      summary: '替格瑞洛建议',
      timing: 'encounter-open',
      trialBadgeZh: null,
      trialDisclaimerZh: null,
    })
    const evalTicagrelorAt = (asOf?: string, recordAudit = false) => fixture.runtime.workflow.promptCards.filterCandidateCardsForSubject({
      ...(asOf === undefined ? {} : { asOf }),
      cards: [ticagrelorCard],
      context: docActor,
      recordAudit,
      subject: { id: stay.admissionId, kind: 'inpatient', patientId: stay.patientId },
      timing: 'encounter-open',
    })

    // Before clopidogrel was signed: NO P2Y12 combination conflict
    const beforeSignFilter = evalTicagrelorAt(beforeSignIso)
    expect(beforeSignFilter.visibleCards).toHaveLength(1)
    expect(beforeSignFilter.blockedAuditCount).toBe(0)
    expect('blockedRecords' in beforeSignFilter).toBe(false)

    // Also verify HTTP historical replay before signing does NOT flag active P2Y12 combination risk
    const httpBeforeSign = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-prompts?timing=order-draft-select&selectedTemplateId=cad-pci-secondary-prevention&asOf=${encodeURIComponent(beforeSignIso)}`,
      clinicalPromptBundleSchema,
    )
    expect('blockedRecords' in httpBeforeSign).toBe(false)
    expect(httpBeforeSign.blockedAuditCount).toBe(0)

    // At current time (after clopidogrel signed): P2Y12 combination conflict blocks ticagrelor
    const afterSignFilter = evalTicagrelorAt()
    expect(afterSignFilter.visibleCards).toEqual([])
    expect(afterSignFilter.blockedAuditCount).toBe(1)
    expect('blockedRecords' in afterSignFilter).toBe(false)

    // Verify HTTP prompt bundle records the block audit cleanly WITHOUT leaking blocked card summaries or blockedRecords
    const candidateRes = fixture.runtime.workflow.promptCards.filterCandidateCardsForSubject({
      cards: [ticagrelorCard],
      context: docActor,
      recordAudit: true,
      subject: { id: stay.admissionId, kind: 'inpatient', patientId: stay.patientId },
      timing: 'order-draft-select',
    })
    expect(candidateRes.visibleCards).toEqual([])
    expect(candidateRes.blockedAuditCount).toBe(1)
    expect('blockedRecords' in candidateRes).toBe(false)
    const redLineAudits = readSafetyBlockAuditRows(fixture, 'inpatient', stay.admissionId)
    expect(redLineAudits.some(row => row.blockReason === 'red-line-violation' && row.cardId === ticagrelorCard.cardId)).toBe(true)
    const httpAfterBlocked = await fixture.read(
      'inpatient-doctor',
      `${stay.path}/clinical-prompts?timing=order-draft-select&selectedTemplateId=cad-pci-secondary-prevention`,
      clinicalPromptBundleSchema,
    )
    expect('blockedRecords' in httpAfterBlocked).toBe(false)
    expect(httpAfterBlocked.blockedAuditCount).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(httpAfterBlocked)).not.toContain('换用或联用替格瑞洛')
    expect(JSON.stringify(httpAfterBlocked)).not.toContain(ticagrelorCard.cardId)

    // Advance virtual time by 2 hours and stop clopidogrel at T2
    const scenario = await fixture.read(
      'admin',
      '/api/sim/v1/scenario-runs/current',
      z.object({ scenarioRunId: z.string(), virtualTime: z.string() }).loose(),
    )
    const betweenIso = new Date(Date.parse(issuedOrder.signedAt) + 1_800_000).toISOString()
    const stopVirtualTime = new Date(Date.parse(issuedOrder.signedAt) + 7_200_000).toISOString()
    const advRes = await fixture.request('admin', `/api/sim/v1/scenario-runs/${scenario.scenarioRunId}/actions/advance-time`, {
      expectedVirtualTime: scenario.virtualTime,
      targetVirtualTime: stopVirtualTime,
    })
    expect(advRes.status, await advRes.clone().text()).toBe(200)

    const stopRes = await fixture.request('inpatient-doctor', `${stay.path}/orders/request-stop`, {
      expectedOrderVersion: issuedOrder.version,
      orderId: issuedOrder.id,
      reason: '调整抗血小板方案',
    })
    expect(stopRes.status, await stopRes.clone().text()).toBe(200)

    // Historical asOf between signedAt (T1) and stoppedAt (T2): clopidogrel WAS active -> blocks ticagrelor
    const betweenFilter = evalTicagrelorAt(betweenIso)
    expect(betweenFilter.visibleCards).toEqual([])
    expect(betweenFilter.blockedAuditCount).toBe(1)

    // After clopidogrel stopped (current time T2): NO longer active -> ticagrelor allowed
    const afterStopFilter = evalTicagrelorAt()
    expect(afterStopFilter.visibleCards).toHaveLength(1)
    expect(afterStopFilter.blockedAuditCount).toBe(0)
  })

  it('cuts off medication allergies at the requested historical asOf timestamp', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: true })
    const visit = await createOutpatientVisit(fixture, '稳定性冠心病复诊', 'male')
    const { epoch, virtualTime, workspaceId } = currentScope(fixture)
    const scope = { epoch, workspaceId } as const
    const beforeAllergyIso = new Date(Date.parse(virtualTime) - 3_600_000).toISOString()

    // Record an inactive aspirin allergy at T1 (current virtualTime), then advance time to T2 and activate it
    const allergyId = `alg-asof-${randomUUID()}`
    const inactiveAllergy = fixture.runtime.fhir.create(scope, {
      category: ['medication'],
      clinicalStatus: { coding: [{ code: 'inactive', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }] },
      code: { coding: [{ code: 'aspirin', display: '阿司匹林' }], text: '阿司匹林过敏' },
      id: allergyId,
      patient: { reference: `Patient/${visit.patientId}` },
      recordedDate: virtualTime,
      resourceType: 'AllergyIntolerance',
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }] },
    })

    const scenario = await fixture.read(
      'admin',
      '/api/sim/v1/scenario-runs/current',
      z.object({ scenarioRunId: z.string(), virtualTime: z.string() }).loose(),
    )
    const betweenIso = new Date(Date.parse(virtualTime) + 1_800_000).toISOString()
    const activatedTime = new Date(Date.parse(virtualTime) + 7_200_000).toISOString()
    const advRes = await fixture.request('admin', `/api/sim/v1/scenario-runs/${scenario.scenarioRunId}/actions/advance-time`, {
      expectedVirtualTime: scenario.virtualTime,
      targetVirtualTime: activatedTime,
    })
    expect(advRes.status, await advRes.clone().text()).toBe(200)

    fixture.runtime.fhir.update(scope, {
      ...inactiveAllergy,
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }] },
      recordedDate: activatedTime,
    }, inactiveAllergy.meta!.versionId!)

    const doctorCookie = await fixture.login('doctor')
    const doctorActor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const aspirinCard = clinicalPromptCardSchema.parse({
      basedOnFactVersions: [],
      blockingTier: 'none',
      cardId: 'card-suggest-aspirin',
      category: 'guideline-advice',
      deliveryMode: 'display',
      detail: '稳定性冠心病二级预防阿司匹林建议',
      indicator: 'info',
      knowledgeSnapshotVersion: '2026.08.v1',
      knowledgeStatus: 'published',
      overrideReasons: [],
      packId: 'coronary-cad',
      packVersion: '1.0.0',
      riskTags: [],
      sideBySideGroupKey: null,
      source: { label: '抗血小板建议', topicId: 'cad-dapt' },
      suggestions: [{
        actionKind: 'draft-medication',
        catalogItemId: 'medication-aspirin',
        id: 'sug-aspirin',
        isDraftOnly: true,
        labelZh: '开立阿司匹林',
      }],
      summary: '阿司匹林建议',
      timing: 'encounter-open',
      trialBadgeZh: null,
      trialDisclaimerZh: null,
    })
    const evalAspirinAt = (asOf?: string, recordAudit = false) => fixture.runtime.workflow.promptCards.filterCandidateCardsForSubject({
      ...(asOf === undefined ? {} : { asOf }),
      cards: [aspirinCard],
      context: doctorActor,
      recordAudit,
      subject: { id: visit.caseId, kind: 'outpatient', patientId: visit.patientId },
      timing: 'encounter-open',
    })

    // Before allergy was recorded: NOT blocked
    const beforeRecorded = evalAspirinAt(beforeAllergyIso)
    expect(beforeRecorded.visibleCards).toHaveLength(1)
    expect(beforeRecorded.blockedAuditCount).toBe(0)
    expect('blockedRecords' in beforeRecorded).toBe(false)

    // While allergy was inactive (between T1 and T2): NOT blocked
    const whileInactive = evalAspirinAt(betweenIso)
    expect(whileInactive.visibleCards).toHaveLength(1)
    expect(whileInactive.blockedAuditCount).toBe(0)

    // At current time T2 (allergy active): BLOCKED with allergy-conflict
    const afterActivated = evalAspirinAt(undefined, true)
    expect(afterActivated.visibleCards).toEqual([])
    expect(afterActivated.blockedAuditCount).toBe(1)
    expect('blockedRecords' in afterActivated).toBe(false)
    const allergyAudits = readSafetyBlockAuditRows(fixture, 'outpatient', visit.caseId)
    expect(allergyAudits.some(row => row.blockReason === 'allergy-conflict' && row.cardId === aspirinCard.cardId)).toBe(true)
  })

  it('excludes future manual pack overrides and future card dismissals from historical asOf prompt replays', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: true })
    const visit = await createOutpatientVisit(fixture, '稳定性冠心病复诊', 'male')
    const { epoch, virtualTime, workspaceId } = currentScope(fixture)
    const scope = { epoch, workspaceId } as const

    // Insert CAD diagnosis at T0 (1 hour before current virtualTime)
    const diagTime = new Date(Date.parse(virtualTime) - 3_600_000).toISOString()
    const midpointAsOf = new Date(Date.parse(virtualTime) - 1_800_000).toISOString()
    fixture.runtime.fhir.create(scope, {
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      code: { coding: [{ code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '冠状动脉粥样硬化性心脏病' },
      encounter: { reference: `Encounter/${visit.encounterId}` },
      id: `cond-hist-override-${randomUUID()}`,
      recordedDate: diagTime,
      resourceType: 'Condition',
      subject: { reference: `Patient/${visit.patientId}` },
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
    })

    // Confirm a coronary-cad card is visible at current time, then dismiss it at T1 (current virtualTime)
    const currentBefore = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    const cadCard = currentBefore.cards.find(c => c.packId === 'coronary-cad')!
    expect(cadCard).toBeDefined()

    const dismissRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(cadCard.cardId)}/dismiss`,
      {
        note: '当前时点已阅忽略',
        packId: 'coronary-cad',
        reasonCode: 'clinical-judgement',
        timing: 'encounter-open',
      },
    )
    expect(dismissRes.status, await dismissRes.clone().text()).toBe(200)

    // Current view hides the dismissed card
    const currentAfterDismiss = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    expect(currentAfterDismiss.cards.some(c => c.cardId === cadCard.cardId)).toBe(false)

    // Historical replay at midpointAsOf (BEFORE dismissal at T1) MUST still show the card as active (not dismissed)
    const histBeforeDismiss = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&asOf=${encodeURIComponent(midpointAsOf)}`,
      clinicalPromptBundleSchema,
    )
    const histCard = histBeforeDismiss.cards.find(c => c.cardId === cadCard.cardId)
    expect(histCard).toBeDefined()
    expect(histCard?.status).toBe('active')

    // Now manually disable coronary-cad at T1 (current virtualTime)
    const toggleRes = await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/coronary-cad/toggle`,
      {
        note: '当前时点手动关闭专病包',
        expectedVersion: 0,
        overrideMode: 'disabled',
      },
    )
    expect(toggleRes.status, await toggleRes.clone().text()).toBe(200)

    // Current view reflects the manual disable (0 coronary-cad cards)
    const currentAfterDisable = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    expect(currentAfterDisable.cards.filter(c => c.packId === 'coronary-cad')).toEqual([])

    // Historical replay at midpointAsOf (BEFORE manual disable at T1) MUST still evaluate coronary-cad as active
    const histBeforeDisable = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&asOf=${encodeURIComponent(midpointAsOf)}`,
      clinicalPromptBundleSchema,
    )
    expect(histBeforeDisable.cards.some(c => c.packId === 'coronary-cad')).toBe(true)
  })

  it('excludes unparseable timestamps fail-closed during historical asOf cutoff checks', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: true })
    const visit = await createOutpatientVisit(fixture, '稳定性冠心病复诊', 'male')
    const { epoch, virtualTime, workspaceId } = currentScope(fixture)
    const scope = { epoch, workspaceId } as const
    const diagTime = new Date(Date.parse(virtualTime) - 3_600_000).toISOString()
    const midpointAsOf = new Date(Date.parse(virtualTime) - 1_800_000).toISOString()

    fixture.runtime.fhir.create(scope, {
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      code: { coding: [{ code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '冠状动脉粥样硬化性心脏病' },
      encounter: { reference: `Encounter/${visit.encounterId}` },
      id: `cond-failclosed-${randomUUID()}`,
      recordedDate: diagTime,
      resourceType: 'Condition',
      subject: { reference: `Patient/${visit.patientId}` },
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
    })

    const initial = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    const cadCard = initial.cards.find(c => c.packId === 'coronary-cad')!
    expect(cadCard).toBeDefined()

    // Dismiss card and toggle pack, then corrupt stored timestamps to malformed non-ISO values
    expect((await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(cadCard.cardId)}/dismiss`,
      { note: '测试坏时间戳', packId: 'coronary-cad', reasonCode: 'clinical-judgement', timing: 'encounter-open' },
    )).status).toBe(200)
    expect((await fixture.request(
      'doctor',
      `/api/his/v1/outpatient/cases/${visit.caseId}/disease-packs/coronary-cad/toggle`,
      { expectedVersion: 0, note: '测试坏时间戳开关', overrideMode: 'disabled' },
    )).status).toBe(200)

    fixture.runtime.database.driver.prepare(`
      UPDATE clinical_prompt_card_dismissal SET dismissed_at = 'not-a-timestamp'
      WHERE workspace_id = ? AND epoch = ? AND subject_id = ?
    `).run(workspaceId, epoch, visit.caseId)
    expect(() => fixture.runtime.database.driver.prepare(`
      UPDATE patient_pack_binding SET updated_at = 'not-a-timestamp', revision = revision + 1
      WHERE workspace_id = ? AND epoch = ? AND subject_id = ?
    `).run(workspaceId, epoch, visit.caseId)).toThrow(/CHECK/)

    // Historical asOf replay must fail-closed: malformed override and dismissal timestamps MUST be excluded (card remains active)
    const replayed = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&asOf=${encodeURIComponent(midpointAsOf)}`,
      clinicalPromptBundleSchema,
    )
    const replayedCard = replayed.cards.find(c => c.cardId === cadCard.cardId)
    expect(replayedCard).toBeDefined()
    expect(replayedCard?.status).toBe('active')

    // Risk assessment recorded with malformed recorded_at must also be excluded fail-closed under historical cutoff
    fixture.runtime.database.driver.prepare(`
      INSERT INTO clinical_risk_assessment (
        workspace_id, epoch, case_id, revision, assessment_json,
        observation_id, observation_version, provenance_id, recorded_at, recorded_by
      ) VALUES (?, ?, ?, 99, ?, 'obs-malformed', '1', 'prov-malformed', 'malformed-iso-ts', 'doctor-1')
    `).run(workspaceId, epoch, visit.caseId, JSON.stringify({ grace: {}, killipClass: 'II' }))
    const doctorCookie = await fixture.login('doctor')
    const doctorActor = (await fixture.runtime.identity.resolveSessionContext(new Headers({ cookie: doctorCookie }))).actor
    const latestAtCutoff = fixture.runtime.workflow.clinicalScores.latestRiskAssessment(doctorActor, visit.caseId, midpointAsOf)
    expect(latestAtCutoff.revision).not.toBe(99)
  })

  it('supports per-item dismissal of rule-out checklist items while keeping the parent card active and returns 404 for unknown item ids', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: true })
    const visit = await createOutpatientVisit(fixture, '突发胸痛 2 小时', 'male')
    insertCondition(fixture, {
      code: 'R07.4',
      display: '胸痛',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
    })

    const initial = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    const ruleOutCard = initial.cards.find(c => c.category === 'rule-out-checklist' && c.packId === 'coronary-cad')
    expect(ruleOutCard).toBeDefined()
    expect(ruleOutCard!.ruleOutItems.map(i => i.id)).toContain('d-dimer')
    expect(ruleOutCard!.ruleOutItems.length).toBeGreaterThanOrEqual(2)

    // First dismiss MUST fail 409 if caller supplies an arbitrary expectedAuditId before dismissal exists
    const spuriousAuditRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(ruleOutCard!.cardId)}/dismiss`,
      {
        expectedAuditId: 'stale-audit-id',
        note: '首次忽略不应接受伪造或过期的 expectedAuditId',
        packId: 'coronary-cad',
        reasonCode: 'clinical-judgement',
        ruleOutItemId: 'd-dimer',
        timing: 'encounter-open',
      },
    )
    expect(spuriousAuditRes.status).toBe(409)
    expect(apiErrorSchema.parse(await spuriousAuditRes.json()).error.code).toBe('CLINICAL_PROMPT_ALREADY_DISMISSED')

    // Risk-tiered dismissal guard: non-recognition cards (rule-out-checklist / per-item ruleOutItemId) MUST still require reasonCode and note
    const missingReasonRuleOutRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(ruleOutCard!.cardId)}/dismiss`,
      {
        packId: 'coronary-cad',
        ruleOutItemId: 'd-dimer',
        timing: 'encounter-open',
      },
    )
    expect(missingReasonRuleOutRes.status).toBe(400)
    expect(apiErrorSchema.parse(await missingReasonRuleOutRes.json()).error.code).toBe('INVALID_INPUT')

    const missingNoteCardRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(ruleOutCard!.cardId)}/dismiss`,
      {
        packId: 'coronary-cad',
        reasonCode: 'clinical-judgement',
        timing: 'encounter-open',
      },
    )
    expect(missingNoteCardRes.status).toBe(400)
    expect(apiErrorSchema.parse(await missingNoteCardRes.json()).error.code).toBe('INVALID_INPUT')

    const dismissRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(ruleOutCard!.cardId)}/dismiss`,
      {
        note: '临床已结合病程与低概率评估暂缓 D-二聚体排查',
        packId: 'coronary-cad',
        reasonCode: 'clinical-judgement',
        ruleOutItemId: 'd-dimer',
        timing: 'encounter-open',
      },
    )
    expect(dismissRes.status, await dismissRes.clone().text()).toBe(200)
    const dismissed = clinicalPromptDismissResponseSchema.parse(await dismissRes.json())
    expect(dismissed.data.status).toBe('active')
    expect(dismissed.data.dismissal).toBeNull()
    const dismissedItem = dismissed.data.ruleOutItems.find(i => i.id === 'd-dimer')
    expect(dismissedItem?.dismissal?.note).toBe('临床已结合病程与低概率评估暂缓 D-二聚体排查')
    expect(dismissedItem?.dismissal?.reasonCode).toBe('clinical-judgement')
    const firstDismissAuditId = dismissedItem!.dismissal!.auditId

    // Repeating dismiss without matching expectedAuditId fails with 409 CLINICAL_PROMPT_ALREADY_DISMISSED
    const conflictRepeatRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(ruleOutCard!.cardId)}/dismiss`,
      {
        note: '未传 expectedAuditId 尝试静默覆盖已忽略项',
        packId: 'coronary-cad',
        reasonCode: 'clinical-judgement',
        ruleOutItemId: 'd-dimer',
        timing: 'encounter-open',
      },
    )
    expect(conflictRepeatRes.status).toBe(409)
    expect(apiErrorSchema.parse(await conflictRepeatRes.json()).error.code).toBe('CLINICAL_PROMPT_ALREADY_DISMISSED')

    // Repeating dismiss WITH expectedAuditId succeeds and issues a new auditId
    const overrideRepeatRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(ruleOutCard!.cardId)}/dismiss`,
      {
        expectedAuditId: firstDismissAuditId,
        note: '携带当前 expectedAuditId 明确更新忽略理由',
        packId: 'coronary-cad',
        reasonCode: 'external-result-verified',
        ruleOutItemId: 'd-dimer',
        timing: 'encounter-open',
      },
    )
    expect(overrideRepeatRes.status, await overrideRepeatRes.clone().text()).toBe(200)
    const overriddenDismiss = clinicalPromptDismissResponseSchema.parse(await overrideRepeatRes.json())
    const overriddenItem = overriddenDismiss.data.ruleOutItems.find(i => i.id === 'd-dimer')
    expect(overriddenItem?.dismissal?.auditId).toBeTruthy()
    expect(overriddenItem?.dismissal?.auditId).not.toBe(firstDismissAuditId)
    expect(overriddenItem?.dismissal?.reasonCode).toBe('external-result-verified')

    // Default read keeps parent card active, hides dismissed rule-out item, and retains remaining items
    const afterDefault = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
      clinicalPromptBundleSchema,
    )
    const cardAfterDefault = afterDefault.cards.find(c => c.cardId === ruleOutCard!.cardId)
    expect(cardAfterDefault?.status).toBe('active')
    expect(cardAfterDefault?.dismissal).toBeNull()
    expect(cardAfterDefault?.ruleOutItems.map(i => i.id)).not.toContain('d-dimer')
    expect(cardAfterDefault?.ruleOutItems.map(i => i.id)).toContain('ecg-12-lead')

    // includeDismissed=true returns dismissed rule-out item with dismissal metadata intact
    const afterInclude = await fixture.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&includeDismissed=true`,
      clinicalPromptBundleSchema,
    )
    const cardAfterInclude = afterInclude.cards.find(c => c.cardId === ruleOutCard!.cardId)
    const restoredItem = cardAfterInclude?.ruleOutItems.find(i => i.id === 'd-dimer')
    expect(restoredItem?.dismissal?.note).toBe('携带当前 expectedAuditId 明确更新忽略理由')

    const { epoch, workspaceId } = currentScope(fixture)
    const persistedRows = fixture.runtime.database.driver.prepare(`
      SELECT card_id FROM clinical_prompt_card_dismissal
      WHERE workspace_id = ? AND epoch = ? AND subject_id = ?
    `).all(workspaceId, epoch, visit.caseId) as Array<{ card_id: string }>
    expect(persistedRows.map(r => r.card_id)).toContain(`${ruleOutCard!.cardId}::rule-out-item::d-dimer`)

    // Unknown ruleOutItemId fails cleanly with 404 CLINICAL_PROMPT_RULE_OUT_ITEM_NOT_FOUND
    const missingItemRes = await fixture.request(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts/${encodeURIComponent(ruleOutCard!.cardId)}/dismiss`,
      {
        note: '尝试忽略不存在的排雷项',
        packId: 'coronary-cad',
        reasonCode: 'clinical-judgement',
        ruleOutItemId: 'nonexistent-rule-out-item',
        timing: 'encounter-open',
      },
    )
    expect(missingItemRes.status).toBe(404)
    expect(apiErrorSchema.parse(await missingItemRes.json()).error.code).toBe('CLINICAL_PROMPT_RULE_OUT_ITEM_NOT_FOUND')
  })

  it('deduplicates guideline readReferences within a single prompt request and never caches across requests when an in-memory proxy retracts a source', async () => {
    const { fixture } = await setupFixture({ withGuidelineCorpus: true })
    const visit = await createOutpatientVisit(fixture, '胸闷胸痛待查', 'male')
    const { epoch, virtualTime, workspaceId } = currentScope(fixture)
    const scope = { epoch, workspaceId } as const
    const baselineIso = new Date(Date.parse(virtualTime) - 3_600_000).toISOString()

    fixture.runtime.fhir.create(scope, {
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      code: { coding: [{ code: 'I25.103', display: '冠状动脉粥样硬化性心脏病', system: 'http://hl7.org/fhir/sid/icd-10' }], text: '冠状动脉粥样硬化性心脏病' },
      encounter: { reference: `Encounter/${visit.encounterId}` },
      id: `cond-dedupe-${randomUUID()}`,
      recordedDate: baselineIso,
      resourceType: 'Condition',
      subject: { reference: `Patient/${visit.patientId}` },
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
    })

    const originalReadReferences = GuidelineCorpus.prototype.readReferences
    const seenKeys: string[] = []
    let simulateRetracted = false
    const spy = vi.spyOn(GuidelineCorpus.prototype, 'readReferences').mockImplementation(function (this: GuidelineCorpus, references, options) {
      for (const ref of references) {
        seenKeys.push(JSON.stringify([options?.population ?? null, ref.sourceId, ref.version, ref.sha256, ref.page]))
      }
      if (simulateRetracted) {
        return {
          guidelines: [],
          missing: references.map(ref => ({ page: ref.page, reason: 'simulated-in-memory-retraction', sourceId: ref.sourceId, status: 'withheld' as const })),
          revision: 'simulated-retracted',
        }
      }
      return originalReadReferences.call(this, references, options)
    })

    try {
      // Request 1: historical replay + reevaluateWithLatestKnowledge triggers multiple verification passes inside one request
      const firstBundle = await fixture.read(
        'doctor',
        `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open&asOf=${encodeURIComponent(baselineIso)}&reevaluateWithLatestKnowledge=true`,
        clinicalPromptBundleSchema,
      )
      expect(seenKeys.length).toBeGreaterThan(0)
      // Every unique (population, sourceId, version, sha256, page) must be read at most ONCE within the single request
      expect(seenKeys.length).toBe(new Set(seenKeys).size)
      expect(firstBundle.cards.some(card => card.packId === 'coronary-cad')).toBe(true)

      // Request 2: flip in-memory retraction WITHOUT touching SQLite -> must take effect immediately (no cross-request app cache)
      const callsBeforeRetract = seenKeys.length
      simulateRetracted = true
      const secondBundle = await fixture.read(
        'doctor',
        `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=encounter-open`,
        clinicalPromptBundleSchema,
      )
      expect(seenKeys.length).toBeGreaterThan(callsBeforeRetract)
      // Cited knowledge cards must be blocked when the in-memory proxy simulates retraction
      expect(secondBundle.cards.every(card => card.source.citation === undefined)).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('wires external medication-list narrow port into outpatient CDS so active external medications trigger DAPT bleeding-risk prompts (connected-with-meds)', async () => {
    const medAdapter = createReferenceMedicationListAdapter()
    const slice = await setupOutpatientSlice({
      capabilityScope: 'specialist-lite',
      enabledModules: [
        'identity',
        'hospital-catalog',
        'billing',
        'clinical-evidence',
        'cds',
        'outpatient',
      ],
      externalPorts: [
        { token: MEDICATION_LIST_PORT, implementation: medAdapter },
      ],
    })

    const visit = await createSliceOutpatientVisit(slice, '稳定性冠心病复诊配药评估')
    insertSliceCondition(slice, {
      code: 'I25.1',
      display: '冠状动脉粥样硬化性心脏病',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
    })

    // External pharmacy reports patient is actively taking clopidogrel (P2Y12 inhibitor)
    medAdapter.setPatientMedications(visit.patientId, [
      {
        medicationOrderId: 'ext-rx-clop-001',
        sourceSystem: 'hospital-pharmacy-ext',
        sourceOrigin: 'external-his',
        medicationCode: 'medication-clopidogrel',
        medicationDisplay: '硫酸氢氯吡格雷片 75mg',
        doseText: '75 mg',
        frequencyText: 'QD',
        status: 'active',
      },
    ])

    // Doctor selects aspirin candidate class -> combined with active external P2Y12 must trigger DAPT bleeding-risk warning
    const prompts = await slice.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=order-draft-select&candidateMedicationClasses=antiplatelet-aspirin`,
      clinicalPromptBundleSchema,
    )
    const daptCard = prompts.cards.find(
      c => c.category === 'order-set-risk' && c.cardId === 'order-draft-select:risk-tag:coronary-cad:dapt-bleeding-risk',
    )
    expect(daptCard).toBeDefined()
    expect(daptCard?.indicator).toBe('warning')
    expect(daptCard?.riskTags.some(t => t.id === 'dapt-bleeding-risk')).toBe(true)
    expect(prompts.cards.some(c => c.cardId === 'order-draft-select:medication-list-unavailable')).toBe(false)

    // External local pharmacy code with matching hospital catalog display also resolves P2Y12 cleanly
    medAdapter.setPatientMedications(visit.patientId, [
      {
        medicationOrderId: 'ext-rx-clop-002',
        sourceSystem: 'hospital-pharmacy-ext',
        sourceOrigin: 'external-his',
        medicationCode: 'EXT-HIS-CLOP-75',
        medicationDisplay: '硫酸氢氯吡格雷片',
        status: 'active',
      },
    ])
    const localCodePrompts = await slice.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=order-draft-select&candidateMedicationClasses=antiplatelet-aspirin`,
      clinicalPromptBundleSchema,
    )
    expect(localCodePrompts.cards.some(c => c.cardId === 'order-draft-select:risk-tag:coronary-cad:dapt-bleeding-risk')).toBe(true)
    expect(localCodePrompts.cards.some(c => c.cardId === 'order-draft-select:medication-list-unavailable')).toBe(false)
  })

  it('distinguishes connected-empty medication-list from unavailable states without emitting medication-list warnings or false DAPT prompts', async () => {
    const medAdapter = createReferenceMedicationListAdapter()
    const slice = await setupOutpatientSlice({
      capabilityScope: 'specialist-lite',
      enabledModules: [
        'identity',
        'hospital-catalog',
        'billing',
        'clinical-evidence',
        'cds',
        'outpatient',
      ],
      externalPorts: [
        { token: MEDICATION_LIST_PORT, implementation: medAdapter },
      ],
    })

    const visit = await createSliceOutpatientVisit(slice, '稳定性冠心病复诊配药评估')
    insertSliceCondition(slice, {
      code: 'I25.1',
      display: '冠状动脉粥样硬化性心脏病',
      encounterId: visit.encounterId,
      patientId: visit.patientId,
    })
    medAdapter.clearPatientMedications(visit.patientId)

    const prompts = await slice.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visit.caseId}/clinical-prompts?timing=order-draft-select&candidateMedicationClasses=antiplatelet-aspirin`,
      clinicalPromptBundleSchema,
    )
    expect(prompts.cards.some(c => c.cardId === 'order-draft-select:risk-tag:coronary-cad:dapt-bleeding-risk')).toBe(false)
    expect(prompts.cards.some(c => c.cardId === 'order-draft-select:medication-list-unavailable')).toBe(false)
  })

  it('emits explicit fail-safe warnings when medication-list is unconnected or degraded (unknown) without falsely assuming zero active medications', async () => {
    // Part A: unconnected slice (pharmacy disabled & no external medication-list adapter)
    const unconnectedSlice = await setupOutpatientSlice({
      capabilityScope: 'specialist-lite',
      enabledModules: [
        'identity',
        'hospital-catalog',
        'billing',
        'clinical-evidence',
        'cds',
        'outpatient',
      ],
    })
    const visitUnconnected = await createSliceOutpatientVisit(unconnectedSlice, '稳定性冠心病复诊配药评估')
    insertSliceCondition(unconnectedSlice, {
      code: 'I25.1',
      display: '冠状动脉粥样硬化性心脏病',
      encounterId: visitUnconnected.encounterId,
      patientId: visitUnconnected.patientId,
    })

    const unconnectedPrompts = await unconnectedSlice.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visitUnconnected.caseId}/clinical-prompts?timing=order-draft-select&candidateMedicationClasses=antiplatelet-aspirin`,
      clinicalPromptBundleSchema,
    )
    const unconnectedWarning = unconnectedPrompts.cards.find(
      c => c.cardId === 'order-draft-select:medication-list-unavailable',
    )
    expect(unconnectedWarning).toBeDefined()
    expect(unconnectedWarning?.category).toBe('missing-fact')
    expect(unconnectedWarning?.indicator).toBe('warning')
    expect(unconnectedWarning?.ruleId).toBe('medication-list:unconnected')
    expect(unconnectedWarning?.source.conclusionKind).toBe('medication-list-unconnected')
    expect(unconnectedWarning?.detail).toContain('不能假定患者无在用药物')

    // Part B: degraded/faulted external adapter returns status='unknown' -> fail-safe unknown warning, then clean recovery
    const medAdapter = createReferenceMedicationListAdapter()
    const degradedSlice = await setupOutpatientSlice({
      capabilityScope: 'specialist-lite',
      enabledModules: [
        'identity',
        'hospital-catalog',
        'billing',
        'clinical-evidence',
        'cds',
        'outpatient',
      ],
      externalPorts: [
        { token: MEDICATION_LIST_PORT, implementation: medAdapter },
      ],
    })
    const visitDegraded = await createSliceOutpatientVisit(degradedSlice, '稳定性冠心病复诊配药评估')
    insertSliceCondition(degradedSlice, {
      code: 'I25.1',
      display: '冠状动脉粥样硬化性心脏病',
      encounterId: visitDegraded.encounterId,
      patientId: visitDegraded.patientId,
    })
    medAdapter.setPatientMedications(visitDegraded.patientId, [
      {
        medicationOrderId: 'ext-rx-clop-recover',
        sourceSystem: 'hospital-pharmacy-ext',
        sourceOrigin: 'external-his',
        medicationCode: 'medication-clopidogrel',
        medicationDisplay: '硫酸氢氯吡格雷片 75mg',
        status: 'active',
      },
    ])
    medAdapter.faults.enqueueFault('queryActiveMedications', {
      kind: 'timeout',
      reason: '外部药房接口响应超时',
    })

    const unknownPrompts = await degradedSlice.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visitDegraded.caseId}/clinical-prompts?timing=order-draft-select&candidateMedicationClasses=antiplatelet-aspirin`,
      clinicalPromptBundleSchema,
    )
    const unknownWarning = unknownPrompts.cards.find(
      c => c.cardId === 'order-draft-select:medication-list-unavailable',
    )
    expect(unknownWarning).toBeDefined()
    expect(unknownWarning?.category).toBe('missing-fact')
    expect(unknownWarning?.indicator).toBe('warning')
    expect(unknownWarning?.ruleId).toBe('medication-list:unknown')
    expect(unknownWarning?.source.conclusionKind).toBe('medication-list-unknown')
    expect(unknownWarning?.detail).toContain('不能假定患者无在用药物')

    // Subsequent call after upstream recovery must drop the ephemeral warning and restore DAPT detection
    const recoveredPrompts = await degradedSlice.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visitDegraded.caseId}/clinical-prompts?timing=order-draft-select&candidateMedicationClasses=antiplatelet-aspirin`,
      clinicalPromptBundleSchema,
    )
    expect(recoveredPrompts.cards.some(c => c.cardId === 'order-draft-select:medication-list-unavailable')).toBe(false)
    expect(recoveredPrompts.cards.some(c => c.cardId === 'order-draft-select:risk-tag:coronary-cad:dapt-bleeding-risk')).toBe(true)

    // Historical replay with reevaluateWithLatestKnowledge=true must never pollute knowledge reevaluateDiffs
    // with the runtime connectivity warning card (`medication-list-unavailable`).
    const replayPrompts = await degradedSlice.read(
      'doctor',
      `/api/his/v1/doctor/cases/${visitDegraded.caseId}/clinical-prompts?timing=encounter-open&asOf=${encodeURIComponent('2026-06-15T10:00:00+08:00')}&reevaluateWithLatestKnowledge=true`,
      clinicalPromptBundleSchema,
    )
    expect(
      (replayPrompts.reevaluateDiffs ?? []).some(
        diff => diff.cardId === 'encounter-open:medication-list-unavailable',
      ),
    ).toBe(false)
  })

  async function setupOutpatientSlice(assembly: ClinMeshSliceAssemblyOptions) {
    const prepared = await preparePciPaymentDrgFixture()
    cleanups.push(() => rm(prepared.directory, { recursive: true, force: true }))
    const guidelineDbPath = join(prepared.directory, 'guidelines.sqlite')
    const writer = new GuidelineCorpus({ databasePath: guidelineDbPath })
    cleanups.push(async () => writer.close())
    writer.importDocuments(pciGuidelineDocuments())
    const { enabledModules: _omitted, ...baseOptions } = prepared.options
    const runtime = await createClinMeshRuntime({
      ...baseOptions,
      assembly,
      guidelineDatabasePath: guidelineDbPath,
    })
    cleanups.push(() => runtime.close())
    const sessions = new Map<string, { cookie: string; practitionerRoleId: string }>()
    const login = async (role: string) => {
      const cached = sessions.get(role)
      if (cached !== undefined) return cached
      const response = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ email: `${role}@demo.clinmesh.local`, password: prepared.password }),
      })
      expect(response.status).toBe(200)
      const cookie = response.headers.get('set-cookie')!.split(';', 1)[0]!
      const context = await runtime.identity.resolveSessionContext(new Headers({ cookie }))
      const practitionerRoleId = context.actor.practitionerRoleId!
      const session = { cookie, practitionerRoleId }
      sessions.set(role, session)
      return session
    }
    const request = async (
      role: string,
      path: string,
      input?: unknown,
      key = randomUUID(),
      expectedVersions?: Record<string, string>,
    ) => {
      const session = await login(role)
      return input === undefined
        ? runtime.app.request(path, { headers: { cookie: session.cookie } })
        : runtime.app.request(path, {
            method: 'POST',
            headers: {
              cookie: session.cookie,
              origin: 'http://localhost',
              'content-type': 'application/json',
              'idempotency-key': key,
              'x-clinmesh-practitioner-role': session.practitionerRoleId,
            },
            body: JSON.stringify({ input, ...(expectedVersions === undefined ? {} : { expectedVersions }) }),
          })
    }
    const read = async <T>(role: string, path: string, schema: z.ZodType<T>) => (
      parsePciResponse(schema, await request(role, path))
    )
    return { read, request, runtime }
  }

  async function createSliceOutpatientVisit(
    slice: Awaited<ReturnType<typeof setupOutpatientSlice>>,
    chiefComplaint: string,
  ) {
    const patient = (await parsePciResponse(
      createPatientResponseSchema,
      await slice.request('registrar', '/api/his/v1/patients', {
        birthDate: '1965-05-10',
        gender: 'male',
        identifier: `SYN-MEDLIST-${randomUUID()}`,
        name: '外部用药窄端口测试患者',
      }, randomUUID(), {}),
    )).data.patient
    const catalog = await slice.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema)
    const generalDepartment = catalog.departments.find(item => item.id === 'department-general-medicine')
    const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
    expect(generalDepartment).toBeDefined()
    expect(generalLocation).toBeDefined()
    const registered = (await parsePciResponse(
      registrationResponseSchema,
      await slice.request('registrar', '/api/his/v1/registrations/actions/register', {
        departmentId: generalDepartment!.id,
        locationId: generalLocation!.id,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId: catalog.visitTypes[0]!.id,
      }, randomUUID(), {
        [`Patient/${patient.id}`]: patient.versionId,
      }),
    )).data
    const triaged = await parsePciResponse(
      triageResponseSchema,
      await slice.request('triage', `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
        acuityCode: 'level-2',
        bloodPressure: { diastolicMmHg: 82, systolicMmHg: 134 },
        chiefComplaint,
        heightCm: 170,
        oxygenSaturationPct: 98,
        pulseBpm: 76,
        respirationBpm: 18,
        temperatureC: 36.6,
        weightKg: 72,
      }, randomUUID(), {
        [`Encounter/${registered.encounterId}`]: '1',
        [`Task/${registered.queueTaskId}`]: '1',
      }),
    )
    await parsePciResponse(
      startVisitResponseSchema,
      await slice.request('doctor', `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`, {}, randomUUID(), {
        [`Encounter/${registered.encounterId}`]: triaged.data.encounterVersion,
        [`Task/${triaged.data.doctorTaskId}`]: '1',
      }),
    )
    const queue = await slice.read('doctor', '/api/his/v1/doctor/queue', doctorQueueSchema)
    const item = queue.items.find(row => row.encounterId === registered.encounterId)!
    return { caseId: item.caseId, encounterId: registered.encounterId, patientId: registered.patientId }
  }

  function insertSliceCondition(
    slice: Awaited<ReturnType<typeof setupOutpatientSlice>>,
    input: { code: string; display: string; encounterId: string; patientId: string },
  ) {
    const row = slice.runtime.database.driver.prepare(`
      SELECT workspace_id, epoch FROM scenario_run
      WHERE status = 'active'
      ORDER BY started_at DESC LIMIT 1
    `).get() as { epoch: string; workspace_id: string }
    const timeRow = slice.runtime.database.driver.prepare(`
      SELECT virtual_time FROM scenario_epoch_state
      WHERE workspace_id = ? AND epoch = ?
    `).get(row.workspace_id, row.epoch) as { virtual_time: string }
    slice.runtime.fhir.create({ epoch: row.epoch, workspaceId: row.workspace_id }, {
      clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/condition-clinical' }] },
      code: { coding: [{ code: input.code, display: input.display, system: 'http://hl7.org/fhir/sid/icd-10' }], text: input.display },
      encounter: { reference: `Encounter/${input.encounterId}` },
      id: `cond-${randomUUID()}`,
      recordedDate: timeRow.virtual_time,
      resourceType: 'Condition',
      subject: { reference: `Patient/${input.patientId}` },
      verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status' }] },
    })
  }
})
