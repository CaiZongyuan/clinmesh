import { useSyntheticLaboratoryCatalog } from './consultation.ts'
import { satisfyOutpatientOrderPrerequisites, signInitialOutpatientDocument } from './outpatient-order-gate.ts'
import { practitionerRoleHeader, rememberCookiePractitionerRole } from './request-role.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fhirResourceSchema,
} from '@clinmesh/contracts/fhir'
import {
  acknowledgeLaboratoryReportResponseSchema,
  billingCaseSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  clinicalSignPreviewResponseSchema,
  clinicalSignResponseSchema,
  confirmDiagnosisResponseSchema,
  confirmNoMedicationResponseSchema,
  createPatientResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  issueLaboratoryRequestResponseSchema,
  issuePrescriptionResponseSchema,
  laboratoryOrderResponseSchema,
  laboratoryRequestDraftResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  prescriptionDraftResponseSchema,
  prescriptionReviewResponseSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  revisitDraftResponseSchema,
  triageResponseSchema,
  withdrawPrescriptionResponseSchema,
} from '@clinmesh/contracts/his'
import { expect } from 'vitest'
import { z } from 'zod'
import { AuditQuery } from '../../src/kernel/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './test-runtime.ts'
import type { SqlitePerformanceObserver } from '../../src/infrastructure/sqlite/performance-observer.ts'
import { sourceArtifactHash } from '../../src/modules/case-simulation/index.ts'
import type {
  ScenarioGenerationProvider,
  SourcePatientCorpus,
} from '../../src/modules/case-simulation/index.ts'
import type {
  JsonChatCompletionInput,
  JsonChatCompletionsProvider,
} from '../../src/infrastructure/ai/openai-chat-completions.ts'
import type { ScenarioProviderCapabilities } from '@clinmesh/contracts/scenario'

export type TestRuntime = Awaited<ReturnType<typeof createClinMeshRuntime>>
export type RevisitMedicationDraft = {
  catalogItemId: string
  doseText: string
  frequencyCode: string
  quantity: number
  routeCode: string
}
export type RevisitDraftOptions = {
  diagnosis?: {
    code: string
    display: string
  }
  medications?: RevisitMedicationDraft[]
}

export const structuredClinicalDocument = {
  assessment: '考虑急性上呼吸道感染，需结合检验结果进一步判断。',
  chiefComplaint: '发热伴咽痛一天。',
  disposition: '门诊观察，完善血常规和 C 反应蛋白检查。',
  followUp: '持续高热、气促或精神状态变差时立即复诊。',
  historyOfPresentIllness: '昨晚开始发热，最高体温 38.7 摄氏度，伴吞咽时咽痛，无气促。',
  menstrualHistory: '患者自述已绝经，年龄记不清。', obstetricHistory: '患者自述孕2产2。',
  physicalExamination: '神志清楚，咽部充血，双肺呼吸音清，未闻及干湿啰音。',
}

export const revisedStructuredClinicalDocument = {
  ...structuredClinicalDocument,
  familyHistory: '父亲患高血压，患者自述。',
  allergyHistory: '青霉素过敏，患者自述。',
  assessment: '复核检验结果后考虑甲型流感，当前生命体征稳定。',
  disposition: '继续门诊治疗，按医嘱口服抗病毒药物并充分休息。',
  followUp: '三天后复诊；持续高热或出现呼吸困难时立即就医。',
}

export async function signIn(runtime: TestRuntime, email: string, password: string): Promise<string> {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    body: JSON.stringify({ email, password }),
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost',
    },
    method: 'POST',
  })
  if (!response.ok) throw new Error(`Test sign-in failed for ${email}`)
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  await rememberCookiePractitionerRole(runtime, cookie)
  return cookie
}

export function commandHeaders(cookie: string, idempotencyKey = randomUUID(), practitionerRoleId?: string) {
  return {
    'content-type': 'application/json',
    cookie,
    'idempotency-key': idempotencyKey,
    origin: 'http://localhost',
    ...practitionerRoleHeader(cookie, practitionerRoleId),
  }
}

export async function dispatchAfterQualityChecks(runtime: TestRuntime) {
  let event = await runtime.dispatcher.dispatchOnce()
  while (event?.kind === 'clinical-document.check-quality') {
    expect(event.status).toBe('completed')
    event = await runtime.dispatcher.dispatchOnce()
  }
  return event
}

export async function expectCommandAudit(
  runtime: TestRuntime,
  cookie: string,
  auditId: string,
  operation: string,
): Promise<void> {
  const response = await runtime.app.request(`/fhir/R5/AuditEvent/${auditId}`, {
    headers: { cookie },
  })
  expect(response.status).toBe(200)
  expect(fhirResourceSchema.parse(await response.json())).toMatchObject({
    code: { text: operation },
    outcome: { code: { code: '0' } },
  })
}

export function expectCommandAuditOutcomes(
  runtime: TestRuntime,
  operation: string,
  outcomes: Array<'failed' | 'success'>,
): void {
  expect(new AuditQuery(runtime.database).list({
    epoch: 'epoch-1',
    workspaceId: 'workspace-demo',
  }).filter(event => event.operation === operation).map(event => event.outcome)).toEqual(outcomes)
}

export function useLegacyMedicationCatalog(runtime: TestRuntime): void {
  const updateMedicationConfig = runtime.database.driver.prepare(`
    UPDATE outpatient_catalog SET config_json = ?
    WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
      AND kind = 'medication' AND item_id = ?
  `)
  updateMedicationConfig.run(
    '{"dose":"75 mg","frequency":"BID","allowedDoseTexts":["75 mg"],"allowedFrequencyCodes":["BID"],"allowedCombinationIds":["medication-acetaminophen"]}',
    'medication-oseltamivir',
  )
  updateMedicationConfig.run(
    '{"dose":"0.5 g","frequency":"PRN","allowedDoseTexts":["0.5 g"],"allowedFrequencyCodes":["PRN"],"allowedCombinationIds":["medication-oseltamivir"]}',
    'medication-acetaminophen',
  )
}

export const syntheticPersonaContent = {
  chiefComplaint: '反复头晕一周',
  knownHistorySummary: '既往有高血压病史，规律服药。',
  medicationMemory: '每天吃一片降压药，名字记不清。',
  openingStatement: '医生您好，我最近一周总是头晕。',
  persona: {
    attitude: '听医生的',
    character: '直爽',
    healthLiteracy: '初中文化',
    speechStyle: '句子短',
  },
  symptomExperience: '一周前蹲下起身时开始晕，眼前发黑，歇一会儿能缓过来，没自己买过药。',
}

export class QueuePersonaProvider implements JsonChatCompletionsProvider {
  readonly #dialogueReplies: string[]

  constructor(dialogueReplies: string[] = []) {
    this.#dialogueReplies = [...dialogueReplies]
  }

  async completeJson(input: JsonChatCompletionInput) {
    if (input.schemaName === 'clinical_document_quality' || input.schemaName === 'clinical_document_quality_verification') {
      const payload = z.object({ agentFacts: z.array(z.object({ id: z.string() })), issues: z.array(z.unknown()).optional() }).parse(input.userPayload)
      return { content: JSON.stringify({
        issues: input.schemaName === 'clinical_document_quality_verification' ? payload.issues!.map((_, index) => ({ index, supported: true })) : [],
        agentFactChecks: payload.agentFacts.map(fact => ({ id: fact.id, supported: true })),
      }), model: 'fake-quality-model' }
    }
    if (input.schemaName === 'patient_persona') {
      return { content: JSON.stringify(syntheticPersonaContent), model: 'fake-persona-model' }
    }
    if (input.schemaName === 'patient_dialogue_reply') {
      const reply = this.#dialogueReplies.shift() ?? '我就是头晕，别的没什么不舒服。'
      return { content: JSON.stringify({ reply }), model: 'resolved-fake-dialogue-model' }
    }
    return {
      content: JSON.stringify({ conclusion: '白细胞计数升高。', interpretation: 'high', value: 11.2 }),
      model: 'fake-investigation-model',
    }
  }
}

export class StubSyntheaProvider implements ScenarioGenerationProvider {
  #generated = 0

  async capabilities(): Promise<ScenarioProviderCapabilities> {
    return {
      available: true,
      maxPopulation: 10,
      modules: [],
      providerId: 'synthea',
      providerName: 'Synthea',
    }
  }

  async generate(): Promise<SourcePatientCorpus> {
    this.#generated += 1
    const sequence = this.#generated
    const raw = {
      entry: [{
        fullUrl: 'urn:uuid:patient',
        resource: {
          birthDate: '1970-01-01',
          gender: 'female',
          id: `p${sequence}`,
          name: [{ text: `演练患者${sequence}` }],
          resourceType: 'Patient',
        },
      }, {
        fullUrl: 'urn:uuid:prior-encounter',
        resource: { id: `pe${sequence}`, period: { end: '2025-01-10T09:30:00+08:00', start: '2025-01-10T09:00:00+08:00' }, resourceType: 'Encounter', status: 'finished', subject: { reference: 'urn:uuid:patient' } },
      }, {
        fullUrl: 'urn:uuid:prior-condition',
        resource: { code: { coding: [{ code: '59621000', display: '高血压（疾病）', system: 'http://snomed.info/sct' }] }, encounter: { reference: 'urn:uuid:prior-encounter' }, id: `pc${sequence}`, recordedDate: '2025-01-10T09:05:00+08:00', resourceType: 'Condition', subject: { reference: 'urn:uuid:patient' } },
      }, {
        fullUrl: 'urn:uuid:index-encounter',
        resource: { id: `ie${sequence}`, period: { end: '2026-06-01T10:30:00+08:00', start: '2026-06-01T10:00:00+08:00' }, reasonCode: [{ text: '血压控制不佳' }], resourceType: 'Encounter', status: 'finished', subject: { reference: 'urn:uuid:patient' } },
      }, {
        fullUrl: 'urn:uuid:index-condition',
        resource: { code: { coding: [{ code: '386661006', display: '2 型糖尿病', system: 'http://snomed.info/sct' }] }, encounter: { reference: 'urn:uuid:index-encounter' }, id: `ic${sequence}`, recordedDate: '2026-06-01T10:20:00+08:00', resourceType: 'Condition', subject: { reference: 'urn:uuid:patient' } },
      }, {
        fullUrl: 'urn:uuid:index-wbc',
        resource: {
          code: { coding: [{ code: '6690-2', display: '白细胞计数', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: `iw${sequence}`,
          interpretation: [{ coding: [{ code: 'H', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 9.5 }, low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 3.5 }, text: '3.5-9.5 x10^9/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 11.2 },
        },
      }, {
        fullUrl: 'urn:uuid:index-hgb',
        resource: {
          code: { coding: [{ code: '718-7', display: '血红蛋白', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: `ih${sequence}`,
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 150 }, low: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 115 }, text: '115-150 g/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: 'g/L', system: 'http://unitsofmeasure.org', unit: 'g/L', value: 135 },
        },
      }, {
        fullUrl: 'urn:uuid:index-plt',
        resource: {
          code: { coding: [{ code: '777-3', display: '血小板计数', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: `ip${sequence}`,
          interpretation: [{ coding: [{ code: 'N', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 350 }, low: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 125 }, text: '125-350 x10^9/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: '10*9/L', system: 'http://unitsofmeasure.org', unit: '10*9/L', value: 210 },
        },
      }, {
        fullUrl: 'urn:uuid:index-crp',
        resource: {
          code: { coding: [{ code: '1988-5', display: 'C 反应蛋白', system: 'http://loinc.org' }] },
          effectiveDateTime: '2026-06-01T10:15:00+08:00',
          encounter: { reference: 'urn:uuid:index-encounter' },
          id: `ir${sequence}`,
          interpretation: [{ coding: [{ code: 'H', system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation' }] }],
          issued: '2026-06-01T10:20:00+08:00',
          referenceRange: [{ high: { code: 'mg/L', system: 'http://unitsofmeasure.org', unit: 'mg/L', value: 8 }, low: { code: 'mg/L', system: 'http://unitsofmeasure.org', unit: 'mg/L', value: 0 }, text: '0-8 mg/L' }],
          resourceType: 'Observation',
          status: 'final',
          subject: { reference: 'urn:uuid:patient' },
          valueQuantity: { code: 'mg/L', system: 'http://unitsofmeasure.org', unit: 'mg/L', value: 18.6 },
        },
      }],
      resourceType: 'Bundle',
      type: 'collection',
    }
    return {
      kind: 'synthea-r4',
      sources: [{ format: 'fhir-r4-bundle', hash: sourceArtifactHash(raw), patientId: `p${sequence}`, raw }],
    }
  }
}


export const consultationSessions = new WeakMap<TestRuntime, Promise<{
  adminCookie: string
  doctorCookie: string
  registrarCookie: string
  triageCookie: string
}>>()

export function getConsultationSessions(runtime: TestRuntime, password: string) {
  let sessions = consultationSessions.get(runtime)
  if (sessions === undefined) {
    sessions = Promise.all([
      signIn(runtime, 'admin@demo.clinmesh.local', password),
      signIn(runtime, 'doctor@demo.clinmesh.local', password),
      signIn(runtime, 'registrar@demo.clinmesh.local', password),
      signIn(runtime, 'triage@demo.clinmesh.local', password),
    ]).then(([adminCookie, doctorCookie, registrarCookie, triageCookie]) => ({
      adminCookie, doctorCookie, registrarCookie, triageCookie,
    }))
    consultationSessions.set(runtime, sessions)
  }
  return sessions
}

export async function startSyntheticPatientConsultation(runtime: TestRuntime, password: string) {
  useSyntheticLaboratoryCatalog(runtime)
  const { adminCookie, doctorCookie, registrarCookie, triageCookie } = await getConsultationSessions(runtime, password)
  const adminContext = (await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))).actor
  await runtime.scenarioData.enqueueGeneration({
    context: adminContext,
    idempotencyKey: randomUUID(),
    request: {
      moduleMode: 'all',
      modules: [],
      name: '门诊演练患者',
      population: { age: { maximum: 65, minimum: 18 }, count: 1, gender: 'any' },
      providerId: 'synthea',
      seeds: { clinical: 7331, population: 4242 },
      timeRange: { end: '2026-08-01', start: '2020-01-01' },
      timeZone: 'Asia/Shanghai',
    },
  })
  const generated = await runtime.scenarioData.processNextGenerationJob()
  if (generated?.caseIds.length !== 1) throw new Error('Expected one synthetic patient')
  const [syntheticCaseId] = generated.caseIds
  if (syntheticCaseId === undefined) throw new Error('Synthetic Case was not generated')
  await runtime.patientPersona.enqueue({
    caseId: syntheticCaseId,
    context: adminContext,
    idempotencyKey: randomUUID(),
  })
  const personaJob = await runtime.patientPersona.processNext()
  if (personaJob?.status !== 'succeeded') throw new Error(`Patient Persona was not generated: ${JSON.stringify(personaJob?.error)}`)

  const registrarSession = await runtime.identity.resolveSessionContext(
    new Headers({ cookie: registrarCookie }),
  )
  const catalog = runtime.workflow.registrationCatalog(registrarSession.actor)
  const caseResponse = await runtime.app.request(
    `/api/sim/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}`,
    { headers: { cookie: adminCookie } },
  )
  expect(caseResponse.status).toBe(200)
  const syntheticCase = await caseResponse.json() as { activeBriefRevision: number; revision: number }
  const generalDepartment = catalog.departments.find(item => item.id === 'department-general-medicine')
  const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
  if (!generalDepartment || !generalLocation) {
    throw new Error('Expected department-general-medicine and location-outpatient in registration catalog')
  }
  const startResponse = await runtime.app.request(
    `/api/his/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}/actions/start-outpatient-visit`, {
      body: JSON.stringify({
        activeBriefRevision: syntheticCase.activeBriefRevision,
        departmentId: generalDepartment.id,
        expectedCaseRevision: syntheticCase.revision,
        locationId: generalLocation.id,
        visitDate: catalog.virtualDate,
        visitTypeId: 'visit-general',
      }),
      headers: commandHeaders(registrarCookie),
      method: 'POST',
    },
  )
  expect(startResponse.status).toBe(200)
  const started = await startResponse.json() as { data: {
    encounterId: string
    outpatientCaseId: string
    patientId: string
    queueTaskId: string
    registrationId: string
  } }
  const encounterId = started.data.encounterId
  const triageResponse = await runtime.app.request(
    `/api/his/v1/encounters/${encounterId}/actions/record-triage`, {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${encounterId}`]: '1', [`Task/${started.data.queueTaskId}`]: '1' },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 76, systolicMmHg: 128 },
          chiefComplaint: '发热伴头晕一天',
          oxygenSaturationPct: 98,
          pulseBpm: 88,
          respirationBpm: 18,
          temperatureC: 38.2,
        },
      }),
      headers: commandHeaders(triageCookie),
      method: 'POST',
    },
  )
  expect(triageResponse.status).toBe(200)
  const triaged = await triageResponse.json() as { data: {
    doctorTaskId: string
    encounterVersion: string
  } }
  const askResponse = await runtime.app.request(
    `/api/his/v1/encounters/${encounterId}/actions/ask-consultation-question`, {
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${encounterId}`]: triaged.data.encounterVersion,
          [`Task/${triaged.data.doctorTaskId}`]: '1',
        },
        input: { expectedConsultationVersion: 2, message: '您哪里不舒服？' },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    },
  )
  expect(askResponse.status).toBe(200)
  const queueResponse = await runtime.app.request('/api/his/v1/doctor/queue?page=1&pageSize=20', {
    headers: { cookie: doctorCookie },
  })
  expect(queueResponse.status).toBe(200)
  const queue = await queueResponse.json() as { items: Array<{
    encounterId: string
    encounterVersion: string
    status: string
    taskId: string
    taskVersion: string
  }> }
  const queueItem = queue.items.find(item => item.encounterId === encounterId)
  if (queueItem === undefined) throw new Error('Doctor queue item was not created')
  return {
    doctorCookie,
    started: {
      caseId: started.data.outpatientCaseId,
      doctorTaskId: queueItem.taskId,
      encounterId,
      encounterVersion: queueItem.encounterVersion,
      patientId: started.data.patientId,
      queueTaskId: queueItem.taskId,
      registrationId: started.data.registrationId,
      status: queueItem.status as 'first-visit',
      taskVersion: queueItem.taskVersion,
    },
  }
}

export async function issueIndependentLaboratoryRequest(
  runtime: TestRuntime, doctorCookie: string,
  started: { caseId: string; encounterId: string; encounterVersion: string },
  catalogItemId = 'lab-cbc', expectedDraftVersion = 0,
) {
  const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
  const expectedVersions = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
  const draftResponse = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`, {
    method: 'PUT', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions, input: { catalogItemId, expectedDraftVersion, indicationCode: 'fever' } }),
  })
  const draft = laboratoryRequestDraftResponseSchema.parse(await draftResponse.json()).data
  const response = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`, {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions, input: { expectedDraftVersion: draft.draftVersion } }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  return issueLaboratoryRequestResponseSchema.parse(await response.json()).data
}

export async function payIndependentLaboratoryRequest(
  runtime: TestRuntime, password: string, caseId: string,
  request: z.infer<typeof issueLaboratoryRequestResponseSchema>['data']['request'],
  amountFen?: number,
  simulatorRule: 'success' | 'decline' | 'ambiguous' | 'ambiguous-decline' | 'ambiguous-pending' = 'success',
) {
  const cookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
  const bill = billingCaseSchema.parse(await (await runtime.app.request(`/api/his/v1/billing/cases/${caseId}`, { headers: { cookie } })).json())
  const charge = bill.charges.find(item => item.requestId === request.id)
  if (charge === undefined) throw new Error('Missing original independent laboratory charge')
  const expectedVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
  const write = (path: string, input: unknown) => runtime.app.request(path, {
    method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ expectedVersions, input }),
  })
  const preview = paymentPreviewResponseSchema.parse(await (await write('/api/his/v1/payments/actions/preview', {
    caseId, category: 'laboratory', chargeItemId: charge.chargeItemId, simulatorRule,
    ...(amountFen === undefined ? {} : { tenders: [{ method: 'cash', amountFen }] }),
  })).json()).data
  const confirmed = await write(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, { commitToken: preview.commitToken })
  expect(confirmed.status, await confirmed.clone().text()).toBe(200)
  return paymentResponseSchema.parse(await confirmed.json()).data
}

export async function createIndependentReportedLaboratoryRequest(
  runtime: TestRuntime,
  password: string,
) {
  const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
  const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
  started.encounterVersion = gate.encounterVersion
  const expectedVersions = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
  const draftResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
    {
      body: JSON.stringify({
        expectedVersions,
        input: {
          catalogItemId: 'lab-cbc',
          expectedDraftVersion: 0,
          indicationCode: 'fever',
        },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'PUT',
    },
  )
  const draft = laboratoryRequestDraftResponseSchema.parse(await draftResponse.json()).data
  const issueResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`,
    {
      body: JSON.stringify({
        expectedVersions,
        input: { expectedDraftVersion: draft.draftVersion },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    },
  )
  const issued = issueLaboratoryRequestResponseSchema.parse(await issueResponse.json()).data.request
  await payIndependentLaboratoryRequest(runtime, password, started.caseId, issued)
  for (const kind of [
    'laboratory.accept-request',
    'laboratory.start-request',
    'laboratory.report-request',
  ]) {
    expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({ kind, status: 'completed' })
  }
  const detailResponse = await runtime.app.request(
    `/api/his/v1/doctor/cases/${started.caseId}`,
    { headers: { cookie: doctorCookie } },
  )
  const request = doctorCaseDetailSchema.parse(
    await detailResponse.json(),
  ).laboratoryRequests?.requests.find(candidate => candidate.id === issued.id)
  if (request?.report === undefined) throw new Error('Independent laboratory report was not created')
  return { doctorCookie, request: { ...request, report: request.report }, started }
}

export async function createSignedStructuredClinicalDocument(runtime: TestRuntime, password: string) {
  const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
  const expectedVersions = { [`Encounter/${started.encounterId}`]: started.encounterVersion }
  const draftResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
    {
      body: JSON.stringify({
        expectedVersions,
        input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'PUT',
    },
  )
  clinicalDocumentDraftResponseSchema.parse(await draftResponse.json())
  const previewResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/preview-sign`,
    {
      body: JSON.stringify({
        expectedVersions,
        input: { expectedDraftVersion: 1 },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    },
  )
  const preview = clinicalDocumentSignPreviewResponseSchema.parse(await previewResponse.json()).data
  const signResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/sign`,
    {
      body: JSON.stringify({
        expectedVersions,
        input: {
          commitToken: preview.commitToken,
          previewId: preview.previewId,
        },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    },
  )
  const signed = clinicalDocumentSignResponseSchema.parse(await signResponse.json()).data
  return { doctorCookie, expectedVersions, signed, started }
}

export async function createCompletionReadyConsultation(
  runtime: TestRuntime,
  password: string,
  options: {
    diagnosis?: boolean | 'draft'
    diagnosisCatalogItemId?: 'diagnosis-acute-upper-respiratory-infection' | 'diagnosis-influenza'
    document?: boolean | 'draft'
    laboratory?: 'acknowledged' | 'reported'
    medication?: boolean | 'draft' | 'prescription' | 'withdrawn-prescription'
    pendingLaboratoryDraft?: boolean
  } = {},
) {
  const diagnosisMode = options.diagnosis ?? true
  const documentMode = options.document ?? true
  const medicationMode = options.medication ?? true
  const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
  const encounterReference = `Encounter/${started.encounterId}`
  let encounterVersion = started.encounterVersion
  if (documentMode !== false) {
    const expectedVersions = { [encounterReference]: encounterVersion }
    const documentDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    const documentDraft = clinicalDocumentDraftResponseSchema.parse(
      await documentDraftResponse.json(),
    ).data
    if (documentMode !== 'draft') {
      const documentPreviewResponse = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/preview-sign`,
        {
          body: JSON.stringify({
            expectedVersions,
            input: { expectedDraftVersion: documentDraft.draftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )
      const documentPreview = clinicalDocumentSignPreviewResponseSchema.parse(
        await documentPreviewResponse.json(),
      ).data
      const documentSignResponse = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/sign`,
        {
          body: JSON.stringify({
            expectedVersions,
            input: {
              commitToken: documentPreview.commitToken,
              previewId: documentPreview.previewId,
            },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )
      clinicalDocumentSignResponseSchema.parse(await documentSignResponse.json())
    }
  }
  if (diagnosisMode !== false) {
    const expectedVersions = { [encounterReference]: encounterVersion }
    const diagnosisDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            entries: [{
              catalogItemId: options.diagnosisCatalogItemId ?? 'diagnosis-influenza',
              role: 'primary',
            }],
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    const diagnosisDraft = diagnosisDraftResponseSchema.parse(
      await diagnosisDraftResponse.json(),
    ).data
    if (diagnosisMode !== 'draft') {
      const diagnosisResponse = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
        {
          body: JSON.stringify({
            expectedVersions,
            input: { expectedDraftVersion: diagnosisDraft.draftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )
      encounterVersion = confirmDiagnosisResponseSchema.parse(
        await diagnosisResponse.json(),
      ).data.encounterVersion
    }
  }
  if (
    medicationMode === 'draft'
    || medicationMode === 'prescription'
    || medicationMode === 'withdrawn-prescription'
  ) {
    const prescriptionDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: encounterVersion },
          input: {
            expectedDraftVersion: 0,
            items: [{
              catalogItemId: 'medication-oseltamivir',
              courseDays: 5,
              doseText: '75 mg',
              frequencyCode: 'BID',
              quantity: 10,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    const prescriptionDraft = prescriptionDraftResponseSchema.parse(
      await prescriptionDraftResponse.json(),
    ).data
    if (medicationMode !== 'draft') {
      const issueResponse = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
        {
          body: JSON.stringify({
            expectedVersions: { [encounterReference]: encounterVersion },
            input: { expectedDraftVersion: prescriptionDraft.draftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )
      const prescription = issuePrescriptionResponseSchema.parse(
        await issueResponse.json(),
      ).data.prescription
      if (medicationMode === 'withdrawn-prescription') {
        const withdrawResponse = await runtime.app.request(
          `/api/his/v1/prescriptions/${prescription.id}/actions/withdraw`,
          {
            body: JSON.stringify({
              expectedVersions: Object.fromEntries(prescription.items.map(item => [
                `MedicationRequest/${item.medicationRequestId}`,
                item.medicationRequestVersion,
              ])),
              input: { expectedPrescriptionVersion: prescription.version },
            }),
            headers: commandHeaders(doctorCookie),
            method: 'POST',
          },
        )
        withdrawPrescriptionResponseSchema.parse(await withdrawResponse.json())
      }
    }
  } else if (medicationMode && documentMode === true && diagnosisMode === true) {
    const noMedicationResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: encounterVersion },
          input: { expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    confirmNoMedicationResponseSchema.parse(await noMedicationResponse.json())
  }
  let laboratoryDraftVersion = 0
  if (options.laboratory !== undefined) {
    const laboratoryDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: encounterVersion },
          input: {
            catalogItemId: 'lab-cbc',
            expectedDraftVersion: laboratoryDraftVersion,
            indicationCode: 'fever',
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    laboratoryDraftVersion = laboratoryRequestDraftResponseSchema.parse(
      await laboratoryDraftResponse.json(),
    ).data.draftVersion
    const issueResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: encounterVersion },
          input: { expectedDraftVersion: laboratoryDraftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    const issued = issueLaboratoryRequestResponseSchema.parse(await issueResponse.json()).data
    laboratoryDraftVersion = issued.draftVersion
    await payIndependentLaboratoryRequest(runtime, password, started.caseId, issued.request)
    for (const kind of [
      'laboratory.accept-request',
      'laboratory.start-request',
      'laboratory.report-request',
    ]) {
      expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({ kind, status: 'completed' })
    }
    if (options.laboratory === 'acknowledged') {
      const detailResponse = await runtime.app.request(
        `/api/his/v1/doctor/cases/${started.caseId}`,
        { headers: { cookie: doctorCookie } },
      )
      const request = doctorCaseDetailSchema.parse(
        await detailResponse.json(),
      ).laboratoryRequests?.requests.find(candidate => candidate.id === issued.request.id)
      if (request?.report === undefined) throw new Error('Completion test report was not created')
      const acknowledgeResponse = await runtime.app.request(
        `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/acknowledge`,
        {
          body: JSON.stringify({
            expectedVersions: {
              [`DiagnosticReport/${request.report.diagnosticReportId}`]: request.report.diagnosticReportVersion,
            },
            input: { expectedRequestVersion: request.version },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )
      acknowledgeLaboratoryReportResponseSchema.parse(await acknowledgeResponse.json())
    }
  }
  if (options.pendingLaboratoryDraft === true) {
    const laboratoryDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterReference]: encounterVersion },
          input: {
            catalogItemId: options.laboratory === undefined ? 'lab-cbc' : 'lab-crp',
            expectedDraftVersion: laboratoryDraftVersion,
            indicationCode: 'fever',
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    laboratoryRequestDraftResponseSchema.parse(await laboratoryDraftResponse.json())
  }
  return {
    doctorCookie,
    encounterVersion,
    started,
  }
}

export async function selectAdditionalDoctorRole(
  runtime: TestRuntime,
  password: string,
): Promise<string> {
  const repositoryContext = { epoch: 'epoch-1', workspaceId: 'workspace-demo' }
  runtime.fhir.create(repositoryContext, {
    resourceType: 'Practitioner',
    id: 'practitioner-library-doctor',
    active: true,
    name: [{ text: '合成病例库医生' }],
  })
  runtime.fhir.create(repositoryContext, {
    resourceType: 'PractitionerRole',
    id: 'practitioner-role-library-doctor',
    active: true,
    practitioner: { reference: 'Practitioner/practitioner-library-doctor' },
    organization: { reference: 'Organization/organization-clinmesh' },
    code: [{ text: 'outpatient-doctor' }],
    location: [{ reference: 'Location/location-outpatient-doctor' }],
  })
  runtime.database.driver.prepare(`
    INSERT INTO practitioner_role_binding (
      workspace_id, practitioner_role_id, practitioner_id, role_code,
      organization_id, location_id, active
    ) VALUES (?, ?, ?, 'outpatient-doctor', ?, ?, 1)
  `).run(
    'workspace-demo',
    'practitioner-role-library-doctor',
    'practitioner-library-doctor',
    'organization-clinmesh',
    'location-outpatient-doctor',
  )
  runtime.database.driver.prepare(`
    INSERT INTO membership_practitioner_role (
      membership_id, workspace_id, practitioner_role_id
    ) VALUES ('membership-administrator', ?, ?)
  `).run('workspace-demo', 'practitioner-role-library-doctor')
  const administratorCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
  const selectRoleResponse = await runtime.app.request('/api/auth/role', {
    body: JSON.stringify({ practitionerRoleId: 'practitioner-role-library-doctor' }),
    headers: commandHeaders(administratorCookie),
    method: 'POST',
  })
  expect(selectRoleResponse.status).toBe(200)
  return administratorCookie
}

export async function createIssuedIndependentPrescription(runtime: TestRuntime, password: string) {
  const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
  await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
  const diagnosisDraftResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
    {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
        input: {
          entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }],
          expectedDraftVersion: 0,
        },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'PUT',
    },
  )
  const diagnosisDraft = diagnosisDraftResponseSchema.parse(
    await diagnosisDraftResponse.json(),
  ).data
  const confirmDiagnosisResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
    {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
        input: { expectedDraftVersion: diagnosisDraft.draftVersion },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    },
  )
  const encounterVersion = confirmDiagnosisResponseSchema.parse(
    await confirmDiagnosisResponse.json(),
  ).data.encounterVersion
  const draft = {
    items: [{
      catalogItemId: 'medication-oseltamivir',
      courseDays: 5,
      doseText: '75 mg',
      frequencyCode: 'BID',
      quantity: 10,
      routeCode: 'PO',
    }],
  }
  const prescriptionDraftResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
    {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
        input: { ...draft, expectedDraftVersion: 0 },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'PUT',
    },
  )
  const draftVersion = prescriptionDraftResponseSchema.parse(
    await prescriptionDraftResponse.json(),
  ).data.draftVersion
  const issueResponse = await runtime.app.request(
    `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
    {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
        input: { expectedDraftVersion: draftVersion },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    },
  )
  const issued = issuePrescriptionResponseSchema.parse(await issueResponse.json()).data
  return { doctorCookie, draft, encounterVersion, issued, started }
}

export async function createRegisteredCase(runtime: TestRuntime, password: string, gender: 'male' | 'female' = 'male') {
  const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
  const patientResponse = await runtime.app.request('/api/his/v1/patients', {
    body: JSON.stringify({
      expectedVersions: {},
      input: {
        birthDate: '1990-05-10',
        gender,
        identifier: `CM-SYN-${randomUUID()}`,
        name: '合成患者周明',
      },
    }),
    headers: commandHeaders(registrarCookie),
    method: 'POST',
  })
  const patient = createPatientResponseSchema.parse(await patientResponse.json()).data.patient
  const catalogResponse = await runtime.app.request('/api/his/v1/catalogs/registration', {
    headers: { cookie: registrarCookie },
  })
  expect(catalogResponse.status).toBe(200)
  const { virtualDate } = registrationCatalogSchema.parse(await catalogResponse.json())
  const registrationResponse = await runtime.app.request('/api/his/v1/registrations/actions/register', {
    body: JSON.stringify({
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
      input: {
        departmentId: 'department-general-medicine',
        locationId: 'location-outpatient',
        patientId: patient.id,
        visitDate: virtualDate,
        visitTypeId: 'visit-general',
      },
    }),
    headers: commandHeaders(registrarCookie),
    method: 'POST',
  })
  const registration = registrationResponseSchema.parse(await registrationResponse.json()).data
  return { patient, registrarCookie, registration }
}

export async function createTriagedCase(runtime: TestRuntime, password: string, gender: 'male' | 'female' = 'male') {
  const registered = await createRegisteredCase(runtime, password, gender)
  const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
  const triageResponse = await runtime.app.request(
    `/api/his/v1/encounters/${registered.registration.encounterId}/actions/record-triage`,
    {
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${registered.registration.encounterId}`]: '1',
          [`Task/${registered.registration.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
          chiefComplaint: '发热伴咽痛两天',
          oxygenSaturationPct: 98,
          pulseBpm: 102,
          respirationBpm: 20,
          temperatureC: 38.6,
        },
      }),
      headers: commandHeaders(triageCookie),
      method: 'POST',
    },
  )
  const triage = triageResponseSchema.parse(await triageResponse.json()).data
  const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
  const queue = await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
    headers: { cookie: doctorCookie },
  })
  const queueItem = doctorQueueSchema.parse(await queue.json()).items.find(item => item.encounterId === registered.registration.encounterId)
  if (queueItem === undefined) throw new Error('Triaged test case did not reach the doctor queue')
  return { ...registered, caseId: queueItem.caseId, doctorCookie, triage }
}

export async function createLabOrderedCase(runtime: TestRuntime, password: string) {
  const testCase = await createTriagedCase(runtime, password)
  await runtime.app.request(
    `/api/his/v1/encounters/${testCase.registration.encounterId}/actions/start-first-visit`,
    {
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${testCase.registration.encounterId}`]: '2',
          [`Task/${testCase.triage.doctorTaskId}`]: '1',
        },
        input: {},
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'POST',
    },
  )
  await runtime.app.request(
    `/api/his/v1/encounters/${testCase.registration.encounterId}/drafts/first-visit`,
    {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${testCase.registration.encounterId}`]: '3' },
        input: {
          assessment: '急性发热，待检验明确病原',
          expectedDraftVersion: 0,
          historyOfPresentIllness: '两天前出现发热，最高体温 38.8°C，伴咽痛。',
        },
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'PUT',
    },
  )
  const orderResponse = await runtime.app.request(
    `/api/his/v1/encounters/${testCase.registration.encounterId}/actions/issue-laboratory-order`,
    {
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${testCase.registration.encounterId}`]: '3',
          [`Task/${testCase.triage.doctorTaskId}`]: '2',
        },
        input: {
          catalogItemId: 'lab-fever-panel',
          expectedDraftVersion: 1,
          indicationCode: 'fever',
        },
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'POST',
    },
  )
  const order = laboratoryOrderResponseSchema.parse(await orderResponse.json()).data
  return { ...testCase, order }
}

export async function createPaidLabCase(runtime: TestRuntime, password: string) {
  const testCase = await createLabOrderedCase(runtime, password)
  const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
  const previewResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
    body: JSON.stringify({
      expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' },
      input: {
        caseId: testCase.caseId,
        category: 'laboratory',
        simulatorRule: 'success',
      },
    }),
    headers: commandHeaders(cashierCookie),
    method: 'POST',
  })
  const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
  const paymentResponse = await runtime.app.request(
    `/api/his/v1/payments/${preview.previewId}/actions/confirm`,
    {
      body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.order.chargeItemId}`]: '1' },
        input: { commitToken: preview.commitToken },
      }),
      headers: commandHeaders(cashierCookie),
      method: 'POST',
    },
  )
  const payment = paymentResponseSchema.parse(await paymentResponse.json()).data
  return { ...testCase, cashierCookie, payment }
}

export async function createReportedCase(runtime: TestRuntime, password: string) {
  const testCase = await createPaidLabCase(runtime, password)
  const dispatch = await runtime.dispatcher.dispatchOnce()
  if (dispatch?.status !== 'completed') throw new Error('Test LIS dispatch did not complete')
  const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
  const queueResponse = await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
    headers: { cookie: doctorCookie },
  })
  const queueItem = doctorQueueSchema.parse(await queueResponse.json()).items[0]
  if (queueItem === undefined) throw new Error('Reported test case did not reach revisit')
  return { ...testCase, doctorCookie, report: queueItem }
}

export async function createRevisitDraftCase(
  runtime: TestRuntime,
  password: string,
  options: RevisitDraftOptions = {},
) {
  const diagnosis = options.diagnosis ?? {
    code: 'J10.1',
    display: '流感伴其他呼吸道表现，季节性流感病毒已标明',
  }
  const medications = options.medications ?? [{
    catalogItemId: 'medication-oseltamivir',
    doseText: '75 mg',
    frequencyCode: 'BID',
    quantity: 10,
    routeCode: 'PO',
  }]
  const testCase = await createReportedCase(runtime, password)
  await runtime.app.request(
    `/api/his/v1/encounters/${testCase.registration.encounterId}/actions/start-revisit`,
    {
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${testCase.registration.encounterId}`]: '5',
          [`Task/${testCase.report.taskId}`]: '1',
        },
        input: {},
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'POST',
    },
  )
  const draftResponse = await runtime.app.request(
    `/api/his/v1/encounters/${testCase.registration.encounterId}/drafts/revisit`,
    {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${testCase.registration.encounterId}`]: '6' },
        input: {
          diagnosis,
          document: {
            assessment: '甲型流感，生命体征稳定。',
            plan: '口服抗病毒药物，对症处理，必要时复诊。',
          },
          expectedVersions: {
            documentDraft: 0,
            prescription: 0,
            revisitDraft: 0,
          },
          medications,
        },
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'PUT',
    },
  )
  expect(
    draftResponse.status,
    JSON.stringify(await draftResponse.clone().json()),
  ).toBe(200)
  const draft = revisitDraftResponseSchema.parse(await draftResponse.json()).data
  return { ...testCase, draft }
}

export async function createSignedCase(
  runtime: TestRuntime,
  password: string,
  options?: RevisitDraftOptions,
) {
  const testCase = await createRevisitDraftCase(runtime, password, options)
  const expectedVersions = {
    [`Condition/${testCase.draft.conditionId}`]: '1',
    [`Encounter/${testCase.registration.encounterId}`]: '6',
    [`Task/${testCase.report.taskId}`]: '2',
    ...Object.fromEntries(testCase.draft.medicationRequestIds.map(
      medicationRequestId => [`MedicationRequest/${medicationRequestId}`, '1'],
    )),
  }
  const previewResponse = await runtime.app.request(
    `/api/his/v1/encounters/${testCase.registration.encounterId}/actions/preview-sign`,
    {
      body: JSON.stringify({
        expectedVersions,
        input: {
          expectedDraftVersions: {
            documentDraft: 1,
            prescription: 1,
            revisitDraft: 1,
          },
        },
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'POST',
    },
  )
  const preview = clinicalSignPreviewResponseSchema.parse(await previewResponse.json()).data
  const signResponse = await runtime.app.request(
    `/api/his/v1/encounters/${testCase.registration.encounterId}/actions/sign-and-complete`,
    {
      body: JSON.stringify({
        expectedVersions,
        input: preview,
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'POST',
    },
  )
  const signed = clinicalSignResponseSchema.parse(await signResponse.json()).data
  return { ...testCase, signed }
}

export async function createPaidMedicationCase(
  runtime: TestRuntime,
  password: string,
  options?: RevisitDraftOptions,
) {
  const testCase = await createSignedCase(runtime, password, options)
  const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
  const previewResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
    body: JSON.stringify({
      expectedVersions: { [`ChargeItem/${testCase.signed.chargeItemId}`]: '1' },
      input: {
        caseId: testCase.caseId,
        category: 'medication',
        simulatorRule: 'success',
      },
    }),
    headers: commandHeaders(cashierCookie),
    method: 'POST',
  })
  const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
  const paymentResponse = await runtime.app.request(
    `/api/his/v1/payments/${preview.previewId}/actions/confirm`,
    {
      body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${testCase.signed.chargeItemId}`]: '1' },
        input: { commitToken: preview.commitToken },
      }),
      headers: commandHeaders(cashierCookie),
      method: 'POST',
    },
  )
  const payment = paymentResponseSchema.parse(await paymentResponse.json()).data
  const pharmacistCookie = await signIn(runtime, 'pharmacist@demo.clinmesh.local', password)
  const reviewResponse = await runtime.app.request(
    `/api/his/v1/prescriptions/${testCase.draft.prescriptionId}/actions/review`,
    {
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${testCase.registration.encounterId}`]: '7',
          ...Object.fromEntries(testCase.draft.medicationRequestIds.map(
            medicationRequestId => [`MedicationRequest/${medicationRequestId}`, '2'],
          )),
        },
        input: {
          expectedPrescriptionVersion: 3,
          note: '合成处方审核通过。',
        },
      }),
      headers: commandHeaders(pharmacistCookie),
      method: 'POST',
    },
  )
  if (!reviewResponse.ok) throw new Error('Test prescription review did not complete')
  const review = prescriptionReviewResponseSchema.parse(await reviewResponse.json()).data
  return { ...testCase, cashierCookie, payment, pharmacistCookie, review }
}

export const completionBlockerCases: Array<{
  expectedCodes: string[]
  expectedPendingDraftTarget?: string
  expectedStatusTexts: string[]
  name: string
  options: Parameters<typeof createCompletionReadyConsultation>[2]
}> = [
  {
    expectedCodes: ['primary-diagnosis-confirmed', 'medication-conclusion-recorded'],
    expectedStatusTexts: ['待确认主诊断', '待记录用药结论'],
    name: 'the primary diagnosis is unconfirmed',
    options: { diagnosis: false },
  },
  // A signed document always has valid disposition and follow-up fields by contract.
  {
    expectedCodes: [
      'clinical-document-signed',
      'medication-conclusion-recorded',
      'disposition-complete',
      'follow-up-complete',
    ],
    expectedStatusTexts: ['待签署结构化病历', '待记录用药结论', '待完善处置', '待完善随访安排'],
    name: 'the clinical document is unsigned',
    options: { document: false },
  },
  {
    expectedCodes: [
      'clinical-document-signed',
      'medication-conclusion-recorded',
      'no-pending-drafts',
      'disposition-complete',
      'follow-up-complete',
    ],
    expectedPendingDraftTarget: 'clinical-document',
    expectedStatusTexts: [
      '待签署结构化病历',
      '待记录用药结论',
      '存在未处理临床草稿',
      '待完善处置',
      '待完善随访安排',
    ],
    name: 'the clinical document remains a draft',
    options: { document: 'draft' },
  },
  {
    expectedCodes: ['primary-diagnosis-confirmed', 'medication-conclusion-recorded', 'no-pending-drafts'],
    expectedPendingDraftTarget: 'diagnosis',
    expectedStatusTexts: ['待确认主诊断', '待记录用药结论', '存在未处理临床草稿'],
    name: 'the diagnosis remains a draft',
    options: { diagnosis: 'draft' },
  },
  {
    expectedCodes: ['medication-conclusion-recorded'],
    expectedStatusTexts: ['待记录用药结论'],
    name: 'no medication conclusion exists',
    options: { medication: false },
  },
  {
    expectedCodes: ['medication-conclusion-recorded'],
    expectedStatusTexts: ['待记录用药结论'],
    name: 'the only prescription was withdrawn',
    options: { medication: 'withdrawn-prescription' },
  },
  {
    expectedCodes: ['medication-conclusion-recorded', 'no-pending-drafts'],
    expectedPendingDraftTarget: 'medication-conclusion',
    expectedStatusTexts: ['待记录用药结论', '存在未处理临床草稿'],
    name: 'the medication conclusion remains a draft',
    options: { medication: 'draft' },
  },
  {
    expectedCodes: ['required-reports-acknowledged'],
    expectedStatusTexts: ['待确认必要报告已阅'],
    name: 'a required report is unacknowledged',
    options: { laboratory: 'reported' },
  },
  {
    expectedCodes: ['no-pending-drafts'],
    expectedPendingDraftTarget: 'laboratory',
    expectedStatusTexts: ['存在未处理临床草稿'],
    name: 'a laboratory request remains a draft',
    options: { pendingLaboratoryDraft: true },
  },
]

export function createOutpatientWorkflowHarness() {
  const runtimes: Array<TestRuntime> = []
  const temporaryDirectories: string[] = []

  async function paymentTestRuntime(now?: () => Date, performanceObserver?: SqlitePerformanceObserver) {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-payment-boundary-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const options = {
      authBaseUrl: 'http://localhost', authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters', databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password, migrationMode: 'apply' as const, trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(), consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model', patientPersonaModel: 'fake-persona-model', syntheaProvider: new StubSyntheaProvider(),
      ...(now === undefined ? {} : { now }),
      ...(performanceObserver === undefined ? {} : { performanceObserver }),
    }
    const runtime = await createClinMeshRuntime(options)
    runtimes.push(runtime)
    return { runtime, password, options }
  }

  async function cleanup() {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true })))
  }

  return { runtimes, temporaryDirectories, paymentTestRuntime, cleanup }
}
