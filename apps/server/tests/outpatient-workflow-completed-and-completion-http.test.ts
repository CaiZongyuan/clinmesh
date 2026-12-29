import { openReport, resolveReportDraft } from './fixtures/visit-reports.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  sendConsultationMessageResponseSchema,
  billingQueueSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentRevisionResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  clinicalSignPreviewResponseSchema,
  confirmDiagnosisResponseSchema,
  confirmNoMedicationResponseSchema,
  correctLaboratoryReportResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCompletedCaseDetailSchema,
  doctorCompletedCaseListSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  issueLaboratoryRequestResponseSchema,
  laboratoryRequestActionResponseSchema,
  laboratoryRequestDraftResponseSchema,
  patientSearchSchema,
  pharmacyQueueSchema,
  prescriptionDraftResponseSchema,
  registrationQueueSchema,
  scenarioStateSchema,
  sessionContextSchema,
  triageQueueSchema,
} from '@clinmesh/contracts/his'
import {
  clinicalPromptCardSchema,
  clinicalPromptDismissResponseSchema,
} from '@clinmesh/contracts/clinical-prompt-cards'
import {
  afterEach,
  describe,
  expect,
  it,
} from 'vitest'
import { AuditQuery } from '../src/kernel/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import {
  structuredClinicalDocument,
  revisedStructuredClinicalDocument,
  signIn,
  commandHeaders,
  expectCommandAuditOutcomes,
  useLegacyMedicationCatalog,
  QueuePersonaProvider,
  StubSyntheaProvider,
  startSyntheticPatientConsultation,
  createCompletionReadyConsultation,
  dispatchAfterQualityChecks,
  payIndependentLaboratoryRequest,
  selectAdditionalDoctorRole,
  createTriagedCase,
  createRevisitDraftCase,
  createSignedCase,
  createPaidMedicationCase,
  completionBlockerCases,
  createOutpatientWorkflowHarness,
} from './fixtures/outpatient-workflow-http-helpers.ts'

describe('outpatient workflow HTTP contract: completed cases and encounter completion', () => {
  const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()

  afterEach(cleanup)

  it('keeps doctor queue pagination and case details readable when an active case has no triage record', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-doctor-queue-filter-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    const testCase = await createTriagedCase(runtime, password)
    const registrations = registrationQueueSchema.parse(await (await runtime.app.request('/api/his/v1/registrations', {
      headers: { cookie: testCase.registrarCookie },
    })).json())
    const registrationNumber = registrations.items.find(item => item.caseId === testCase.caseId)!.registrationNumber
    const triageQueue = triageQueueSchema.parse(await (await runtime.app.request('/api/his/v1/triage/queue?status=completed', {
      headers: { cookie: await signIn(runtime, 'triage@demo.clinmesh.local', password) },
    })).json())
    expect(triageQueue.items.find(item => item.caseId === testCase.caseId)?.registrationNumber).toBe(registrationNumber)
    for (const number of [registrationNumber, 'CM-OP-20260824-0042']) {
      // Install a historical-format search fixture without exercising issuance.
      runtime.database.driver.prepare('UPDATE registration SET registration_number = ? WHERE registration_id = ?')
        .run(number, testCase.registration.registrationId)
      const found = patientSearchSchema.parse(await (await runtime.app.request(`/api/his/v1/patients?query=${encodeURIComponent(number)}`, {
        headers: { cookie: testCase.registrarCookie },
      })).json())
      expect(found.items.map(item => item.id)).toEqual([testCase.patient.id])
    }
    runtime.database.driver.prepare('UPDATE registration SET registration_number = ? WHERE registration_id = ?')
      .run(registrationNumber, testCase.registration.registrationId)
    const readQueue = async (query: string) => doctorQueueSchema.parse(await (
      await runtime.app.request(`/api/his/v1/doctor/queue?${query}`, {
        headers: { cookie: testCase.doctorCookie },
      })
    ).json())
    expect(await readQueue('view=active&pageSize=1')).toMatchObject({ total: 0, items: [] })
    expect(await readQueue('view=waiting&pageSize=1')).toMatchObject({
      total: 1, items: [{ caseId: testCase.caseId, status: 'awaiting-doctor' }],
    })
    expect(await readQueue('view=waiting&pageSize=1&page=2')).toMatchObject({ total: 1, items: [] })
    const started = await runtime.app.request(
      `/api/his/v1/encounters/${testCase.registration.encounterId}/actions/start-first-visit`,
      {
        method: 'POST', headers: commandHeaders(testCase.doctorCookie),
        body: JSON.stringify({ expectedVersions: {
          [`Encounter/${testCase.registration.encounterId}`]: '2',
          [`Task/${testCase.triage.doctorTaskId}`]: '1',
        }, input: {} }),
      },
    )
    expect(started.status).toBe(200)
    const waitingQueue = await readQueue('view=waiting')
    expect(waitingQueue).toMatchObject({ total: 0, items: [] })
    const activeQueue = await readQueue('view=active')
    expect(activeQueue).toMatchObject({
      total: 1, items: [{ caseId: testCase.caseId, registrationNumber, status: 'first-visit' }],
    })
    const defaultQueue = await readQueue('')
    expect(defaultQueue.total).toBe(waitingQueue.total + activeQueue.total)
    expect(defaultQueue.items.map(item => item.caseId).sort())
      .toEqual([...waitingQueue.items, ...activeQueue.items].map(item => item.caseId).sort())
    expect((await runtime.app.request('/api/his/v1/doctor/queue?view=unknown', {
      headers: { cookie: testCase.doctorCookie },
    })).status).toBe(400)
    const normalCase = await createTriagedCase(runtime, password)
    // Persisted legacy cases can predate the mandatory triage handoff.
    runtime.database.driver.prepare('DELETE FROM triage_record WHERE case_id = ?').run(testCase.caseId)
    const mixedResponse = await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
      headers: { cookie: testCase.doctorCookie },
    })
    expect(mixedResponse.status).toBe(200)
    const mixedQueue = doctorQueueSchema.parse(await mixedResponse.json())
    expect(mixedQueue.total).toBe(2)
    expect(mixedQueue.items.find(item => item.caseId === testCase.caseId)).toMatchObject({ presentation: null })
    expect(mixedQueue.items.find(item => item.caseId === normalCase.caseId)?.presentation?.chiefComplaint).toBe('发热伴咽痛两天')
    const pages = await Promise.all([readQueue('pageSize=1&page=1'), readQueue('pageSize=1&page=2')])
    expect(pages.map(page => page.total)).toEqual([2, 2])
    expect(new Set(pages.flatMap(page => page.items.map(item => item.caseId))).size).toBe(2)
    const detailResponse = await runtime.app.request(`/api/his/v1/doctor/cases/${testCase.caseId}`, {
      headers: { cookie: testCase.doctorCookie },
    })
    expect(detailResponse.status).toBe(200)
    const detail = doctorCaseDetailSchema.parse(await detailResponse.json())
    expect(detail.registrationNumber).toBe(registrationNumber)
    expect(detail.registrationNumber).not.toBe(detail.patient.identifier)
    expect(detail.presentation).toBeNull()
    expect(detail.triage).toBeUndefined()
    runtime.database.driver.prepare('UPDATE registration SET registration_number = ? WHERE registration_id = ?')
      .run('', testCase.registration.registrationId)
    for (const path of ['/api/his/v1/doctor/queue?view=active', `/api/his/v1/doctor/cases/${testCase.caseId}`]) {
      const corruptResponse = await runtime.app.request(path, { headers: { cookie: testCase.doctorCookie } })
      expect(corruptResponse.ok).toBe(false)
      apiErrorSchema.parse(await corruptResponse.json())
    }
    // Some historical active cases have no corresponding Registration fact.
    runtime.database.driver.prepare('DELETE FROM registration WHERE registration_id = ?').run(testCase.registration.registrationId)
    expect((await readQueue('view=active')).items.find(item => item.caseId === testCase.caseId)?.registrationNumber).toBeNull()
    const legacyResponse = await runtime.app.request(`/api/his/v1/doctor/cases/${testCase.caseId}`, {
      headers: { cookie: testCase.doctorCookie },
    })
    expect(doctorCaseDetailSchema.parse(await legacyResponse.json()).registrationNumber).toBeNull()
  })

  it.each(['legacy-preview', 'legacy-commit', 'structured'] as const)('preserves %s signing for a model-disabled unregistered case with only a raw public report', async path => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-raw-report-signing-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({ authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters', cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'), demoPassword: password, migrationMode: 'apply', trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    const testCase = await createRevisitDraftCase(runtime, password)
    const encounterId = testCase.registration.encounterId
    const read = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${testCase.caseId}`,
      { headers: { cookie: testCase.doctorCookie } })).json())
    expect((await read()).consultation).toBeUndefined()
    const expectedVersions = { [`Encounter/${encounterId}`]: '6', [`Condition/${testCase.draft.conditionId}`]: '1',
      [`Task/${testCase.report.taskId}`]: '2', ...Object.fromEntries(testCase.draft.medicationRequestIds.map(id => [`MedicationRequest/${id}`, '1'])) }
    const request = (suffix: string, input: object, method: 'POST' | 'PUT' = 'POST') => runtime.app.request(`/api/his/v1/encounters/${encounterId}/${suffix}`,
      { method, headers: commandHeaders(testCase.doctorCookie), body: JSON.stringify({ expectedVersions, input }) })
    if (path !== 'structured') {
      const response = await request('actions/preview-sign', { expectedDraftVersions: { documentDraft: 1, prescription: 1, revisitDraft: 1 } })
      expect(response.status).toBe(200)
      const preview = clinicalSignPreviewResponseSchema.parse(await response.json()).data
      if (path === 'legacy-commit') expect((await request('actions/sign-and-complete', { previewId: preview.previewId, commitToken: preview.commitToken })).status).toBe(200)
    } else {
      expect((await request('clinical-document/draft', { expectedDraftVersion: 0, document: structuredClinicalDocument }, 'PUT')).status).toBe(200)
      const response = await request('clinical-document/actions/preview-sign', { expectedDraftVersion: 1 })
      expect(response.status).toBe(200)
      const preview = clinicalDocumentSignPreviewResponseSchema.parse(await response.json()).data
      expect(preview).not.toHaveProperty('consultationReview')
      expect((await request('clinical-document/actions/sign', { previewId: preview.previewId, commitToken: preview.commitToken })).status).toBe(200)
    }
  })

  it('returns formal facts from a completed sign-and-complete case', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-legacy-facts-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    useLegacyMedicationCatalog(runtime)
    const testCase = await createSignedCase(runtime, password)

    const response = await runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${testCase.caseId}`,
      { headers: { cookie: testCase.doctorCookie } },
    )

    const responseBody: unknown = await response.json()
    expect(response.status, JSON.stringify(responseBody)).toBe(200)
    const detail = doctorCompletedCaseDetailSchema.parse(responseBody)
    expect(detail.clinicalDocuments).toEqual([
      expect.objectContaining({
        compositionId: testCase.signed.compositionId,
        content: {
          assessment: '甲型流感，生命体征稳定。',
          plan: '口服抗病毒药物，对症处理，必要时复诊。',
        },
        correctionSupported: false,
      }),
    ])
    expect(detail.diagnosis?.entries).toEqual([
      expect.objectContaining({
        code: 'J10.1',
        conditionId: testCase.draft.conditionId,
        role: 'primary',
      }),
    ])
    expect(detail.laboratoryRequests).toEqual([
      expect.objectContaining({
        correctionSupported: false,
        report: expect.objectContaining({
          diagnosticReportId: testCase.report.diagnosticReportId,
          results: expect.arrayContaining([
            expect.objectContaining({ code: '80382-5', value: true }),
            expect.objectContaining({ code: '6690-2', value: 6.8 }),
          ]),
        }),
        serviceRequestId: testCase.order.serviceRequestId,
      }),
    ])
    expect(detail.medicationConclusion?.prescriptions?.[0]).toEqual(expect.objectContaining({
      id: testCase.draft.prescriptionId,
      items: [expect.objectContaining({
        medicationRequestId: testCase.draft.medicationRequestIds[0],
      })],
      withdrawalSupported: false,
    }))
    expect(detail.timeline.map(event => event.reference)).toEqual(expect.arrayContaining([
      `ServiceRequest/${testCase.order.serviceRequestId}`,
      `DiagnosticReport/${testCase.report.diagnosticReportId}`,
      `Condition/${testCase.draft.conditionId}`,
      `Composition/${testCase.signed.compositionId}`,
      `Prescription/${testCase.draft.prescriptionId}`,
      `Encounter/${testCase.registration.encounterId}`,
    ]))

    const filteredResponse = await runtime.app.request(
      '/api/his/v1/doctor/completed-cases?diagnosisCatalogItemId=diagnosis-influenza&pageSize=20',
      { headers: { cookie: testCase.doctorCookie } },
    )

    expect(filteredResponse.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await filteredResponse.json())).toMatchObject({
      items: [{
        caseId: testCase.caseId,
        primaryDiagnosis: {
          catalogItemId: 'diagnosis-influenza',
          code: 'J10.1',
        },
      }],
      total: 1,
    })
  })

  it('rejects a malformed completed-case logical ID at the HTTP boundary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-invalid-id-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    const response = await runtime.app.request(
      '/api/his/v1/doctor/completed-cases/invalid%20case',
      { headers: { cookie: doctorCookie } },
    )

    expect(response.status).toBe(400)
    expect(apiErrorSchema.parse(await response.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'INVALID_INPUT',
        message: 'The request is invalid',
      },
    })
  })

  it('lists a completed Encounter only for its responsible doctor', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-library-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const { doctorCookie, encounterVersion, started } = await createCompletionReadyConsultation(
      runtime,
      password,
    )
    const completedCaseLibrary = (cookie: string) => runtime.app.request(
      '/api/his/v1/doctor/completed-cases?pageSize=20',
      { headers: { cookie } },
    )

    const beforeCompletion = await completedCaseLibrary(doctorCookie)
    expect(beforeCompletion.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await beforeCompletion.json())).toEqual({
      items: [],
      page: 1,
      pageSize: 20,
      total: 0,
    })

    const completionResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: {},
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    const completion = encounterCompletionResponseSchema.parse(await completionResponse.json())

    const responsibleDoctorLibrary = await completedCaseLibrary(doctorCookie)
    expect(responsibleDoctorLibrary.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(
      await responsibleDoctorLibrary.json(),
    )).toMatchObject({
      items: [{
        caseId: started.caseId,
        completedAt: completion.data.completedAt,
        encounterId: started.encounterId,
        encounterVersion: completion.data.encounterVersion,
        patient: { id: started.patientId },
        primaryDiagnosis: {
          catalogItemId: 'diagnosis-influenza',
          code: 'J10.1',
          role: 'primary',
        },
      }],
      page: 1,
      pageSize: 20,
      total: 1,
    })

    const administratorCookie = await selectAdditionalDoctorRole(runtime, password)

    const otherDoctorLibrary = await completedCaseLibrary(administratorCookie)
    expect(otherDoctorLibrary.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await otherDoctorLibrary.json())).toEqual({
      items: [],
      page: 1,
      pageSize: 20,
      total: 0,
    })
  })

  it('filters completed cases by the controlled Patient logical ID', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-patient-filter-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const complete = async (candidate: Awaited<ReturnType<typeof createCompletionReadyConsultation>>) => {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
        {
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
            },
            input: {},
          }),
          headers: commandHeaders(candidate.doctorCookie),
          method: 'POST',
        },
      )
      expect(response.status).toBe(200)
      encounterCompletionResponseSchema.parse(await response.json())
    }
    const first = await createCompletionReadyConsultation(runtime, password)
    await complete(first)
    runtime.database.driver.prepare(`
      UPDATE scenario_epoch_state SET virtual_time = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
    `).run('2026-08-24T10:00:00+08:00')
    const second = await createCompletionReadyConsultation(runtime, password)
    await complete(second)

    const response = await runtime.app.request(
      `/api/his/v1/doctor/completed-cases?patientId=${second.started.patientId}&pageSize=20`,
      { headers: { cookie: second.doctorCookie } },
    )
    if (process.env.CLINMESH_DEBUG_LIST === '1') {
      console.log('LIST_BODY', await response.clone().json())
      const rows = runtime.database.driver.prepare("SELECT case_id, status FROM outpatient_case").all()
      console.log('CASES', JSON.stringify(rows))
      const resp = runtime.database.driver.prepare("SELECT case_id, practitioner_role_id FROM outpatient_case_responsibility").all()
      console.log('RESP', JSON.stringify(resp))
    }

    expect(response.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await response.json())).toMatchObject({
      items: [{
        caseId: second.started.caseId,
        patient: {
          id: second.started.patientId,
          name: '演练患者2',
        },
      }],
      page: 1,
      pageSize: 20,
      total: 1,
    })

  })

  it('filters completed cases by an inclusive completion business-date range', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-date-filter-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const complete = async (candidate: Awaited<ReturnType<typeof createCompletionReadyConsultation>>) => {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
        {
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
            },
            input: {},
          }),
          headers: commandHeaders(candidate.doctorCookie),
          method: 'POST',
        },
      )
      return encounterCompletionResponseSchema.parse(await response.json())
    }
    const first = await createCompletionReadyConsultation(runtime, password)
    await complete(first)
    runtime.database.driver.prepare(`
      UPDATE scenario_epoch_state SET virtual_time = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
    `).run('2026-08-25T08:30:00+08:00')
    const second = await createCompletionReadyConsultation(runtime, password)
    const secondCompletion = await complete(second)

    const response = await runtime.app.request(
      '/api/his/v1/doctor/completed-cases?completedFrom=2026-08-25&completedTo=2026-08-25&pageSize=20',
      { headers: { cookie: second.doctorCookie } },
    )

    expect(response.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await response.json())).toMatchObject({
      items: [{
        caseId: second.started.caseId,
        completedAt: secondCompletion.data.completedAt,
      }],
      page: 1,
      pageSize: 20,
      total: 1,
    })
  })

  it('filters completed cases by a controlled diagnosis catalog item', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-diagnosis-filter-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const complete = async (candidate: Awaited<ReturnType<typeof createCompletionReadyConsultation>>) => {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
        {
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
            },
            input: {},
          }),
          headers: commandHeaders(candidate.doctorCookie),
          method: 'POST',
        },
      )
      expect(response.status).toBe(200)
      encounterCompletionResponseSchema.parse(await response.json())
    }
    const influenza = await createCompletionReadyConsultation(runtime, password)
    await complete(influenza)
    const upperRespiratoryInfection = await createCompletionReadyConsultation(runtime, password, {
      diagnosisCatalogItemId: 'diagnosis-acute-upper-respiratory-infection',
    })
    await complete(upperRespiratoryInfection)

    const response = await runtime.app.request(
      '/api/his/v1/doctor/completed-cases?diagnosisCatalogItemId=diagnosis-acute-upper-respiratory-infection&pageSize=20',
      { headers: { cookie: upperRespiratoryInfection.doctorCookie } },
    )

    expect(response.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await response.json())).toMatchObject({
      items: [{
        caseId: upperRespiratoryInfection.started.caseId,
        primaryDiagnosis: {
          catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
          code: 'J06.9',
        },
      }],
      page: 1,
      pageSize: 20,
      total: 1,
    })

    const referenceIdResponse = await runtime.app.request(
      '/api/his/v1/doctor/completed-cases?diagnosisCatalogItemId=diagnosis%3Ahypertension&pageSize=20',
      { headers: { cookie: upperRespiratoryInfection.doctorCookie } },
    )
    expect(referenceIdResponse.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await referenceIdResponse.json()))
      .toMatchObject({ items: [], total: 0 })
  })

  it('orders and paginates completed cases with a stable newest-first contract', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-order-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const complete = async (candidate: Awaited<ReturnType<typeof createCompletionReadyConsultation>>) => {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
        {
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
            },
            input: {},
          }),
          headers: commandHeaders(candidate.doctorCookie),
          method: 'POST',
        },
      )
      expect(response.status).toBe(200)
    }
    const oldest = await createCompletionReadyConsultation(runtime, password)
    await complete(oldest)
    runtime.database.driver.prepare(`
      UPDATE scenario_epoch_state SET virtual_time = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
    `).run('2026-08-24T10:00:00+08:00')
    const tiedFirst = await createCompletionReadyConsultation(runtime, password)
    await complete(tiedFirst)
    const tiedSecond = await createCompletionReadyConsultation(runtime, password)
    await complete(tiedSecond)
    const tiedCaseIds = [tiedFirst.started.caseId, tiedSecond.started.caseId].sort()

    const firstPageResponse = await runtime.app.request(
      '/api/his/v1/doctor/completed-cases?page=1&pageSize=2',
      { headers: { cookie: tiedSecond.doctorCookie } },
    )
    const secondPageResponse = await runtime.app.request(
      '/api/his/v1/doctor/completed-cases?page=2&pageSize=2',
      { headers: { cookie: tiedSecond.doctorCookie } },
    )

    expect(firstPageResponse.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await firstPageResponse.json())).toMatchObject({
      items: tiedCaseIds.map(caseId => ({ caseId, completedAt: '2026-08-24T10:00:00+08:00' })),
      page: 1,
      pageSize: 2,
      total: 3,
    })
    expect(secondPageResponse.status).toBe(200)
    expect(doctorCompletedCaseListSchema.parse(await secondPageResponse.json())).toMatchObject({
      items: [{ caseId: oldest.started.caseId, completedAt: '2026-08-24T09:00:00+08:00' }],
      page: 2,
      pageSize: 2,
      total: 3,
    })
  })

  it('protects completed case detail and revision with the responsible doctor assignment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-detail-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const candidate = await createCompletionReadyConsultation(runtime, password)
    const detail = (cookie: string) => runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${candidate.started.caseId}`,
      { headers: { cookie } },
    )

    const beforeCompletion = await detail(candidate.doctorCookie)
    expect(beforeCompletion.status).toBe(409)
    expect(apiErrorSchema.parse(await beforeCompletion.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })

    const completionResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: {},
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )
    const completion = encounterCompletionResponseSchema.parse(await completionResponse.json())

    const ownerResponse = await detail(candidate.doctorCookie)
    expect(ownerResponse.status).toBe(200)
    const ownerDetail = doctorCompletedCaseDetailSchema.parse(await ownerResponse.json())
    expect(ownerDetail).toMatchObject({
      caseId: candidate.started.caseId,
      clinicalDocuments: [{
        content: structuredClinicalDocument,
        correctionSupported: true,
        revisionNumber: 1,
      }],
      completedAt: completion.data.completedAt,
      encounter: {
        id: candidate.started.encounterId,
        status: 'completed',
        versionId: completion.data.encounterVersion,
      },
      patient: { id: candidate.started.patientId },
    })
    expect(ownerDetail).not.toHaveProperty('drafts')

    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)
    const otherDoctorResponse = await detail(otherDoctorCookie)
    expect(otherDoctorResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await otherDoctorResponse.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const signedDocument = ownerDetail.clinicalDocuments.at(-1)
    if (signedDocument === undefined) throw new Error('Completion test document was not signed')
    const unauthorizedRevisionResponse = await runtime.app.request(
      `/api/his/v1/clinical-documents/${signedDocument.compositionId}/actions/revise`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Composition/${signedDocument.compositionId}`]: '999',
            [`Encounter/${ownerDetail.encounter.id}`]: ownerDetail.encounter.versionId,
          },
          input: {
            document: structuredClinicalDocument,
            reason: '非责任医生不应提交此项更正。',
          },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(unauthorizedRevisionResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await unauthorizedRevisionResponse.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
    expectCommandAuditOutcomes(runtime, 'clinical-document.revise', ['failed'])

    const unchangedOwnerResponse = await detail(candidate.doctorCookie)
    expect(unchangedOwnerResponse.status).toBe(200)
    expect(doctorCompletedCaseDetailSchema.parse(
      await unchangedOwnerResponse.json(),
    ).clinicalDocuments).toHaveLength(1)
  })

  it('returns completed case facts from each clinical owner without drafts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-owner-facts-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const candidate = await createCompletionReadyConsultation(runtime, password, {
      laboratory: 'acknowledged',
      medication: 'prescription',
    })
    expect(runtime.database.driver.prepare(`
      UPDATE laboratory_request SET catalog_item_id = 'laboratory:white-cell-count'
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND case_id = ?
    `).run(candidate.started.caseId).changes).toBe(1)
    const consultationDetailBeforeAsk = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${candidate.started.caseId}`,
      { headers: { cookie: candidate.doctorCookie } },
    )).json())
    const consultationVersionBeforeAsk = consultationDetailBeforeAsk.consultation?.version
    if (consultationVersionBeforeAsk === undefined) throw new Error('Consultation was not available')
    const askWithVersion = async (consultationVersion: number) => runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/actions/ask-consultation-question`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
            [`Task/${candidate.started.queueTaskId}`]: candidate.started.taskVersion,
          },
          input: { expectedConsultationVersion: consultationVersion, message: '什么时候开始发热的？' },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )
    const questionResponse = await askWithVersion(consultationVersionBeforeAsk)
    const consultationRecord = sendConsultationMessageResponseSchema.parse(
      await questionResponse.json(),
    ).data.patientTurn
    const completionResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: {},
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )
    expect(completionResponse.status).toBe(200)
    encounterCompletionResponseSchema.parse(await completionResponse.json())

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${candidate.started.caseId}`,
      { headers: { cookie: candidate.doctorCookie } },
    )

    expect(detailResponse.status).toBe(200)
    const detail = doctorCompletedCaseDetailSchema.parse(await detailResponse.json())
    expect(detail).toMatchObject({
      consultation: {
        turns: [
          expect.objectContaining({ sequence: 1, source: 'persona-opening' }),
          expect.objectContaining({ sequence: 2, speaker: 'doctor' }),
          expect.objectContaining({ sequence: 3, source: 'patient-agent' }),
          expect.objectContaining({ sequence: 4, source: 'report-card' }),
          expect.objectContaining({ sequence: 5, speaker: 'doctor' }),
          expect.objectContaining({
            id: consultationRecord.id,
            messageText: consultationRecord.messageText,
            sequence: 6,
          }),
        ],
        version: 7,
      },
      diagnosis: {
        entries: [{
          catalogItemId: 'diagnosis-influenza',
          code: 'J10.1',
          role: 'primary',
        }],
      },
      laboratoryRequests: [{
        catalogItemId: 'laboratory:white-cell-count',
        correctionSupported: true,
        report: { acknowledgement: { id: expect.any(String) } },
        status: 'acknowledged',
      }],
      medicationConclusion: {
        prescriptions: [{
          items: [{ catalogItemId: 'medication-oseltamivir' }],
          status: 'signed',
        }],
      },
    })
    expect(JSON.stringify(detail)).not.toMatch(/"draft(?:Version)?"/)
  })

  it('preserves clinical version chains in a stable completed-case timeline', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-completed-case-timeline-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const candidate = await createCompletionReadyConsultation(runtime, password, {
      laboratory: 'acknowledged',
      medication: false,
    })
    const activeDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${candidate.started.caseId}`,
      { headers: { cookie: candidate.doctorCookie } },
    )
    const activeDetail = doctorCaseDetailSchema.parse(await activeDetailResponse.json())
    const originalDocument = activeDetail.clinicalDocument?.signed[0]
    const originalRequest = activeDetail.laboratoryRequests?.requests[0]
    const laboratoryDraftVersion = activeDetail.laboratoryRequests?.draftVersion
    if (
      originalDocument === undefined
      || originalRequest?.report === undefined
      || laboratoryDraftVersion === undefined
    ) {
      throw new Error('Completed-case timeline fixture is missing signed owner facts')
    }
    const setVirtualTime = (value: string) => runtime.database.driver.prepare(`
      UPDATE scenario_epoch_state SET virtual_time = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
    `).run(value)

    setVirtualTime('2026-08-24T09:00:00+08:00')
    const prescriptionDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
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
        headers: commandHeaders(candidate.doctorCookie),
        method: 'PUT',
      },
    )
    const prescriptionDraft = prescriptionDraftResponseSchema.parse(
      await prescriptionDraftResponse.json(),
    ).data

    setVirtualTime('2026-08-24T09:05:00+08:00')
    const prescriptionDraftDeletionResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: { expectedDraftVersion: prescriptionDraft.draftVersion },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'DELETE',
      },
    )
    const prescriptionDraftDeletion = prescriptionDraftResponseSchema.parse(
      await prescriptionDraftDeletionResponse.json(),
    )
    expect(prescriptionDraftDeletion.effects).toEqual([{
      kind: 'updated',
      reference: `PrescriptionDraft/${candidate.started.caseId}`,
      versionId: String(prescriptionDraftDeletion.data.draftVersion),
    }])

    setVirtualTime('2026-08-24T09:10:00+08:00')
    const noMedicationResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: { expectedDraftVersion: prescriptionDraftDeletion.data.draftVersion },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )
    confirmNoMedicationResponseSchema.parse(await noMedicationResponse.json())

    setVirtualTime('2026-08-24T09:15:00+08:00')
    const laboratoryDeletionDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: {
            catalogItemId: 'lab-crp',
            expectedDraftVersion: laboratoryDraftVersion,
            indicationCode: 'fever',
          },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'PUT',
      },
    )
    const laboratoryDeletionDraft = laboratoryRequestDraftResponseSchema.parse(
      await laboratoryDeletionDraftResponse.json(),
    ).data

    setVirtualTime('2026-08-24T09:20:00+08:00')
    const laboratoryDraftDeletionResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: { expectedDraftVersion: laboratoryDeletionDraft.draftVersion },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'DELETE',
      },
    )
    const laboratoryDraftDeletion = laboratoryRequestDraftResponseSchema.parse(
      await laboratoryDraftDeletionResponse.json(),
    )
    expect(laboratoryDraftDeletion.effects).toEqual([{
      kind: 'updated',
      reference: `LaboratoryRequestDraft/${candidate.started.caseId}`,
      versionId: String(laboratoryDraftDeletion.data.draftVersion),
    }])

    setVirtualTime('2026-08-24T09:30:00+08:00')
    const cancellationDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: {
            catalogItemId: 'lab-crp',
            expectedDraftVersion: laboratoryDraftDeletion.data.draftVersion,
            indicationCode: 'fever',
          },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'PUT',
      },
    )
    const cancellationDraft = laboratoryRequestDraftResponseSchema.parse(
      await cancellationDraftResponse.json(),
    ).data
    const cancellationIssueResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/laboratory-request/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: { expectedDraftVersion: cancellationDraft.draftVersion },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )
    const requestToCancel = issueLaboratoryRequestResponseSchema.parse(
      await cancellationIssueResponse.json(),
    ).data.request
    const cancellationResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${requestToCancel.id}/actions/cancel`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`ServiceRequest/${requestToCancel.serviceRequestId}`]
              : requestToCancel.serviceRequestVersion,
            [`Task/${requestToCancel.taskId}`]: requestToCancel.taskVersion,
          },
          input: {
            expectedRequestVersion: requestToCancel.version,
            reasonCode: 'no-longer-needed',
          },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )
    expect(cancellationResponse.status).toBe(200)
    laboratoryRequestActionResponseSchema.parse(await cancellationResponse.json())

    setVirtualTime('2026-08-24T10:00:00+08:00')
    const revisionResponse = await runtime.app.request(
      `/api/his/v1/clinical-documents/${originalDocument.compositionId}/actions/revise`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Composition/${originalDocument.compositionId}`]: originalDocument.compositionVersion,
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: {
            document: revisedStructuredClinicalDocument,
            reason: '复核检验结果后更正评估、处置和随访。',
          },
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )
    const revision = clinicalDocumentRevisionResponseSchema.parse(await revisionResponse.json()).data

    setVirtualTime('2026-08-24T11:00:00+08:00')
    const administratorCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const actingDoctorResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-outpatient-doctor' }),
      headers: {
        'content-type': 'application/json',
        cookie: administratorCookie,
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(actingDoctorResponse.status).toBe(200)
    expect(sessionContextSchema.parse(await actingDoctorResponse.json()).actor).toMatchObject({
      actorId: 'actor-administrator',
      roleCode: 'outpatient-doctor',
    })
    const correctionBody = JSON.stringify({
      expectedVersions: {
        [`DiagnosticReport/${originalRequest.report.diagnosticReportId}`]: originalRequest.report.diagnosticReportVersion,
      },
      input: {
        conclusion: '复核后白细胞计数位于参考范围内。',
        expectedRequestVersion: originalRequest.version,
        reason: '复核仪器原始数据后更正白细胞计数。',
        results: originalRequest.report.results.map(result => ({
          code: result.code,
          value: result.code === '6690-2' ? 9.4 : result.value,
        })),
      },
    })
    const correctionPath = `/api/his/v1/laboratory-requests/${originalRequest.id}/reports/${originalRequest.report.diagnosticReportId}/actions/correct`
    const deniedCorrectionResponse = await runtime.app.request(correctionPath, {
      body: correctionBody,
      headers: commandHeaders(administratorCookie),
      method: 'POST',
    })
    expect(deniedCorrectionResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await deniedCorrectionResponse.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const actingAdministratorResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-administrator' }),
      headers: {
        'content-type': 'application/json',
        cookie: administratorCookie,
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(actingAdministratorResponse.status).toBe(200)
    const correctionResponse = await runtime.app.request(correctionPath, {
      body: correctionBody,
      headers: commandHeaders(administratorCookie),
      method: 'POST',
    })
    expect(correctionResponse.status).toBe(200)
    const correction = correctLaboratoryReportResponseSchema.parse(
      await correctionResponse.json(),
    ).data

    setVirtualTime('2026-08-24T12:00:00+08:00')
    const correctedDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${candidate.started.caseId}`,
      { headers: { cookie: candidate.doctorCookie } },
    )
    const correctedRequest = doctorCaseDetailSchema.parse(
      await correctedDetailResponse.json(),
    ).laboratoryRequests?.requests[0]
    if (correctedRequest?.report === undefined) {
      throw new Error('Corrected laboratory report was not available for acknowledgement')
    }
    await openReport(runtime, candidate.doctorCookie, candidate.started.encounterId, correctedRequest.report)
    await resolveReportDraft(runtime, candidate.doctorCookie, candidate.started.caseId, 'discard')

    setVirtualTime('2026-08-24T13:00:00+08:00')
    const completionResponse = await runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: {},
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )
    expect(completionResponse.status).toBe(200)
    const receipt = encounterCompletionResponseSchema.parse(await completionResponse.json())
    const review = receipt.effects.find(effect => effect.reference.startsWith('ReportAcknowledgement/'))!
    expect(review).toBeDefined()

    // 生成失败后取消的申请仍保留执行错误，但归档详情不接收该字段。
    runtime.database.driver.prepare(
      'UPDATE laboratory_request SET generation_error_code = ?, generation_error_message = ? WHERE request_id = ?',
    ).run('INVESTIGATION_UNSUPPORTED', '合成检验无法生成报告', requestToCancel.id)
    const libraryDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${candidate.started.caseId}`,
      { headers: { cookie: candidate.doctorCookie } },
    )

    expect(libraryDetailResponse.status).toBe(200)
    const libraryDetail = doctorCompletedCaseDetailSchema.parse(await libraryDetailResponse.json())
    expect(libraryDetail.clinicalDocuments).toMatchObject([
      { compositionId: originalDocument.compositionId, revisionNumber: 1 },
      {
        compositionId: revision.compositionId,
        revisionNumber: 2,
        revisionOfCompositionId: originalDocument.compositionId,
      },
    ])
    expect(libraryDetail.laboratoryRequests.find(
      request => request.id === originalRequest.id,
    )).toMatchObject({
      previousReports: [{
        diagnosticReportId: originalRequest.report.diagnosticReportId,
        revisionNumber: 1,
      }],
      report: {
        acknowledgement: { id: review.reference.split('/')[1] },
        diagnosticReportId: correction.diagnosticReportId,
        revisionNumber: 2,
        revisionOfDiagnosticReportId: originalRequest.report.diagnosticReportId,
      },
    })
    expect(libraryDetail.laboratoryRequests.find(
      request => request.id === requestToCancel.id,
    )).toMatchObject({ id: requestToCancel.id, status: 'cancelled' })
    expect(libraryDetail.timeline).toContainEqual(expect.objectContaining({
      kind: 'prescription-draft-deleted',
      occurredAt: '2026-08-24T09:05:00+08:00',
      reference: expect.stringMatching(/^ActionTrace\//),
      relatedReferences: [`PrescriptionDraft/${candidate.started.caseId}`],
    }))
    expect(libraryDetail.timeline).toContainEqual(expect.objectContaining({
      kind: 'laboratory-request-draft-deleted',
      occurredAt: '2026-08-24T09:20:00+08:00',
      reference: expect.stringMatching(/^ActionTrace\//),
      relatedReferences: [`LaboratoryRequestDraft/${candidate.started.caseId}`],
    }))
    expect(libraryDetail.timeline).toContainEqual(expect.objectContaining({
      kind: 'laboratory-request-cancelled',
      occurredAt: '2026-08-24T09:30:00+08:00',
      reference: `LaboratoryRequest/${requestToCancel.id}`,
      relatedReferences: [
        `ServiceRequest/${requestToCancel.serviceRequestId}`,
        `Task/${requestToCancel.taskId}`,
      ],
    }))
    expect(libraryDetail.timeline.slice(-5)).toEqual([
      expect.objectContaining({
        kind: 'clinical-document-revised',
        occurredAt: '2026-08-24T10:00:00+08:00',
        reference: `Composition/${revision.compositionId}`,
      }),
      expect.objectContaining({
        kind: 'consultation-recorded',
        occurredAt: '2026-08-24T11:00:00+08:00',
        reference: expect.stringMatching(/^ConsultationTurn\//),
      }),
      expect.objectContaining({
        kind: 'laboratory-report-revised',
        occurredAt: '2026-08-24T11:00:00+08:00',
        reference: `DiagnosticReport/${correction.diagnosticReportId}`,
      }),
      expect.objectContaining({
        kind: 'encounter-completed',
        occurredAt: '2026-08-24T13:00:00+08:00',
        reference: `Encounter/${candidate.started.encounterId}`,
      }),
      expect.objectContaining({
        kind: 'laboratory-report-acknowledged',
        occurredAt: '2026-08-24T13:00:00+08:00',
        reference: review.reference,
      }),
    ])
  })

  it('previews every Encounter completion condition from formal owner facts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-encounter-completion-preview-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)

    const response = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )

    expect(response.status).toBe(200)
    expect(encounterCompletionPreviewSchema.parse(await response.json())).toEqual({
      canComplete: false,
      encounterId: started.encounterId,
      encounterVersion: started.encounterVersion,
      items: [
        {
          code: 'primary-diagnosis-confirmed',
          status: 'incomplete',
          statusText: '待确认主诊断',
          target: 'diagnosis',
        },
        {
          code: 'clinical-document-signed',
          status: 'incomplete',
          statusText: '待签署结构化病历',
          target: 'clinical-document',
        },
        {
          code: 'required-reports-acknowledged',
          status: 'complete',
          statusText: '必要报告已全部查看',
          target: 'laboratory',
        },
        {
          code: 'medication-conclusion-recorded',
          status: 'incomplete',
          statusText: '待记录用药结论',
          target: 'medication-conclusion',
        },
        {
          code: 'no-pending-drafts',
          status: 'complete',
          statusText: '无未处理临床草稿',
          target: 'clinical-document',
        },
        {
          code: 'disposition-complete',
          status: 'incomplete',
          statusText: '待完善处置',
          target: 'clinical-document',
        },
        {
          code: 'follow-up-complete',
          status: 'incomplete',
          statusText: '待完善随访安排',
          target: 'clinical-document',
        },
      ],
    })
  })

  it('checks Encounter completion authorization before resource versions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-encounter-completion-role-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const { started } = await startSyntheticPatientConsultation(runtime, password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)

    const response = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: '999' },
          input: {},
        }),
        headers: commandHeaders(cashierCookie),
        method: 'POST',
      },
    )

    expect(response.status).toBe(403)
    expect(apiErrorSchema.parse(await response.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'ROLE_NOT_ALLOWED',
        message: 'Operation encounter.complete is not available to Practitioner Role cashier',
      },
    })
  })

  it('binds the completion expected version to the target Encounter', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-encounter-completion-binding-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)

    const response = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { 'Encounter/another-encounter': '1' },
          input: {},
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect(response.status).toBe(409)
    expect(apiErrorSchema.parse(await response.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'WORKFLOW_CONFLICT',
        message: `Expected versions must contain only Encounter/${started.encounterId}`,
      },
    })
  })

  it('completes only the Encounter and replays the successful completion receipt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-encounter-completion-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const downstreamCase = await createPaidMedicationCase(runtime, password)
    expect(await runtime.dispatcher.dispatchOnce()).toMatchObject({
      kind: 'pharmacy.ready',
      status: 'completed',
    })
    const { doctorCookie, encounterVersion, started } = await createCompletionReadyConsultation(
      runtime,
      password,
      { laboratory: 'acknowledged', medication: 'prescription' },
    )
    const previewResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )
    expect(encounterCompletionPreviewSchema.parse(await previewResponse.json())).toMatchObject({
      canComplete: true,
      encounterVersion,
      items: expect.arrayContaining([
        expect.objectContaining({ code: 'required-reports-acknowledged', status: 'complete' }),
        expect.objectContaining({ code: 'medication-conclusion-recorded', status: 'complete' }),
        expect.objectContaining({ code: 'no-pending-drafts', status: 'complete' }),
      ]),
    })
    const caseBefore = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const taskBefore = fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/Task/${started.queueTaskId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const registrationBefore = runtime.database.driver.prepare(`
      SELECT * FROM registration
      WHERE workspace_id = ? AND epoch = ? AND registration_id = ?
    `).get('workspace-demo', 'epoch-1', started.registrationId)
    const chargeItemBefore = fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/ChargeItem/${downstreamCase.signed.chargeItemId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const billingBefore = billingQueueSchema.parse(await (await runtime.app.request(
      '/api/his/v1/billing/queue?category=medication&status=paid&pageSize=20',
      { headers: { cookie: downstreamCase.cashierCookie } },
    )).json())
    expect(billingBefore).toMatchObject({
      items: [{ caseId: downstreamCase.caseId, status: 'paid' }],
      total: 1,
    })
    const pharmacyBefore = pharmacyQueueSchema.parse(await (await runtime.app.request(
      '/api/his/v1/pharmacy/queue?status=pending&pageSize=20',
      { headers: { cookie: downstreamCase.pharmacistCookie } },
    )).json())
    expect(pharmacyBefore).toMatchObject({
      items: [{ caseId: downstreamCase.caseId, status: 'awaiting-dispense' }],
      total: 1,
    })
    const scenarioBefore = scenarioStateSchema.parse(await (await runtime.app.request(
      '/api/sim/v1/scenario-runs/current',
      { headers: { cookie: doctorCookie } },
    )).json())
    const idempotencyKey = randomUUID()
    const complete = () => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: {},
        }),
        headers: commandHeaders(doctorCookie, idempotencyKey),
        method: 'POST',
      },
    )

    const response = await complete()

    expect(response.status).toBe(200)
    const completed = encounterCompletionResponseSchema.parse(await response.json())
    expect(completed).toMatchObject({
      data: {
        completedAt: expect.any(String),
        encounterId: started.encounterId,
        encounterVersion: expect.stringMatching(/^\d+$/),
        status: 'completed',
      },
      effects: [{
        kind: 'updated',
        reference: `Encounter/${started.encounterId}`,
        versionId: expect.stringMatching(/^\d+$/),
      }, {
        kind: 'created',
        reference: expect.stringMatching(/^ReportAcknowledgement\//),
        versionId: '1',
      }],
    })
    const replay = await complete()
    expect(replay.status).toBe(200)
    expect(encounterCompletionResponseSchema.parse(await replay.json())).toEqual(completed)
    const encounter = fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/Encounter/${started.encounterId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(encounter).toMatchObject({
      actualPeriod: { end: completed.data.completedAt },
      meta: { versionId: completed.data.encounterVersion },
      status: 'completed',
    })
    expect(fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/Task/${started.queueTaskId}`,
      { headers: { cookie: doctorCookie } },
    )).json())).toEqual(taskBefore)
    expect(scenarioStateSchema.parse(await (await runtime.app.request(
      '/api/sim/v1/scenario-runs/current',
      { headers: { cookie: doctorCookie } },
    )).json())).toEqual(scenarioBefore)
    expect(doctorQueueSchema.parse(await (await runtime.app.request(
      '/api/his/v1/doctor/queue?pageSize=20',
      { headers: { cookie: doctorCookie } },
    )).json())).toMatchObject({ items: [], total: 0 })
    const caseAfter = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const { qualityControl: _activeQuality, ...clinicalBefore } = caseBefore
    const { requiresReportUpdate, ...documentBefore } = clinicalBefore.clinicalDocument!
    expect(requiresReportUpdate).toBe(true)
    expect(caseAfter.clinicalDocument?.requiresReportUpdate).toBeUndefined()
    expect(caseAfter.qualityControl).toBeUndefined()
    expect(caseAfter).toEqual({
      ...clinicalBefore,
      clinicalDocument: documentBefore,
      laboratoryRequests: {
        ...clinicalBefore.laboratoryRequests,
        requests: clinicalBefore.laboratoryRequests!.requests.map(request => ({
          ...request, version: request.version + 1, status: 'acknowledged',
          report: { ...request.report, acknowledgement: {
            id: completed.effects.find(effect => effect.kind === 'created')!.reference.split('/')[1],
            acknowledgedAt: completed.data.completedAt, acknowledgedBy: 'practitioner-outpatient-doctor',
          } },
        })),
      },
      careTeamAccess: {
        canClaim: false,
        canWrite: false,
        handoffReadonly: false,
      },
      encounter: {
        ...caseBefore.encounter,
        status: 'completed',
        versionId: completed.data.encounterVersion,
      },
    })
    expect(runtime.database.driver.prepare(`
      SELECT * FROM registration
      WHERE workspace_id = ? AND epoch = ? AND registration_id = ?
    `).get('workspace-demo', 'epoch-1', started.registrationId)).toEqual(registrationBefore)
    expect(pharmacyQueueSchema.parse(await (await runtime.app.request(
      '/api/his/v1/pharmacy/queue?status=pending&pageSize=20',
      { headers: { cookie: downstreamCase.pharmacistCookie } },
    )).json())).toEqual(pharmacyBefore)
    expect(billingQueueSchema.parse(await (await runtime.app.request(
      '/api/his/v1/billing/queue?category=medication&status=paid&pageSize=20',
      { headers: { cookie: downstreamCase.cashierCookie } },
    )).json())).toEqual(billingBefore)
    expect(fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/ChargeItem/${downstreamCase.signed.chargeItemId}`,
      { headers: { cookie: doctorCookie } },
    )).json())).toEqual(chargeItemBefore)
    expect(fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/AuditEvent/${completed.auditId}`,
      { headers: { cookie: doctorCookie } },
    )).json())).toMatchObject({
      code: { coding: [expect.objectContaining({ code: 'encounter.complete' })] },
      outcome: { code: expect.objectContaining({ code: '0' }) },
    })
  })

  it.each(completionBlockerCases)(
    'atomically rejects Encounter completion when $name',
    async (testCase) => {
      const directory = await mkdtemp(join(tmpdir(), 'clinmesh-encounter-completion-blocker-http-'))
      temporaryDirectories.push(directory)
      const password = `Test-${randomUUID()}-Aa1!`
      const runtime = await createClinMeshRuntime({
        authBaseUrl: 'http://localhost',
        authSecret: 'test-auth-secret-with-at-least-32-characters',
        cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
        databasePath: join(directory, 'clinmesh.sqlite'),
        demoPassword: password,
        migrationMode: 'apply',
        trustedOrigins: ['http://localhost'],
        chatCompletionsProvider: new QueuePersonaProvider(),
        consultationModel: 'fake-consultation-model',
        patientPersonaModel: 'fake-persona-model',
        syntheaProvider: new StubSyntheaProvider(),
      })
      runtimes.push(runtime)
      const candidate = await createCompletionReadyConsultation(
        runtime,
        password,
        testCase.options,
      )
      const encounterBefore = fhirResourceSchema.parse(await (await runtime.app.request(
        `/fhir/R5/Encounter/${candidate.started.encounterId}`,
        { headers: { cookie: candidate.doctorCookie } },
      )).json())
      const preview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${candidate.started.encounterId}/completion`,
        { headers: { cookie: candidate.doctorCookie } },
      )).json())
      expect(preview.canComplete).toBe(false)
      expect(preview.items.filter(item => item.status === 'incomplete').map(item => item.code)).toEqual(
        testCase.expectedCodes,
      )
      if (testCase.expectedPendingDraftTarget !== undefined) {
        expect(preview.items.find(item => item.code === 'no-pending-drafts')?.target).toBe(
          testCase.expectedPendingDraftTarget,
        )
      }

      const response = await runtime.app.request(
        `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
        {
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
            },
            input: {},
          }),
          headers: commandHeaders(candidate.doctorCookie),
          method: 'POST',
        },
      )

      expect(response.status).toBe(409)
      expect(apiErrorSchema.parse(await response.json())).toEqual({
        error: {
          correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
          code: 'ENCOUNTER_COMPLETION_BLOCKED',
          message: `完诊条件未满足：${testCase.expectedStatusTexts.join('；')}`,
        },
      })
      expect(fhirResourceSchema.parse(await (await runtime.app.request(
        `/fhir/R5/Encounter/${candidate.started.encounterId}`,
        { headers: { cookie: candidate.doctorCookie } },
      )).json())).toEqual(encounterBefore)
      expect(doctorQueueSchema.parse(await (await runtime.app.request(
        '/api/his/v1/doctor/queue?pageSize=20',
        { headers: { cookie: candidate.doctorCookie } },
      )).json())).toMatchObject({ total: 1 })
      expect(new AuditQuery(runtime.database).list({
        epoch: 'epoch-1',
        workspaceId: 'workspace-demo',
      })).toEqual(expect.arrayContaining([
        expect.objectContaining({ operation: 'encounter.complete', outcome: 'failed' }),
      ]))
    },
  )

  it('allows only one completion command for the same expected Encounter version', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-encounter-completion-cas-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const candidate = await createCompletionReadyConsultation(runtime, password)
    const complete = () => runtime.app.request(
      `/api/his/v1/encounters/${candidate.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${candidate.started.encounterId}`]: candidate.encounterVersion,
          },
          input: {},
        }),
        headers: commandHeaders(candidate.doctorCookie),
        method: 'POST',
      },
    )

    const responses = await Promise.all([complete(), complete()])

    expect(responses.map(response => response.status).toSorted()).toEqual([200, 409])
    const successful = responses.find(response => response.status === 200)
    const rejected = responses.find(response => response.status === 409)
    if (successful === undefined || rejected === undefined) {
      throw new Error('Encounter completion race did not produce one winner')
    }
    expect(encounterCompletionResponseSchema.parse(await successful.json())).toMatchObject({
      data: { status: 'completed' },
    })
    expect(apiErrorSchema.parse(await rejected.json())).toMatchObject({
      error: { code: 'EXPECTED_VERSION_CONFLICT' },
    })
    expect(fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/Encounter/${candidate.started.encounterId}`,
      { headers: { cookie: candidate.doctorCookie } },
    )).json())).toMatchObject({ status: 'completed' })
    expect(new AuditQuery(runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    }).filter(event => event.operation === 'encounter.complete').map(event => event.outcome).toSorted()).toEqual([
      'failed',
      'success',
    ])
  })

  it('supports mild-observation completion for provisional/unconfirmed diagnoses, canConfirmNoMedication preview flag, and normal acknowledged screening labs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-mild-observation-completion-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)

    const signNoteAndDiagnosis = async (input: {
      catalogItemId: string
      document?: typeof structuredClinicalDocument
      verificationStatus: 'provisional' | 'unconfirmed'
    }) => {
      const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
      let encounterVersion = started.encounterVersion
      const docDraft = clinicalDocumentDraftResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: { document: input.document ?? structuredClinicalDocument, expectedDraftVersion: 0 },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'PUT',
        },
      )).json()).data
      const docPreview = clinicalDocumentSignPreviewResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/preview-sign`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: { expectedDraftVersion: docDraft.draftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )).json()).data
      clinicalDocumentSignResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/sign`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: { commitToken: docPreview.commitToken, previewId: docPreview.previewId },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )).json())
      const dxDraft = diagnosisDraftResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: {
              entries: [{
                catalogItemId: input.catalogItemId,
                role: 'primary',
                verificationStatus: input.verificationStatus,
              }],
              expectedDraftVersion: 0,
            },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'PUT',
        },
      )).json()).data
      encounterVersion = confirmDiagnosisResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: { expectedDraftVersion: dxDraft.draftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )).json()).data.encounterVersion
      return { doctorCookie, encounterVersion, started }
    }

    // 1. Zero-lab mild observation with provisional R05: canConfirmNoMedication -> confirm -> complete
    const zeroLab = await signNoteAndDiagnosis({
      catalogItemId: 'diagnosis-cough',
      verificationStatus: 'provisional',
    })
    const beforeNoMedPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${zeroLab.started.encounterId}/completion`,
      { headers: { cookie: zeroLab.doctorCookie } },
    )).json())
    expect(beforeNoMedPreview.canComplete).toBe(false)
    expect(beforeNoMedPreview.canConfirmNoMedication).toBe(true)

    const confirmNoMedRes = await runtime.app.request(
      `/api/his/v1/encounters/${zeroLab.started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${zeroLab.started.encounterId}`]: zeroLab.encounterVersion },
          input: { expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(zeroLab.doctorCookie),
        method: 'POST',
      },
    )
    expect(confirmNoMedRes.status).toBe(200)
    confirmNoMedicationResponseSchema.parse(await confirmNoMedRes.json())

    const afterNoMedPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${zeroLab.started.encounterId}/completion`,
      { headers: { cookie: zeroLab.doctorCookie } },
    )).json())
    expect(afterNoMedPreview.canComplete).toBe(true)
    expect(afterNoMedPreview.canConfirmNoMedication).toBeUndefined()
    expect(afterNoMedPreview.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'complete',
      statusText: '已录初步/观察诊断（无用药路径可完诊）',
    })
    const zeroLabCompleteRes = await runtime.app.request(
      `/api/his/v1/encounters/${zeroLab.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${zeroLab.started.encounterId}`]: zeroLab.encounterVersion },
          input: {},
        }),
        headers: commandHeaders(zeroLab.doctorCookie),
        method: 'POST',
      },
    )
    expect(zeroLabCompleteRes.status, await zeroLabCompleteRes.clone().text()).toBe(200)
    expect(encounterCompletionResponseSchema.parse(await zeroLabCompleteRes.json()).data.status).toBe('completed')

    // 2. Unconfirmed Z71.1 + routine screening lab: blocked while unclosed/abnormal, passes once all results are normal & closed
    const withLab = await signNoteAndDiagnosis({
      catalogItemId: 'diagnosis-feared-complaint-no-diagnosis',
      verificationStatus: 'unconfirmed',
    })
    confirmNoMedicationResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${withLab.started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${withLab.started.encounterId}`]: withLab.encounterVersion },
          input: { expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(withLab.doctorCookie),
        method: 'POST',
      },
    )).json())

    const labDraft = laboratoryRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${withLab.started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${withLab.started.encounterId}`]: withLab.encounterVersion },
          input: { catalogItemId: 'lab-cbc', expectedDraftVersion: 0, indicationCode: 'fever' },
        }),
        headers: commandHeaders(withLab.doctorCookie),
        method: 'PUT',
      },
    )).json()).data
    const issuedLab = issueLaboratoryRequestResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${withLab.started.encounterId}/laboratory-request/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${withLab.started.encounterId}`]: withLab.encounterVersion },
          input: { expectedDraftVersion: labDraft.draftVersion },
        }),
        headers: commandHeaders(withLab.doctorCookie),
        method: 'POST',
      },
    )).json()).data.request

    // Unclosed lab enforces strict diagnosis tier
    const unclosedPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${withLab.started.encounterId}/completion`,
      { headers: { cookie: withLab.doctorCookie } },
    )).json())
    expect(unclosedPreview.canComplete).toBe(false)
    expect(unclosedPreview.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'incomplete',
      statusText: expect.stringContaining('主诊断仍为初步'),
    })

    await payIndependentLaboratoryRequest(runtime, password, withLab.started.caseId, issuedLab)
    for (const kind of ['laboratory.accept-request', 'laboratory.start-request', 'laboratory.report-request']) {
      expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({ kind, status: 'completed' })
    }
    const abnormalRequest = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${withLab.started.caseId}`,
      { headers: { cookie: withLab.doctorCookie } },
    )).json()).laboratoryRequests?.requests.find(item => item.id === issuedLab.id)
    if (abnormalRequest?.report === undefined) throw new Error('Expected laboratory report')

    // Even after opening report so required-reports-acknowledged is complete, abnormal WBC (11.2 high) keeps strict tier active
    await openReport(runtime, withLab.doctorCookie, withLab.started.encounterId, abnormalRequest.report)
    await resolveReportDraft(runtime, withLab.doctorCookie, withLab.started.caseId, 'discard')
    const abnormalPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${withLab.started.encounterId}/completion`,
      { headers: { cookie: withLab.doctorCookie } },
    )).json())
    expect(abnormalPreview.items.find(item => item.code === 'required-reports-acknowledged')?.status).toBe('complete')
    expect(abnormalPreview.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'incomplete',
      statusText: expect.stringContaining('主诊断仍为初步'),
    })
    const blockedAbnormalComplete = await runtime.app.request(
      `/api/his/v1/encounters/${withLab.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${withLab.started.encounterId}`]: withLab.encounterVersion },
          input: {},
        }),
        headers: commandHeaders(withLab.doctorCookie),
        method: 'POST',
      },
    )
    expect(blockedAbnormalComplete.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedAbnormalComplete.json())).toMatchObject({
      error: {
        code: 'ENCOUNTER_COMPLETION_BLOCKED',
        message: expect.stringContaining('主诊断仍为初步'),
      },
    })

    // Correct WBC to normal (6.8), open corrected report -> normal screening lab allows mild-observation completion
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const correctRes = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${abnormalRequest.id}/reports/${abnormalRequest.report.diagnosticReportId}/actions/correct`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${abnormalRequest.report.diagnosticReportId}`]: abnormalRequest.report.diagnosticReportVersion,
          },
          input: {
            conclusion: '血常规各项结果位于参考范围内。',
            expectedRequestVersion: abnormalRequest.version,
            reason: '复核常规筛查检验结果全部正常。',
            results: abnormalRequest.report.results.map(result => ({
              code: result.code,
              value: result.code === '6690-2' ? 6.8 : result.value,
            })),
          },
        }),
        headers: commandHeaders(adminCookie),
        method: 'POST',
      },
    )
    expect(correctRes.status, await correctRes.clone().text()).toBe(200)
    correctLaboratoryReportResponseSchema.parse(await correctRes.json())
    const normalRequest = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${withLab.started.caseId}`,
      { headers: { cookie: withLab.doctorCookie } },
    )).json()).laboratoryRequests?.requests.find(item => item.id === issuedLab.id)
    if (normalRequest?.report === undefined) throw new Error('Expected corrected laboratory report')
    await openReport(runtime, withLab.doctorCookie, withLab.started.encounterId, normalRequest.report)
    await resolveReportDraft(runtime, withLab.doctorCookie, withLab.started.caseId, 'discard')

    const normalPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${withLab.started.encounterId}/completion`,
      { headers: { cookie: withLab.doctorCookie } },
    )).json())
    expect(normalPreview.canComplete).toBe(true)
    expect(normalPreview.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'complete',
      statusText: '已录初步/观察诊断（无用药路径可完诊）',
    })
    const normalCompleteRes = await runtime.app.request(
      `/api/his/v1/encounters/${withLab.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${withLab.started.encounterId}`]: withLab.encounterVersion },
          input: {},
        }),
        headers: commandHeaders(withLab.doctorCookie),
        method: 'POST',
      },
    )
    expect(normalCompleteRes.status, await normalCompleteRes.clone().text()).toBe(200)
    expect(encounterCompletionResponseSchema.parse(await normalCompleteRes.json()).data.status).toBe('completed')
  })

  it('enforces strict confirmed diagnosis tier for CDS alerts, undismissed high-risk prompt cards, missing safety-net fields, and zero diagnosis', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-mild-observation-strict-blocks-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)

    const setupPreliminaryNoMedCase = async (input: {
      catalogItemId: string
      confirmNoMed: boolean
      document?: typeof structuredClinicalDocument
    }) => {
      const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
      let encounterVersion = started.encounterVersion
      const docDraft = clinicalDocumentDraftResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: { document: input.document ?? structuredClinicalDocument, expectedDraftVersion: 0 },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'PUT',
        },
      )).json()).data
      const docPreview = clinicalDocumentSignPreviewResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/preview-sign`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: { expectedDraftVersion: docDraft.draftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )).json()).data
      clinicalDocumentSignResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/sign`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: { commitToken: docPreview.commitToken, previewId: docPreview.previewId },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )).json())
      const dxDraft = diagnosisDraftResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: {
              entries: [{ catalogItemId: input.catalogItemId, role: 'primary', verificationStatus: 'provisional' }],
              expectedDraftVersion: 0,
            },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'PUT',
        },
      )).json()).data
      encounterVersion = confirmDiagnosisResponseSchema.parse(await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
            input: { expectedDraftVersion: dxDraft.draftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )).json()).data.encounterVersion
      if (input.confirmNoMed) {
        confirmNoMedicationResponseSchema.parse(await (await runtime.app.request(
          `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
          {
            body: JSON.stringify({
              expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
              input: { expectedDraftVersion: 0 },
            }),
            headers: commandHeaders(doctorCookie),
            method: 'POST',
          },
        )).json())
      }
      return { doctorCookie, encounterVersion, started }
    }

    // 1. CDS acute chest-pain completion alert (R07.4 without ECG/troponin) blocks both canConfirmNoMedication and mild-observation completion
    const chestPainCase = await setupPreliminaryNoMedCase({
      catalogItemId: 'diagnosis-chest-pain',
      confirmNoMed: false,
    })
    const chestPainBeforeNoMed = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${chestPainCase.started.encounterId}/completion`,
      { headers: { cookie: chestPainCase.doctorCookie } },
    )).json())
    expect(chestPainBeforeNoMed.canConfirmNoMedication).toBeUndefined()
    confirmNoMedicationResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${chestPainCase.started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${chestPainCase.started.encounterId}`]: chestPainCase.encounterVersion },
          input: { expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(chestPainCase.doctorCookie),
        method: 'POST',
      },
    )).json())
    const chestPainAfterNoMed = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${chestPainCase.started.encounterId}/completion`,
      { headers: { cookie: chestPainCase.doctorCookie } },
    )).json())
    expect(chestPainAfterNoMed.canComplete).toBe(false)
    expect(chestPainAfterNoMed.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'incomplete',
      statusText: expect.stringContaining('主诊断仍为初步'),
    })

    // 2. Active undismissed high-risk/blocking prompt card blocks mild-observation completion; dismissing it unblocks completion
    const promptBlockedCase = await setupPreliminaryNoMedCase({
      catalogItemId: 'diagnosis-observation-suspected-condition',
      confirmNoMed: true,
    })
    const draftSelectCard = clinicalPromptCardSchema.parse({
      basedOnFactVersions: [],
      blockingTier: 'red-line',
      cardId: 'order-draft-select:abandoned-high-risk',
      category: 'indication-alert',
      deliveryMode: 'display',
      detail: '草稿试选时触发的高危提示，放弃草稿后不应锁死完诊。',
      factSummaryZh: '已放弃草稿提示',
      indicator: 'critical',
      knowledgeSnapshotVersion: null,
      knowledgeStatus: 'published',
      overrideReasons: [],
      packId: null,
      packVersion: null,
      riskTags: [],
      ruleId: 'synthetic-draft-select-alert',
      sideBySideGroupKey: null,
      source: { conclusionKind: 'rule', label: '草稿试选规则' },
      status: 'active',
      suggestions: [],
      summary: '草稿试选高危提示',
      timing: 'order-draft-select',
      trialBadgeZh: null,
      trialDisclaimerZh: null,
    })
    const staleCard = clinicalPromptCardSchema.parse({
      ...draftSelectCard,
      cardId: 'report-arrived:stale-high-risk',
      stale: true,
      timing: 'report-arrived',
    })
    for (const ignoredCard of [draftSelectCard, staleCard]) {
      runtime.database.driver.prepare(`
        INSERT INTO clinical_prompt_card_snapshot (
          workspace_id, epoch, subject_kind, subject_id, encounter_id, card_id,
          timing, pack_id, pack_version, knowledge_snapshot_version, delivery_mode,
          based_on_fact_versions_json, card_json, created_at, created_as_of
        ) VALUES (?, ?, 'outpatient', ?, ?, ?, ?, NULL, NULL, NULL, 'display', '[]', ?, '2026-08-24T09:04:00+08:00', '2026-08-24T09:04:00+08:00')
      `).run(
        'workspace-demo',
        'epoch-1',
        promptBlockedCase.started.caseId,
        promptBlockedCase.started.encounterId,
        ignoredCard.cardId,
        ignoredCard.timing,
        JSON.stringify(ignoredCard),
      )
    }
    const ignoredSnapshotPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${promptBlockedCase.started.encounterId}/completion`,
      { headers: { cookie: promptBlockedCase.doctorCookie } },
    )).json())
    expect(ignoredSnapshotPreview.canComplete).toBe(true)

    const cardId = 'report-arrived:synthetic-high-risk-alert'
    const persistedCard = clinicalPromptCardSchema.parse({
      basedOnFactVersions: [],
      blockingTier: 'alert',
      cardId,
      category: 'indication-alert',
      deliveryMode: 'display',
      detail: '合成高危风险提示：需先核实或审计忽略后方可按无用药轻症路径完诊。',
      factSummaryZh: '合成测试高危警示',
      indicator: 'critical',
      knowledgeSnapshotVersion: null,
      knowledgeStatus: 'published',
      overrideReasons: [],
      packId: null,
      packVersion: null,
      riskTags: [],
      ruleId: 'synthetic-high-risk-alert',
      sideBySideGroupKey: null,
      source: { conclusionKind: 'rule', label: '合成测试高危规则' },
      status: 'active',
      suggestions: [],
      summary: '存在未处理高危提示',
      timing: 'report-arrived',
      trialBadgeZh: null,
      trialDisclaimerZh: null,
    })
    runtime.database.driver.prepare(`
      INSERT INTO clinical_prompt_card_snapshot (
        workspace_id, epoch, subject_kind, subject_id, encounter_id, card_id,
        timing, pack_id, pack_version, knowledge_snapshot_version, delivery_mode,
        based_on_fact_versions_json, card_json, created_at, created_as_of
      ) VALUES (?, ?, 'outpatient', ?, ?, ?, 'report-arrived', NULL, NULL, NULL, 'display', '[]', ?, '2026-08-24T09:05:00+08:00', '2026-08-24T09:05:00+08:00')
    `).run(
      'workspace-demo',
      'epoch-1',
      promptBlockedCase.started.caseId,
      promptBlockedCase.started.encounterId,
      cardId,
      JSON.stringify(persistedCard),
    )

    const promptBlockedPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${promptBlockedCase.started.encounterId}/completion`,
      { headers: { cookie: promptBlockedCase.doctorCookie } },
    )).json())
    expect(promptBlockedPreview.canComplete).toBe(false)
    expect(promptBlockedPreview.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'incomplete',
      statusText: expect.stringContaining('主诊断仍为初步'),
    })

    const dismissRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${promptBlockedCase.started.caseId}/clinical-prompts/${encodeURIComponent(cardId)}/dismiss`,
      {
        body: JSON.stringify({
          input: {
            note: '已复核临床症状及体征，排除高危风险并告知复诊指征',
            reasonCode: 'clinical-judgement',
            timing: 'report-arrived',
          },
        }),
        headers: commandHeaders(promptBlockedCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(dismissRes.status, await dismissRes.clone().text()).toBe(200)
    clinicalPromptDismissResponseSchema.parse(await dismissRes.json())

    const promptDismissedPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${promptBlockedCase.started.encounterId}/completion`,
      { headers: { cookie: promptBlockedCase.doctorCookie } },
    )).json())
    expect(promptDismissedPreview.canComplete).toBe(true)
    expect(promptDismissedPreview.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'complete',
      statusText: '已录初步/观察诊断（无用药路径可完诊）',
    })
    const promptDismissedComplete = await runtime.app.request(
      `/api/his/v1/encounters/${promptBlockedCase.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${promptBlockedCase.started.encounterId}`]: promptBlockedCase.encounterVersion },
          input: {},
        }),
        headers: commandHeaders(promptBlockedCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(promptDismissedComplete.status).toBe(200)

    // 3. Missing disposition or followUp still blocks completion even under mild-observation tier
    const missingSafetyNetCase = await setupPreliminaryNoMedCase({
      catalogItemId: 'diagnosis-headache',
      confirmNoMed: true,
      document: {
        ...structuredClinicalDocument,
        disposition: '',
        followUp: '',
      },
    })
    const missingSafetyNetPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${missingSafetyNetCase.started.encounterId}/completion`,
      { headers: { cookie: missingSafetyNetCase.doctorCookie } },
    )).json())
    expect(missingSafetyNetPreview.canComplete).toBe(false)
    expect(missingSafetyNetPreview.items.find(item => item.code === 'primary-diagnosis-confirmed')?.status).toBe('complete')
    expect(missingSafetyNetPreview.items.filter(item => item.status === 'incomplete').map(item => item.code)).toEqual([
      'disposition-complete',
      'follow-up-complete',
    ])
    const missingSafetyNetComplete = await runtime.app.request(
      `/api/his/v1/encounters/${missingSafetyNetCase.started.encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${missingSafetyNetCase.started.encounterId}`]: missingSafetyNetCase.encounterVersion },
          input: {},
        }),
        headers: commandHeaders(missingSafetyNetCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(missingSafetyNetComplete.status).toBe(409)
    expect(apiErrorSchema.parse(await missingSafetyNetComplete.json())).toMatchObject({
      error: { code: 'ENCOUNTER_COMPLETION_BLOCKED' },
    })

    // 4. Zero diagnosis remains strictly blocked
    const zeroDxCase = await createCompletionReadyConsultation(runtime, password, {
      diagnosis: false,
      medication: false,
    })
    const zeroDxPreview = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${zeroDxCase.started.encounterId}/completion`,
      { headers: { cookie: zeroDxCase.doctorCookie } },
    )).json())
    expect(zeroDxPreview.canComplete).toBe(false)
    expect(zeroDxPreview.canConfirmNoMedication).toBeUndefined()
    expect(zeroDxPreview.items.find(item => item.code === 'primary-diagnosis-confirmed')).toMatchObject({
      status: 'incomplete',
      statusText: '待确认主诊断',
    })
  })

})
