import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { afterEach, expect, it } from 'vitest'
import { doctorCaseDetailSchema, doctorCompletedCaseListSchema, doctorQueueSchema, registrationResponseSchema } from '@clinmesh/contracts/his'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'
import { commandHeaders, createOutpatientWorkflowHarness, QueuePersonaProvider, signIn, startSyntheticPatientConsultation, StubSyntheaProvider } from './fixtures/outpatient-workflow-http-helpers.ts'
import { signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'

const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()
afterEach(cleanup)

it('已排除的次诊断不命中已完诊病例诊断筛选，也不渗入同患者后续就诊的既往病史 priorFacts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-refuted-filter-'))
  temporaryDirectories.push(directory)
  const password = `Test-${randomUUID()}-Aa1!`
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost', authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters', databasePath: join(directory, 'clinmesh.sqlite'),
    demoPassword: password, migrationMode: 'apply', trustedOrigins: ['http://localhost'],
    chatCompletionsProvider: new QueuePersonaProvider(), consultationModel: 'fake-consultation-model',
    investigationModel: 'fake-investigation-model', patientPersonaModel: 'fake-persona-model', syntheaProvider: new StubSyntheaProvider(),
  })
  runtimes.push(runtime)
  const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
  const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
  await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
  const read = async (caseId: string) => doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: doctorCookie } })).json())
  const before = await read(started.caseId)
  const path = `/api/his/v1/encounters/${started.encounterId}`
  const saveDx = await runtime.app.request(`${path}/diagnosis/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: before.encounter.versionId },
    input: { expectedDraftVersion: 0, entries: [
      { catalogItemId: 'diagnosis-fever', role: 'primary', verificationStatus: 'confirmed' },
      { catalogItemId: 'diagnosis-influenza', role: 'secondary', verificationStatus: 'refuted' },
    ] },
  }) })
  expect(saveDx.status).toBe(200)
  const confirmDx = await runtime.app.request(`${path}/diagnosis/actions/confirm`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: (await read(started.caseId)).encounter.versionId },
    input: { expectedDraftVersion: (await saveDx.json()).data.draftVersion },
  }) })
  expect(confirmDx.status).toBe(200)
  const noMed = await runtime.app.request(`${path}/medication-conclusion/actions/confirm-no-medication`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: (await read(started.caseId)).encounter.versionId },
    input: { expectedDraftVersion: 0 },
  }) })
  expect(noMed.status).toBe(200)
  const completed = await runtime.app.request(`${path}/actions/complete`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: (await read(started.caseId)).encounter.versionId },
    input: {},
  }) })
  expect(completed.status).toBe(200)

  const byConfirmed = doctorCompletedCaseListSchema.parse(await (await runtime.app.request(
    '/api/his/v1/doctor/completed-cases?diagnosisCatalogItemId=diagnosis-fever',
    { headers: { cookie: doctorCookie } },
  )).json())
  expect(byConfirmed.items.map(item => item.caseId)).toContain(started.caseId)

  const byRefuted = doctorCompletedCaseListSchema.parse(await (await runtime.app.request(
    '/api/his/v1/doctor/completed-cases?diagnosisCatalogItemId=diagnosis-influenza',
    { headers: { cookie: doctorCookie } },
  )).json())
  expect(byRefuted.items.map(item => item.caseId)).not.toContain(started.caseId)

  // 同患者第二次挂号复诊时，上次已排除的流感不得渗入 priorFacts。
  const patientFhir = fhirResourceSchema.parse(await (await runtime.app.request(`/fhir/R5/Patient/${before.patient.id}`, { headers: { cookie: registrarCookie } })).json())
  const secondVisit = await runtime.app.request('/api/his/v1/registrations/actions/register', {
    method: 'POST',
    headers: commandHeaders(registrarCookie),
    body: JSON.stringify({
      expectedVersions: { [`Patient/${before.patient.id}`]: patientFhir.meta!.versionId },
      input: {
        departmentId: 'department-general-medicine',
        locationId: 'location-outpatient',
        patientId: before.patient.id,
        visitDate: '2026-08-24',
        visitTypeId: 'visit-general',
      },
    }),
  })
  expect(secondVisit.status, await secondVisit.clone().text()).toBe(200)
  const secondRegistration = registrationResponseSchema.parse(await secondVisit.json()).data
  const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
  const secondTriage = await runtime.app.request(`/api/his/v1/encounters/${secondRegistration.encounterId}/actions/record-triage`, {
    method: 'POST',
    headers: commandHeaders(triageCookie),
    body: JSON.stringify({
      expectedVersions: {
        [`Encounter/${secondRegistration.encounterId}`]: '1',
        [`Task/${secondRegistration.queueTaskId}`]: '1',
      },
      input: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
        chiefComplaint: '复诊随访',
        oxygenSaturationPct: 98,
        pulseBpm: 80,
        respirationBpm: 18,
        temperatureC: 36.8,
      },
    }),
  })
  expect(secondTriage.status, await secondTriage.clone().text()).toBe(200)
  const secondQueue = doctorQueueSchema.parse(await (await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
    headers: { cookie: doctorCookie },
  })).json())
  const secondCaseId = secondQueue.items.find(item => item.encounterId === secondRegistration.encounterId)!.caseId
  const secondDetail = await read(secondCaseId)
  expect(secondDetail.priorFacts.some(fact => fact.display.includes('发热'))).toBe(true)
  expect(secondDetail.priorFacts.some(fact => fact.display.includes('流感'))).toBe(false)
})
