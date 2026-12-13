import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { clinicalCatalogSchema, confirmDiagnosisResponseSchema, doctorCaseDetailSchema, doctorCompletedCaseDetailSchema, doctorCompletedCaseListSchema, doctorQueueSchema, registrationResponseSchema } from '@clinmesh/contracts/his'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'
import { commandHeaders, createOutpatientWorkflowHarness, QueuePersonaProvider, signIn, startSyntheticPatientConsultation, StubSyntheaProvider } from './fixtures/outpatient-workflow-http-helpers.ts'
import { signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'

const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()
afterEach(cleanup)

it('保留三轮诊断状态与备注快照，工作诊断可记录但处方和完诊要求确诊主诊断', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-state-'))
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
  await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
  const path = `/api/his/v1/encounters/${started.encounterId}`
  const read = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctorCookie } })).json())
  const catalog = clinicalCatalogSchema.parse(await (await runtime.app.request('/api/his/v1/catalogs/clinical', { headers: { cookie: doctorCookie } })).json())
  const medication = catalog.medications.find(item => item.id === 'medication-acetaminophen')!
  const rxSaved = await runtime.app.request(`${path}/prescription/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: (await read()).encounter.versionId },
    input: { expectedDraftVersion: 0, items: [{ catalogItemId: medication.id, courseDays: 3,
      doseText: medication.defaultDoseText, frequencyCode: medication.defaultFrequencyCode, quantity: 1, routeCode: medication.defaultRouteCode }] },
  }) })
  expect(rxSaved.status).toBe(200)
  const confirm = async (status: 'provisional' | 'unconfirmed' | 'confirmed' | 'refuted', note: string) => {
    const before = await read()
    const versions = { [`Encounter/${started.encounterId}`]: before.encounter.versionId }
    const saved = await runtime.app.request(`${path}/diagnosis/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
      expectedVersions: versions, input: { expectedDraftVersion: before.diagnosis?.draftVersion ?? 0,
        entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary', verificationStatus: status, note },
          { catalogItemId: 'diagnosis-acute-upper-respiratory-infection', role: 'secondary', verificationStatus: 'refuted', note: '本轮排除上呼吸道感染。' }] },
    }) })
    expect(saved.status).toBe(200)
    return runtime.app.request(`${path}/diagnosis/actions/confirm`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
      expectedVersions: versions, input: { expectedDraftVersion: (await saved.json()).data.draftVersion },
    }) })
  }
  for (const [index, status] of (['provisional', 'unconfirmed', 'confirmed'] as const).entries()) {
    const response = await confirm(status, `第${index + 1}轮合成诊断备注。`)
    expect(response.status).toBe(200)
    const confirmation = confirmDiagnosisResponseSchema.parse(await response.json()).data.confirmation
    expect(confirmation.entries[0]?.verificationStatus).toBe(status)
    expect(confirmation.entries[1]?.verificationStatus).toBe('refuted')
    expect(confirmation.confirmedByDisplay).toBeTruthy()
    const detail = await read()
    expect(detail.diagnosis?.history).toHaveLength(index + 1)
    expect(detail.diagnosis?.history?.map(item => item.entries[0]?.note)).toEqual(Array.from({ length: index + 1 }, (_, n) => `第${n + 1}轮合成诊断备注。`))
    const issue = await runtime.app.request(`${path}/prescription/actions/issue`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
      expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }, input: { expectedDraftVersion: detail.medicationConclusion?.draftVersion ?? 0 },
    }) })
    if (status !== 'confirmed') {
      expect(issue.status).toBe(409)
      expect((await issue.json()).error.code).toBe('DIAGNOSIS_UNCONFIRMED')
      const complete = await runtime.app.request(`${path}/actions/complete`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }, input: {},
      }) })
      expect(complete.status).toBe(409)
    } else expect(issue.status).toBe(200)
  }
  const detail = await read()
  expect(detail.diagnosis?.history?.map(item => item.entries[0]?.verificationStatus)).toEqual(['provisional', 'unconfirmed', 'confirmed'])
  for (const [index, item] of detail.diagnosis!.history!.entries()) {
    const snapshot = await runtime.app.request(`/fhir/R5/Condition/${item.entries[0]!.conditionId}/_history/${item.entries[0]!.conditionVersion}`, { headers: { cookie: doctorCookie } })
    expect(snapshot.status).toBe(200)
    expect((await snapshot.json()).verificationStatus.coding[0].code).toBe(['provisional', 'unconfirmed', 'confirmed'][index])
  }
  const rejected = await confirm('refuted', '排除项不能作为主诊断。')
  expect(rejected.status).toBe(409)
  expect((await rejected.json()).error.code).toBe('DIAGNOSIS_PRIMARY_REQUIRED')
  expect((await read()).diagnosis?.history).toHaveLength(3)
  const beforeClear = await read()
  const cleared = await runtime.app.request(`${path}/diagnosis/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: beforeClear.encounter.versionId },
    input: { expectedDraftVersion: beforeClear.diagnosis!.draftVersion, entries: [] },
  }) })
  expect(cleared.status).toBe(200)
  const complete = await runtime.app.request(`${path}/actions/complete`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: beforeClear.encounter.versionId }, input: {},
  }) })
  expect(complete.status).toBe(200)
  const completed = doctorCompletedCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/completed-cases/${started.caseId}`, { headers: { cookie: doctorCookie } })).json())
  expect(completed.diagnosisHistory).toEqual(detail.diagnosis!.history)
  expect(completed.timeline.filter(item => item.kind === 'diagnosis-confirmed').map(item => item.reference)).toEqual(detail.diagnosis!.history!.map(item => `DiagnosisConfirmation/${item.id}`))
})

it('初步主诊断允许检验与无需用药记录，拒绝缺失状态并保留显式状态请求的幂等重放', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-working-'))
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
  await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
  const path = `/api/his/v1/encounters/${started.encounterId}`
  const read = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctorCookie } })).json())
  let detail = await read()
  const versions = { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }
  const saved = await runtime.app.request(`${path}/diagnosis/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: versions, input: { expectedDraftVersion: 0, entries: [{ catalogItemId: 'diagnosis-fever', role: 'primary', verificationStatus: 'provisional' }] },
  }) })
  expect(saved.status).toBe(200)
  const confirmation = await runtime.app.request(`${path}/diagnosis/actions/confirm`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({ expectedVersions: versions, input: { expectedDraftVersion: 1 } }) })
  expect(confirmation.status).toBe(200)
  detail = await read()
  const labDraft = await runtime.app.request(`${path}/laboratory-request/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }, input: { expectedDraftVersion: 0, catalogItemId: 'lab-cbc', indicationCode: 'fever' },
  }) })
  expect(labDraft.status).toBe(200)
  const lab = await runtime.app.request(`${path}/laboratory-request/actions/issue`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }, input: { expectedDraftVersion: 1 },
  }) })
  expect(lab.status).toBe(200)
  detail = await read()
  const none = await runtime.app.request(`${path}/medication-conclusion/actions/confirm-no-medication`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }, input: { expectedDraftVersion: 0 },
  }) })
  expect(none.status).toBe(200)
  detail = await read()
  const missingStatus = await runtime.app.request(`${path}/diagnosis/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }, input: { expectedDraftVersion: detail.diagnosis!.draftVersion, entries: [{ catalogItemId: 'diagnosis-fever', role: 'primary' }] },
  }) })
  expect(missingStatus.status).toBe(400)
  expect((await read()).diagnosis?.history).toHaveLength(1)
  const savedConfirmed = await runtime.app.request(`${path}/diagnosis/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }, input: { expectedDraftVersion: detail.diagnosis!.draftVersion, entries: [{ catalogItemId: 'diagnosis-fever', role: 'primary', verificationStatus: 'confirmed' }] },
  }) })
  expect(savedConfirmed.status).toBe(200)
  const key = randomUUID()
  const payload = { expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }, input: { expectedDraftVersion: (await savedConfirmed.json()).data.draftVersion } }
  const confirmed = await runtime.app.request(`${path}/diagnosis/actions/confirm`, { method: 'POST', headers: commandHeaders(doctorCookie, key), body: JSON.stringify(payload) })
  expect(confirmed.status).toBe(200)
  const confirmedResponse = confirmDiagnosisResponseSchema.parse(await confirmed.json())
  expect(confirmedResponse.data.confirmation.entries[0]?.verificationStatus).toBe('confirmed')
  const replay = await runtime.app.request(`${path}/diagnosis/actions/confirm`, { method: 'POST', headers: commandHeaders(doctorCookie, key), body: JSON.stringify(payload) })
  expect(replay.status).toBe(200)
  expect(confirmDiagnosisResponseSchema.parse(await replay.json()).data).toEqual(confirmedResponse.data)
  expect((await read()).diagnosis?.history).toHaveLength(2)
})

it.each(['provisional', 'refuted'] as const)('处方适应症不采用%s次诊断，建议确认路径保留状态', async verificationStatus => {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-indication-'))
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
  await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
  const read = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctorCookie } })).json())
  const before = await read()
  const recorded = await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}/recommendations/diagnosis/actions/confirm`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: { [`Encounter/${started.encounterId}`]: before.encounter.versionId }, input: { expectedDraftVersion: 0, selections: [
      { kind: 'diagnosis', source: 'manual', catalogItemId: 'diagnosis-fever', role: 'primary', verificationStatus: 'confirmed' },
      { kind: 'diagnosis', source: 'manual', catalogItemId: 'diagnosis-influenza', role: 'secondary', verificationStatus },
    ] },
  }) })
  expect(recorded.status).toBe(200)
  const detail = await read()
  expect(detail.diagnosis?.confirmation?.entries[1]?.verificationStatus).toBe(verificationStatus)
  const path = `/api/his/v1/encounters/${started.encounterId}`
  const versions = { [`Encounter/${started.encounterId}`]: detail.encounter.versionId }
  const saved = await runtime.app.request(`${path}/prescription/draft`, { method: 'PUT', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: versions, input: { expectedDraftVersion: 0, items: [{ catalogItemId: 'medication-oseltamivir', courseDays: 5,
      doseText: '75 mg', frequencyCode: 'BID', quantity: 1, routeCode: 'PO' }] },
  }) })
  expect(saved.status).toBe(200)
  const issued = await runtime.app.request(`${path}/prescription/actions/issue`, { method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
    expectedVersions: versions, input: { expectedDraftVersion: 1 },
  }) })
  expect(issued.status).toBe(409)
  expect((await issued.json()).error.reason).toBe('PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED')
  expect((await read()).medicationConclusion?.prescription).toBeUndefined()
})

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
  const patientFhir = await (await runtime.app.request(`/fhir/R5/Patient/${before.patient.id}`, { headers: { cookie: registrarCookie } })).json() as { meta: { versionId: string } }
  const secondVisit = await runtime.app.request('/api/his/v1/registrations/actions/register', {
    method: 'POST',
    headers: commandHeaders(registrarCookie),
    body: JSON.stringify({
      expectedVersions: { [`Patient/${before.patient.id}`]: patientFhir.meta.versionId },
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
