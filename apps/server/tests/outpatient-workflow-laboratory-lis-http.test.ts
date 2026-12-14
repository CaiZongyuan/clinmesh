import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fhirBundleSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  acknowledgeLaboratoryReportResponseSchema,
  apiErrorSchema,
  billingCaseSchema,
  cancelLaboratoryRequestRequestSchema,
  completeHospitalServiceResponseSchema,
  correctLaboratoryReportResponseSchema,
  deleteLaboratoryRequestDraftRequestSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  encounterCompletionPreviewSchema,
  issueLaboratoryRequestResponseSchema,
  orderHospitalServiceResponseSchema,
  laboratoryRequestActionResponseSchema,
  laboratoryRequestDraftResponseSchema,
  laboratoryServiceSnapshotSchema,
  scenarioCommandResponseSchema,
  serviceCatalogSearchSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { z } from 'zod'
import { AuditQuery } from '../src/kernel/index.ts'
import { WorkspaceContextError } from '../src/infrastructure/sqlite/workspace-repository.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import {
  persona as consultationPersona,
  startConsultationCase,
  StubSyntheaProvider as ConsultationStubSyntheaProvider,
} from './fixtures/consultation.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import {
  signIn,
  commandHeaders,
  dispatchAfterQualityChecks,
  expectCommandAudit,
  expectCommandAuditOutcomes,
  QueuePersonaProvider,
  StubSyntheaProvider,
  startSyntheticPatientConsultation,
  payIndependentLaboratoryRequest,
  createIndependentReportedLaboratoryRequest,
  selectAdditionalDoctorRole,
  createLabOrderedCase,
  createPaidLabCase,
  createOutpatientWorkflowHarness,
} from './fixtures/outpatient-workflow-http-helpers.ts'

describe('outpatient workflow HTTP contract: laboratory requests, reports, and LIS', () => {
  const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()

  afterEach(cleanup)

  it('saves a versioned laboratory request draft without creating formal FHIR resources', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-request-draft-http-'))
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
    const fhirTotal = async (resourceType: string) => {
      const response = await runtime.app.request(`/fhir/R5/${resourceType}?_total=accurate`, {
        headers: { cookie: doctorCookie },
      })
      return fhirBundleSchema.parse(await response.json()).total
    }
    const resourcesBeforeDraft = {
      serviceRequests: await fhirTotal('ServiceRequest'),
      tasks: await fhirTotal('Task'),
    }

    const response = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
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

    expect(response.status).toBe(200)
    expect(laboratoryRequestDraftResponseSchema.parse(await response.json())).toMatchObject({
      data: { caseId: started.caseId, draftVersion: 1 },
      effects: [],
    })
    expect({
      serviceRequests: await fhirTotal('ServiceRequest'),
      tasks: await fhirTotal('Task'),
    }).toEqual(resourcesBeforeDraft)

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      laboratoryRequests: {
        draft: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
        draftVersion: 1,
        requests: [],
      },
    })
  })

  it('rejects a legacy laboratory draft when its result fact is unavailable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-request-capability-http-'))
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
    const syntheticCaseId = (runtime.database.driver.prepare(`
      SELECT case_id FROM synthetic_case_materialization
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND outpatient_case_id = ?
    `).get(started.caseId) as { case_id: string }).case_id
    const truthRow = runtime.database.driver.prepare(`
      SELECT hidden_resources_json FROM synthetic_case_truth
      WHERE workspace_id = 'workspace-demo' AND case_id = ?
    `).get(syntheticCaseId) as { hidden_resources_json: string }
    runtime.database.driver.prepare(`
      UPDATE synthetic_case_truth SET hidden_resources_json = ?
      WHERE workspace_id = 'workspace-demo' AND case_id = ?
    `).run(
      JSON.stringify((JSON.parse(truthRow.hidden_resources_json) as Array<{ resource: { resourceType: string } }>)
        .filter(item => item.resource.resourceType !== 'Observation')),
      syntheticCaseId,
    )
    runtime.database.driver.prepare(`
      UPDATE outpatient_catalog SET config_json = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
        AND kind = 'laboratory' AND item_id = 'lab-cbc'
    `).run('{"allowedIndicationCodes":["fever"],"contraindicatedAllergyCodes":[]}')

    const response = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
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

    expect(response.status).toBe(409)
    expect(apiErrorSchema.parse(await response.json())).toMatchObject({
      error: {
        code: 'CATALOG_CONFLICT',
        message: 'The investigation cannot generate a result for this case and catalog item',
      },
    })
  })

  it('lets only the responsible doctor delete the current laboratory request draft', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-request-draft-cas-http-'))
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
    const expectedVersions = { [`Encounter/${started.encounterId}`]: started.encounterVersion }
    const save = (
      catalogItemId: 'lab-cbc' | 'lab-crp',
      indicationCode: string,
      expectedDraftVersion: number,
    ) => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { catalogItemId, expectedDraftVersion, indicationCode },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    const initialResponse = await save('lab-cbc', 'fever', 0)
    expect(initialResponse.status).toBe(200)

    const staleResponse = await save('lab-crp', 'fever', 0)
    expect(staleResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleResponse.json())).toMatchObject({
      error: { code: 'LABORATORY_REQUEST_VERSION_CONFLICT' },
    })
    const invalidIndicationResponse = await save('lab-cbc', 'screening', 1)
    expect(invalidIndicationResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await invalidIndicationResponse.json())).toMatchObject({
      error: { code: 'CATALOG_CONFLICT' },
    })

    const idempotencyKey = randomUUID()
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)
    const unauthorizedDeleteResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: '999' },
          input: { expectedDraftVersion: 1 },
        } satisfies typeof deleteLaboratoryRequestDraftRequestSchema._output),
        headers: commandHeaders(otherDoctorCookie),
        method: 'DELETE',
      },
    )
    expect(unauthorizedDeleteResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await unauthorizedDeleteResponse.json())).toMatchObject({
      error: {
        code: 'ROLE_NOT_ALLOWED',
        message: '当前执业岗位无权修改该病例或住院记录',
      },
    })
    const staleFhirDeleteResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: '999' },
          input: { expectedDraftVersion: 1 },
        } satisfies typeof deleteLaboratoryRequestDraftRequestSchema._output),
        headers: commandHeaders(doctorCookie),
        method: 'DELETE',
      },
    )
    expect(staleFhirDeleteResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleFhirDeleteResponse.json())).toMatchObject({
      error: {
        code: 'LABORATORY_REQUEST_VERSION_CONFLICT',
        conflict: {
          currentStatus: 'draft',
          currentVersion: expect.stringMatching(/^\d+$/),
          expectedVersion: '999',
          owner: 'laboratory-request-draft',
          resource: `Encounter/${started.encounterId}`,
        },
      },
    })
    const remove = () => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 1 },
        } satisfies typeof deleteLaboratoryRequestDraftRequestSchema._output),
        headers: commandHeaders(doctorCookie, idempotencyKey),
        method: 'DELETE',
      },
    )
    const deleteResponse = await remove()
    expect(deleteResponse.status).toBe(200)
    const deleted = laboratoryRequestDraftResponseSchema.parse(await deleteResponse.json())
    expect(deleted).toMatchObject({
      data: { draftVersion: 2 },
      effects: [{
        kind: 'updated',
        reference: `LaboratoryRequestDraft/${started.caseId}`,
        versionId: '2',
      }],
    })
    await expectCommandAudit(
      runtime,
      doctorCookie,
      deleted.auditId,
      'laboratory-request.delete-draft',
    )
    expect(laboratoryRequestDraftResponseSchema.parse(await (await remove()).json())).toEqual(deleted)
    const staleDeleteResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 1 },
        } satisfies typeof deleteLaboratoryRequestDraftRequestSchema._output),
        headers: commandHeaders(doctorCookie),
        method: 'DELETE',
      },
    )
    expect(staleDeleteResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleDeleteResponse.json())).toMatchObject({
      error: {
        code: 'LABORATORY_REQUEST_VERSION_CONFLICT',
        conflict: {
          currentStatus: 'empty',
          currentVersion: '2',
          expectedVersion: '1',
          owner: 'laboratory-request-draft',
          resource: `LaboratoryRequestDraft/${started.caseId}`,
        },
        message: 'The laboratory request draft is empty at version 2',
      },
    })
    expectCommandAuditOutcomes(runtime, 'laboratory-request.delete-draft', [
      'failed',
      'failed',
      'success',
      'failed',
    ])

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    const detail = doctorCaseDetailSchema.parse(await detailResponse.json())
    expect(detail).toMatchObject({
      laboratoryRequests: { draftVersion: 2, requests: [] },
    })
    expect(detail.laboratoryRequests?.draft).toBeUndefined()
  })

  it('issues one formal laboratory request and execution Task exactly once', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-request-issue-http-'))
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
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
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
    laboratoryRequestDraftResponseSchema.parse(await draftResponse.json())
    const idempotencyKey = randomUUID()
    const issue = () => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(doctorCookie, idempotencyKey),
        method: 'POST',
      },
    )

    const response = await issue()

    expect(response.status).toBe(200)
    const issued = issueLaboratoryRequestResponseSchema.parse(await response.json())
    expect(issued).toMatchObject({
      data: {
        caseId: started.caseId,
        draftVersion: 2,
        request: {
          catalogItemId: 'lab-cbc',
          indicationCode: 'fever',
          serviceRequestVersion: '1',
          status: 'issued',
          taskVersion: '1',
          version: 1,
        },
      },
      effects: [
        { kind: 'created', reference: `ServiceRequest/${issued.data.request.serviceRequestId}` },
        { kind: 'created', reference: `Task/${issued.data.request.taskId}` },
        { kind: 'created', reference: `ChargeItem/${issued.data.request.billing!.chargeItemId}` },
      ],
    })
    const serviceCatalogResponse = await runtime.app.request(
      `/api/his/v1/catalogs/services?query=${encodeURIComponent('HOSP-SVC-CBC')}&pageSize=20`,
      { headers: { cookie: doctorCookie } },
    )
    const service = serviceCatalogSearchSchema.parse(await serviceCatalogResponse.json()).items[0]
    if (service === undefined) throw new Error('Hospital CBC service was not searchable')
    expect(new Set([
      service.nationalService.id,
      service.id,
      service.chargeDefinition.id,
      issued.data.request.serviceRequestId,
    ]).size).toBe(4)
    const { previousReports, ...legacyRequest } = issued.data.request
    expect(previousReports).toEqual([])
    const receiptUpdate = runtime.database.driver.prepare(`
      UPDATE command_receipt
      SET response_json = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
        AND operation = 'laboratory-request.issue' AND idempotency_key = ?
    `).run(
      JSON.stringify({
        ...issued,
        data: { ...issued.data, request: legacyRequest },
      }),
      idempotencyKey,
    )
    expect(receiptUpdate.changes).toBe(1)
    const replayResponse = await issue()
    expect(replayResponse.status).toBe(200)
    expect(issueLaboratoryRequestResponseSchema.parse(await replayResponse.json())).toEqual(issued)

    const serviceRequestResponse = await runtime.app.request(
      `/fhir/R5/ServiceRequest/${issued.data.request.serviceRequestId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await serviceRequestResponse.json())).toMatchObject({
      code: { concept: { coding: [
        { code: 'CBC' },
        { code: '6690-2', system: 'http://loinc.org' },
      ], text: '血常规' } },
      encounter: { reference: `Encounter/${started.encounterId}` },
      id: issued.data.request.serviceRequestId,
      intent: 'order',
      resourceType: 'ServiceRequest',
      status: 'active',
      subject: { reference: `Patient/${started.patientId}` },
    })
    const taskResponse = await runtime.app.request(
      `/fhir/R5/Task/${issued.data.request.taskId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await taskResponse.json())).toMatchObject({
      encounter: { reference: `Encounter/${started.encounterId}` },
      focus: { reference: `ServiceRequest/${issued.data.request.serviceRequestId}` },
      for: { reference: `Patient/${started.patientId}` },
      id: issued.data.request.taskId,
      intent: 'order',
      resourceType: 'Task',
      status: 'requested',
    })
    const serviceRequestSearch = await runtime.app.request(
      `/fhir/R5/ServiceRequest?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await serviceRequestSearch.json())).toMatchObject({ total: 1 })
    const taskSearch = await runtime.app.request(
      `/fhir/R5/Task?focus=ServiceRequest/${issued.data.request.serviceRequestId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await taskSearch.json())).toMatchObject({ total: 1 })

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      encounter: { versionId: expect.stringMatching(/^\d+$/) },
      laboratoryRequests: {
        draftVersion: 2,
        requests: [issued.data.request],
      },
      status: 'first-visit',
    })
    const chargeSearch = await runtime.app.request('/fhir/R5/ChargeItem?_total=accurate', {
      headers: { cookie: doctorCookie },
    })
    expect(fhirBundleSchema.parse(await chargeSearch.json())).toMatchObject({ total: 2 })
  })

  it.each([
    {
      hospitalServiceId: 'hospital-service-fundus',
      nationalServiceId: 'nhc-medical-service:nhc-medical-services-2026-08-28:CM-NHC-SERVICE-FUNDUS',
      totalFen: 8_000,
    },
    {
      hospitalServiceId: 'hospital-service-diabetes-education',
      nationalServiceId: 'nhc-medical-service:nhc-medical-services-2026-08-28:CM-NHC-SERVICE-DIABETES-EDUCATION',
      totalFen: 3_000,
    },
  ])('orders, charges, and completes $hospitalServiceId', async ({
    hospitalServiceId,
    nationalServiceId,
    totalFen,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-hospital-service-command-http-'))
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
    const orderBody = JSON.stringify({
      expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
      input: {},
    })
    const untrustedOrderResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/services/${hospitalServiceId}/actions/order`,
      {
        body: orderBody,
        headers: {
          ...commandHeaders(doctorCookie),
          origin: 'https://untrusted.example',
        },
        method: 'POST',
      },
    )
    expect(untrustedOrderResponse.status).toBe(403)
    for (const resourceType of ['ServiceRequest'] as const) {
      expect(fhirBundleSchema.parse(await (await runtime.app.request(
        `/fhir/R5/${resourceType}?_total=accurate`,
        { headers: { cookie: doctorCookie } },
      )).json()).total).toBe(0)
    }
    const orderResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/services/${hospitalServiceId}/actions/order`,
      {
        body: orderBody,
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(orderResponse.status).toBe(200)
    const ordered = orderHospitalServiceResponseSchema.parse(await orderResponse.json()).data
    expect(ordered).toMatchObject({
      hospitalServiceId,
      nationalServiceId,
      status: 'requested',
      totalFen,
    })
    expect(new Set([
      ordered.nationalServiceId,
      ordered.hospitalServiceId,
      ordered.chargeDefinitionId,
      ordered.serviceRequestId,
    ]).size).toBe(4)
    const chargeResponse = await runtime.app.request(
      `/fhir/R5/ChargeItem/${ordered.chargeItemId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await chargeResponse.json())).toMatchObject({
      encounter: { reference: `Encounter/${started.encounterId}` },
      status: 'billable',
      unitPriceComponent: { amount: { currency: 'CNY', value: totalFen / 100 } },
    })

    const completeBody = JSON.stringify({
      expectedVersions: {
        [`ServiceRequest/${ordered.serviceRequestId}`]: ordered.serviceRequestVersion,
        [`Task/${ordered.taskId}`]: ordered.taskVersion,
      },
      input: {},
    })
    const untrustedCompleteResponse = await runtime.app.request(
      `/api/his/v1/service-requests/${ordered.serviceRequestId}/actions/complete`,
      {
        body: completeBody,
        headers: {
          ...commandHeaders(doctorCookie),
          origin: 'https://untrusted.example',
        },
        method: 'POST',
      },
    )
    expect(untrustedCompleteResponse.status).toBe(403)
    expect(fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/ServiceRequest/${ordered.serviceRequestId}`,
      { headers: { cookie: doctorCookie } },
    )).json())).toMatchObject({ meta: { versionId: '1' }, status: 'active' })

    const completeResponse = await runtime.app.request(
      `/api/his/v1/service-requests/${ordered.serviceRequestId}/actions/complete`,
      {
        body: completeBody,
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(completeResponse.status).toBe(200)
    const completed = completeHospitalServiceResponseSchema.parse(
      await completeResponse.json(),
    ).data
    expect(completed).toMatchObject({
      chargeItemId: ordered.chargeItemId,
      serviceRequestVersion: '2',
      status: 'completed',
      taskVersion: '2',
    })
    expect(fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/ServiceRequest/${ordered.serviceRequestId}`,
      { headers: { cookie: doctorCookie } },
    )).json())).toMatchObject({ meta: { versionId: '2' }, status: 'completed' })
    expect(fhirResourceSchema.parse(await (await runtime.app.request(
      `/fhir/R5/Task/${ordered.taskId}`,
      { headers: { cookie: doctorCookie } },
    )).json())).toMatchObject({ meta: { versionId: '2' }, status: 'completed' })
  })

  it('rejects stale, duplicate, and unknown-catalog independent laboratory requests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-request-guards-http-'))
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
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
    const expectedVersions = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
    const save = (
      catalogItemId: string,
      expectedDraftVersion: number,
    ) => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { catalogItemId, expectedDraftVersion, indicationCode: 'fever' },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    const issue = (expectedDraftVersion: number) => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`,
      {
        body: JSON.stringify({ expectedVersions, input: { expectedDraftVersion } }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    const unknownCatalogResponse = await save('lab-not-catalogued', 0)
    expect(unknownCatalogResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await unknownCatalogResponse.json())).toMatchObject({
      error: { code: 'CATALOG_CONFLICT' },
    })

    const firstDraft = laboratoryRequestDraftResponseSchema.parse(
      await (await save('lab-cbc', 0)).json(),
    ).data
    const currentDraft = laboratoryRequestDraftResponseSchema.parse(
      await (await save('lab-cbc', firstDraft.draftVersion)).json(),
    ).data
    const staleIssueResponse = await issue(firstDraft.draftVersion)
    expect(staleIssueResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleIssueResponse.json())).toMatchObject({
      error: { code: 'LABORATORY_REQUEST_VERSION_CONFLICT' },
    })

    const issued = issueLaboratoryRequestResponseSchema.parse(
      await (await issue(currentDraft.draftVersion)).json(),
    ).data
    const duplicateDraft = laboratoryRequestDraftResponseSchema.parse(
      await (await save('lab-cbc', issued.draftVersion)).json(),
    ).data
    const duplicateResponse = await issue(duplicateDraft.draftVersion)
    expect(duplicateResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await duplicateResponse.json())).toMatchObject({
      error: { code: 'LABORATORY_REQUEST_DUPLICATE' },
    })

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      laboratoryRequests: {
        draft: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
        draftVersion: duplicateDraft.draftVersion,
        requests: [{ id: issued.request.id }],
      },
    })
    const serviceRequestsResponse = await runtime.app.request(
      '/fhir/R5/ServiceRequest?_total=accurate',
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await serviceRequestsResponse.json())).toMatchObject({ total: 1 })
    const executionTasksResponse = await runtime.app.request(
      `/fhir/R5/Task?focus=ServiceRequest/${issued.request.serviceRequestId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await executionTasksResponse.json())).toMatchObject({ total: 1 })
  })

  it('cancels only an issued laboratory request and never revives it from a late event', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-request-cancel-http-'))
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
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
    const expectedEncounter = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
    const saveAndIssue = async (
      catalogItemId: 'lab-cbc' | 'lab-crp',
      expectedDraftVersion: number,
    ) => {
      const draftResponse = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
        {
          body: JSON.stringify({
            expectedVersions: expectedEncounter,
            input: { catalogItemId, expectedDraftVersion, indicationCode: 'fever' },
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
            expectedVersions: expectedEncounter,
            input: { expectedDraftVersion: draft.draftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'POST',
        },
      )
      return issueLaboratoryRequestResponseSchema.parse(await issueResponse.json()).data
    }
    const cancel = (request: {
      id: string
      serviceRequestId: string
      serviceRequestVersion: string
      taskId: string
      taskVersion: string
      version: number
    }, idempotencyKey = randomUUID()) => runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/actions/cancel`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`ServiceRequest/${request.serviceRequestId}`]: request.serviceRequestVersion,
            [`Task/${request.taskId}`]: request.taskVersion,
          },
          input: {
            expectedRequestVersion: request.version,
            reasonCode: 'no-longer-needed',
          },
        } satisfies typeof cancelLaboratoryRequestRequestSchema._output),
        headers: commandHeaders(doctorCookie, idempotencyKey),
        method: 'POST',
      },
    )
    const cancellable = await saveAndIssue('lab-crp', 0)
    const cancelIdempotencyKey = randomUUID()

    const cancelResponse = await cancel(cancellable.request, cancelIdempotencyKey)

    expect(cancelResponse.status).toBe(200)
    const cancelled = laboratoryRequestActionResponseSchema.parse(await cancelResponse.json())
    expect(cancelled.data.request).toMatchObject({
      id: cancellable.request.id,
      serviceRequestVersion: '2',
      status: 'cancelled',
      taskVersion: '2',
      version: 2,
    })
    await expectCommandAudit(
      runtime,
      doctorCookie,
      cancelled.auditId,
      'laboratory-request.cancel',
    )
    expect(laboratoryRequestActionResponseSchema.parse(
      await (await cancel(cancellable.request, cancelIdempotencyKey)).json(),
    )).toEqual(cancelled)
    expect(runtime.workflow.acceptLaboratoryRequest({
      context: { actorId: 'actor-lis-system', epoch: 'epoch-1', organizationId: 'organization-clinmesh', roleCode: 'lis-system', scenarioRunId: 'scenario-run-1', workspaceId: 'workspace-demo' },
      eventId: randomUUID(), requestId: cancellable.request.id,
    }).data.status).toBe('cancelled')

    const active = await saveAndIssue('lab-cbc', cancellable.draftVersion)
    await payIndependentLaboratoryRequest(runtime, password, started.caseId, active.request)
    expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({
      kind: 'laboratory.accept-request',
      status: 'completed',
    })
    const staleAcceptedCancelResponse = await cancel(active.request)
    expect(staleAcceptedCancelResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleAcceptedCancelResponse.json())).toMatchObject({
      error: {
        code: 'LABORATORY_REQUEST_VERSION_CONFLICT',
        conflict: {
          currentStatus: 'accepted',
          currentVersion: '2',
          expectedVersion: '1',
          owner: 'laboratory-request',
          resource: `LaboratoryRequest/${active.request.id}`,
        },
      },
    })
    const acceptedDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    const accepted = doctorCaseDetailSchema.parse(
      await acceptedDetailResponse.json(),
    ).laboratoryRequests?.requests.find(request => request.id === active.request.id)
    expect(accepted).toMatchObject({ status: 'accepted', taskVersion: '2', version: 2 })
    if (accepted === undefined) throw new Error('Accepted laboratory request was not projected')
    const acceptedCancelResponse = await cancel(accepted)
    expect(acceptedCancelResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await acceptedCancelResponse.json())).toMatchObject({
      error: {
        code: 'LABORATORY_REQUEST_NOT_CANCELLABLE',
        conflict: {
          currentStatus: 'accepted',
          currentVersion: '2',
          owner: 'laboratory-request',
          resource: `LaboratoryRequest/${active.request.id}`,
        },
        message: 'The laboratory request cannot be cancelled from status "accepted"',
      },
    })

    expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({
      kind: 'laboratory.start-request',
      status: 'completed',
    })
    const staleInProgressCancelResponse = await cancel(active.request)
    expect(staleInProgressCancelResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleInProgressCancelResponse.json())).toMatchObject({
      error: {
        code: 'LABORATORY_REQUEST_VERSION_CONFLICT',
        conflict: {
          currentStatus: 'in-progress',
          currentVersion: '3',
          expectedVersion: '1',
          owner: 'laboratory-request',
          resource: `LaboratoryRequest/${active.request.id}`,
        },
        message: 'The laboratory request is "in-progress" at version 3; a related resource version has changed',
      },
    })
    const inProgressDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    const inProgress = doctorCaseDetailSchema.parse(
      await inProgressDetailResponse.json(),
    ).laboratoryRequests?.requests.find(request => request.id === active.request.id)
    expect(inProgress).toMatchObject({ status: 'in-progress', taskVersion: '3', version: 3 })
    if (inProgress === undefined) throw new Error('In-progress laboratory request was not projected')
    const inProgressCancelResponse = await cancel(inProgress)
    expect(inProgressCancelResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await inProgressCancelResponse.json())).toMatchObject({
      error: {
        code: 'LABORATORY_REQUEST_NOT_CANCELLABLE',
        message: 'The laboratory request cannot be cancelled from status "in-progress"',
      },
    })
    expectCommandAuditOutcomes(runtime, 'laboratory-request.cancel', [
      'success',
      'failed',
      'failed',
      'failed',
      'failed',
    ])

    const cancelledServiceRequest = await runtime.app.request(
      `/fhir/R5/ServiceRequest/${cancelled.data.request.serviceRequestId}`,
      { headers: { cookie: doctorCookie } },
    )
    const cancelledServiceRequestResource = fhirResourceSchema.parse(
      await cancelledServiceRequest.json(),
    )
    expect(cancelledServiceRequestResource).toMatchObject({ status: 'revoked' })
    expect(cancelledServiceRequestResource).not.toHaveProperty('statusReason')
    const cancelledTask = await runtime.app.request(
      `/fhir/R5/Task/${cancelled.data.request.taskId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await cancelledTask.json())).toMatchObject({
      status: 'cancelled',
      statusReason: { concept: { coding: [{ code: 'no-longer-needed' }] } },
    })

    expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({ kind: 'laboratory.report-request', status: 'completed' })
    const progress = async () => {
      const response = await runtime.app.request('/api/his/v1/doctor/queue?view=active', { headers: { cookie: doctorCookie } })
      return doctorQueueSchema.parse(await response.json()).items.find(item => item.caseId === started.caseId)?.investigationProgress
    }
    expect(await progress()).toBe('reports-ready')
    await saveAndIssue('lab-crp', active.draftVersion)
    expect(await progress()).toBe('partial-reports')
  })

  it('rejects laboratory cancellation from another role held by the responsible practitioner', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-cancel-role-http-'))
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
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
    const expectedVersions = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
    const draftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            catalogItemId: 'lab-crp',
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
    const alternateRoleId = 'practitioner-role-outpatient-doctor-alternate'
    runtime.fhir.create(
      { epoch: 'epoch-1', workspaceId: 'workspace-demo' },
      {
        resourceType: 'PractitionerRole',
        id: alternateRoleId,
        active: true,
        code: [{ text: 'outpatient-doctor' }],
        location: [{ reference: 'Location/location-outpatient-doctor' }],
        organization: { reference: 'Organization/organization-clinmesh' },
        practitioner: { reference: 'Practitioner/practitioner-outpatient-doctor' },
      },
    )
    runtime.database.driver.prepare(`
      INSERT INTO practitioner_role_binding (
        workspace_id, practitioner_role_id, practitioner_id, role_code,
        organization_id, location_id, active
      ) VALUES (
        'workspace-demo', ?, 'practitioner-outpatient-doctor', 'outpatient-doctor',
        'organization-clinmesh', 'location-outpatient-doctor', 1
      )
    `).run(alternateRoleId)
    runtime.database.driver.prepare(`
      INSERT INTO membership_practitioner_role (
        membership_id, workspace_id, practitioner_role_id
      ) VALUES ('membership-outpatient-doctor', 'workspace-demo', ?)
    `).run(alternateRoleId)
    const roleResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: alternateRoleId }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    })
    expect(roleResponse.status).toBe(200)
    expect(sessionContextSchema.parse(await roleResponse.json()).actor).toMatchObject({
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: alternateRoleId,
    })

    const cancelResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${issued.id}/actions/cancel`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`ServiceRequest/${issued.serviceRequestId}`]: issued.serviceRequestVersion,
            [`Task/${issued.taskId}`]: issued.taskVersion,
          },
          input: {
            expectedRequestVersion: issued.version,
            reasonCode: 'no-longer-needed',
          },
        } satisfies typeof cancelLaboratoryRequestRequestSchema._output),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect(cancelResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await cancelResponse.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const staleCancelResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${issued.id}/actions/cancel`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`ServiceRequest/${issued.serviceRequestId}`]: '999',
            [`Task/${issued.taskId}`]: issued.taskVersion,
          },
          input: {
            expectedRequestVersion: issued.version,
            reasonCode: 'no-longer-needed',
          },
        } satisfies typeof cancelLaboratoryRequestRequestSchema._output),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect(staleCancelResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await staleCancelResponse.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
    expectCommandAuditOutcomes(runtime, 'laboratory-request.cancel', ['failed', 'failed'])
  })

  it('does not advertise report delivery when the Scenario has no laboratory result facts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-report-capability-http-'))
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
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
    const draftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: gate.encounterVersion },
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
    expect(draftResponse.status).toBe(200)
    const syntheticCaseIdForIssue = (runtime.database.driver.prepare(`
      SELECT case_id FROM synthetic_case_materialization
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND outpatient_case_id = ?
    `).get(started.caseId) as { case_id: string }).case_id
    const truthRowForIssue = runtime.database.driver.prepare(`
      SELECT hidden_resources_json FROM synthetic_case_truth
      WHERE workspace_id = 'workspace-demo' AND case_id = ?
    `).get(syntheticCaseIdForIssue) as { hidden_resources_json: string }
    runtime.database.driver.prepare(`
      UPDATE synthetic_case_truth SET hidden_resources_json = ?
      WHERE workspace_id = 'workspace-demo' AND case_id = ?
    `).run(
      JSON.stringify((JSON.parse(truthRowForIssue.hidden_resources_json) as Array<{ resource: { resourceType: string } }>)
        .filter(item => item.resource.resourceType !== 'Observation')),
      syntheticCaseIdForIssue,
    )

    const issueResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: gate.encounterVersion },
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(issueResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await issueResponse.json())).toMatchObject({
      error: { code: 'CATALOG_CONFLICT' },
    })

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )

    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      laboratoryRequests: { reportingSupported: expect.any(Boolean) },
    })
  })

  it('persists an idempotent doctor acknowledgement without changing the signed report', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-acknowledgement-http-'))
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
    const { doctorCookie, request, started } = await createIndependentReportedLaboratoryRequest(
      runtime,
      password,
    )
    const body = {
      expectedVersions: {
        [`DiagnosticReport/${request.report.diagnosticReportId}`]: '1',
      },
      input: { expectedRequestVersion: request.version },
    }
    const acknowledge = () => runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report?.diagnosticReportId}/actions/acknowledge`,
      {
        body: JSON.stringify(body),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    const response = await acknowledge()
    expect(response.status).toBe(200)
    const first = acknowledgeLaboratoryReportResponseSchema.parse(await response.json())
    expect(first.data).toMatchObject({
      diagnosticReportId: request.report.diagnosticReportId,
      requestId: request.id,
      requestVersion: request.version + 1,
      status: 'acknowledged',
    })
    expect(first.effects).toEqual([{
      kind: 'created',
      reference: `ReportAcknowledgement/${first.data.acknowledgementId}`,
      versionId: '1',
    }])

    const duplicate = await acknowledge()
    expect(duplicate.status).toBe(200)
    const replay = acknowledgeLaboratoryReportResponseSchema.parse(await duplicate.json())
    expect(replay.data).toEqual(first.data)
    expect(replay.effects).toEqual([])

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      laboratoryRequests: {
        requests: [expect.objectContaining({
          id: request.id,
          report: expect.objectContaining({
            acknowledgement: expect.objectContaining({
              acknowledgedAt: first.data.acknowledgedAt,
              id: first.data.acknowledgementId,
            }),
            diagnosticReportId: request.report.diagnosticReportId,
            status: 'final',
          }),
          status: 'acknowledged',
          version: request.version + 1,
        })],
      },
    })
    const reportResponse = await runtime.app.request(
      `/fhir/R5/DiagnosticReport/${request.report.diagnosticReportId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await reportResponse.json())).toMatchObject({
      meta: { versionId: '1' },
      status: 'final',
    })
  })

  it('scopes laboratory commands and views to laboratory requests while completion counts every request kind', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-request-kind-http-'))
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
    const { doctorCookie, request, started } = await createIndependentReportedLaboratoryRequest(
      runtime,
      password,
    )
    // 放射操作同样不能作用于检验申请。
    const imagingAcknowledgeResponse = await runtime.app.request(
      `/api/his/v1/imaging-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/acknowledge`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${request.report.diagnosticReportId}`]: '1',
          },
          input: { expectedRequestVersion: request.version },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(imagingAcknowledgeResponse.status).toBe(409)
    expect(await imagingAcknowledgeResponse.json()).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })

    // 以真实开立的申请构造另一类型的已出报告申请，确保 FHIR 资源与状态都真实存在。
    runtime.database.driver.prepare(`
      UPDATE laboratory_request SET request_kind = 'imaging', reference_json = NULL
      WHERE request_id = ?
    `).run(request.id)

    const acknowledgeResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/acknowledge`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${request.report.diagnosticReportId}`]: '1',
          },
          input: { expectedRequestVersion: request.version },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(acknowledgeResponse.status).toBe(409)
    expect(await acknowledgeResponse.json()).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    const detail = doctorCaseDetailSchema.parse(await detailResponse.json())
    expect(detail.laboratoryRequests?.requests.map(candidate => candidate.id))
      .not.toContain(request.id)

    const completionResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/completion`,
      { headers: { cookie: doctorCookie } },
    )
    expect(encounterCompletionPreviewSchema.parse(await completionResponse.json()).items)
      .toContainEqual(expect.objectContaining({
        code: 'required-reports-acknowledged',
        status: 'incomplete',
      }))
  })

  it('rejects acknowledgement while the laboratory report is not signed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-unsigned-laboratory-report-http-'))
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
    const { doctorCookie, request } = await createIndependentReportedLaboratoryRequest(
      runtime,
      password,
    )
    const report = runtime.fhir.read(
      { epoch: 'epoch-1', workspaceId: 'workspace-demo' },
      'DiagnosticReport',
      request.report.diagnosticReportId,
    )
    runtime.fhir.update(
      { epoch: 'epoch-1', workspaceId: 'workspace-demo' },
      { ...report, status: 'preliminary' },
      '1',
    )

    const response = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/acknowledge`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${request.report.diagnosticReportId}`]: '2',
          },
          input: { expectedRequestVersion: request.version },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect(response.status).toBe(409)
    expect(apiErrorSchema.parse(await response.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
  })

  it('rejects acknowledgement by a doctor who did not author the laboratory request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-report-owner-http-'))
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
    const { doctorCookie, request } = await createIndependentReportedLaboratoryRequest(
      runtime,
      password,
    )
    // W4-2：已阅权限改由访问裁决端口按当前生效主诊裁决，不再写死比对原开立医生；
    // 当原主诊已交班进入只读态（不再具备写权限）时，返回 403 ROLE_NOT_ALLOWED。
    runtime.database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = 'handed-off-readonly',
          ended_at = '2026-08-24T09:10:00+08:00',
          readonly_until = '2026-08-27T09:10:00.000Z'
      WHERE workspace_id = 'workspace-demo'
        AND epoch = 'epoch-1'
        AND practitioner_role_id = 'practitioner-role-outpatient-doctor'
        AND status = 'active'
    `).run()

    const response = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/acknowledge`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${request.report.diagnosticReportId}`]: '1',
          },
          input: { expectedRequestVersion: request.version },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect(response.status).toBe(403)
    expect(apiErrorSchema.parse(await response.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
  })

  it('creates a new immutable report chain while preserving the acknowledged report', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-report-correction-http-'))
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
    const { doctorCookie, request, started } = await createIndependentReportedLaboratoryRequest(
      runtime,
      password,
    )
    const acknowledgementResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/acknowledge`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${request.report.diagnosticReportId}`]: '1',
          },
          input: { expectedRequestVersion: request.version },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(acknowledgementResponse.status).toBe(200)
    const acknowledgement = acknowledgeLaboratoryReportResponseSchema.parse(
      await acknowledgementResponse.json(),
    )
    const correctedWhiteCellValue = 9.4
    const correctionBody = {
      expectedVersions: {
        [`DiagnosticReport/${request.report.diagnosticReportId}`]: '1',
      },
      input: {
        conclusion: '复核后白细胞计数位于参考范围内。',
        expectedRequestVersion: acknowledgement.data.requestVersion,
        reason: '复核仪器原始数据后更正白细胞计数。',
        results: request.report.results.map(result => ({
          code: result.code,
          value: result.code === '6690-2' ? correctedWhiteCellValue : result.value,
        })),
      },
    }
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const unauthorizedCorrectionResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/correct`,
      {
        body: JSON.stringify(correctionBody),
        headers: commandHeaders(registrarCookie),
        method: 'POST',
      },
    )
    expect(unauthorizedCorrectionResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await unauthorizedCorrectionResponse.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const administratorCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const staleCorrectionResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/correct`,
      {
        body: JSON.stringify({
          ...correctionBody,
          expectedVersions: {
            [`DiagnosticReport/${request.report.diagnosticReportId}`]: '999',
          },
        }),
        headers: commandHeaders(administratorCookie),
        method: 'POST',
      },
    )
    expect(staleCorrectionResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleCorrectionResponse.json())).toMatchObject({
      error: {
        code: 'LABORATORY_REQUEST_VERSION_CONFLICT',
        conflict: {
          currentStatus: 'acknowledged',
          currentVersion: request.report.diagnosticReportVersion,
          expectedVersion: '999',
          owner: 'laboratory-report',
          resource: `DiagnosticReport/${request.report.diagnosticReportId}`,
        },
      },
    })
    const correctionResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/correct`,
      {
        body: JSON.stringify(correctionBody),
        headers: commandHeaders(administratorCookie),
        method: 'POST',
      },
    )

    expect(correctionResponse.status).toBe(200)
    const correction = correctLaboratoryReportResponseSchema.parse(await correctionResponse.json())
    expect(correction.data).toMatchObject({
      previousDiagnosticReportId: request.report.diagnosticReportId,
      requestVersion: acknowledgement.data.requestVersion + 1,
      status: 'reported',
    })
    expect(correction.data.diagnosticReportId).not.toBe(request.report.diagnosticReportId)
    await expectCommandAudit(
      runtime,
      administratorCookie,
      correction.auditId,
      'laboratory-report.correct',
    )
    expectCommandAuditOutcomes(runtime, 'laboratory-report.correct', ['failed', 'success'])

    // W4-2：被新报告取代的旧报告（即使旧版本曾已阅）不能再被已阅，返回 409 WORKFLOW_CONFLICT。
    const supersededAcknowledgementResponse = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/acknowledge`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${request.report.diagnosticReportId}`]: '1',
          },
          input: { expectedRequestVersion: request.version },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(supersededAcknowledgementResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await supersededAcknowledgementResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    const detail = doctorCaseDetailSchema.parse(await detailResponse.json())
    const correctedRequest = detail.laboratoryRequests?.requests.find(item => item.id === request.id)
    expect(correctedRequest).toMatchObject({
      previousReports: [{
        acknowledgement: { id: acknowledgement.data.acknowledgementId },
        diagnosticReportId: request.report.diagnosticReportId,
        revisionNumber: 1,
        status: 'final',
      }],
      report: {
        diagnosticReportId: correction.data.diagnosticReportId,
        revisionNumber: 2,
        revisionOfDiagnosticReportId: request.report.diagnosticReportId,
        revisionReason: '复核仪器原始数据后更正白细胞计数。',
        status: 'corrected',
      },
      status: 'reported',
    })
    expect(correctedRequest?.report?.acknowledgement).toBeUndefined()
    expect(correctedRequest?.report?.results.find(result => result.code === '6690-2')).toMatchObject({
      value: correctedWhiteCellValue,
    })
    expect(correctedRequest?.previousReports[0]?.results.find(
      result => result.code === '6690-2',
    )).toMatchObject({ value: 11.2 })

    const oldReportResponse = await runtime.app.request(
      `/fhir/R5/DiagnosticReport/${request.report.diagnosticReportId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await oldReportResponse.json())).toMatchObject({
      meta: { versionId: '1' },
      status: 'final',
    })
    const reportSearchResponse = await runtime.app.request(
      `/fhir/R5/DiagnosticReport?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await reportSearchResponse.json())).toMatchObject({ total: 2 })
    const provenanceResponse = await runtime.app.request(
      `/fhir/R5/Provenance/${correction.data.provenanceId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await provenanceResponse.json())).toMatchObject({
      entity: expect.arrayContaining([{
        role: 'revision',
        what: { reference: `DiagnosticReport/${request.report.diagnosticReportId}` },
      }]),
      target: expect.arrayContaining([{
        reference: `DiagnosticReport/${correction.data.diagnosticReportId}`,
      }]),
    })
  })

  it('allows only one concurrent correction of the latest laboratory report', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-report-correction-cas-http-'))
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
    const { request } = await createIndependentReportedLaboratoryRequest(runtime, password)
    const administratorCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const correct = (value: number) => runtime.app.request(
      `/api/his/v1/laboratory-requests/${request.id}/reports/${request.report.diagnosticReportId}/actions/correct`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${request.report.diagnosticReportId}`]: '1',
          },
          input: {
            conclusion: `并发复核结果 ${value}。`,
            expectedRequestVersion: request.version,
            reason: `并发更正值 ${value}。`,
            results: request.report.results.map(result => ({
              code: result.code,
              value: result.code === '6690-2' ? value : result.value,
            })),
          },
        }),
        headers: commandHeaders(administratorCookie),
        method: 'POST',
      },
    )

    const responses = await Promise.all([correct(9.3), correct(9.4)])
    expect(responses.map(response => response.status).toSorted()).toEqual([200, 409])
    const rejected = responses.find(response => response.status === 409)
    if (rejected === undefined) throw new Error('A stale correction was not rejected')
    expect(apiErrorSchema.parse(await rejected.json())).toMatchObject({
      error: {
        code: 'LABORATORY_REQUEST_VERSION_CONFLICT',
        conflict: {
          currentStatus: 'reported',
          currentVersion: String(request.version + 1),
          expectedVersion: String(request.version),
          owner: 'laboratory-report',
          resource: `DiagnosticReport/${request.report.diagnosticReportId}`,
        },
        message: `The laboratory request is "reported" at version ${request.version + 1}; expected version ${request.version}`,
      },
    })
    const accepted = responses.find(response => response.status === 200)
    if (accepted === undefined) throw new Error('A current correction was not accepted')
    const correction = correctLaboratoryReportResponseSchema.parse(await accepted.json())
    await expectCommandAudit(
      runtime,
      administratorCookie,
      correction.auditId,
      'laboratory-report.correct',
    )
    expectCommandAuditOutcomes(runtime, 'laboratory-report.correct', ['success', 'failed'])
  })

  it('recovers an independent laboratory report after restart and creates its FHIR results once', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-report-restart-http-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'clinmesh.sqlite')
    const password = `Test-${randomUUID()}-Aa1!`
    const runtimeOptions = {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: password,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply' as const,
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    }
    const initialRuntime = await createClinMeshRuntime(runtimeOptions)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(initialRuntime, password)
    const gate = await satisfyOutpatientOrderPrerequisites(initialRuntime, doctorCookie, started.caseId)
    const expectedVersions = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
    const draftResponse = await initialRuntime.app.request(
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
    const issueResponse = await initialRuntime.app.request(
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
    await payIndependentLaboratoryRequest(initialRuntime, password, started.caseId, issued)
    expect(await dispatchAfterQualityChecks(initialRuntime)).toMatchObject({
      kind: 'laboratory.accept-request',
      status: 'completed',
    })
    expect(await dispatchAfterQualityChecks(initialRuntime)).toMatchObject({
      kind: 'laboratory.start-request',
      status: 'completed',
    })
    expect(initialRuntime.database.driver.prepare(`
      SELECT kind, status FROM outbox_event
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
        AND kind = 'laboratory.report-request'
    `).get()).toEqual({ kind: 'laboratory.report-request', status: 'queued' })
    await initialRuntime.close()

    const restartedRuntime = await createClinMeshRuntime(runtimeOptions)
    runtimes.push(restartedRuntime)
    expect(await dispatchAfterQualityChecks(restartedRuntime)).toMatchObject({
      kind: 'laboratory.report-request',
      status: 'completed',
    })
    expect(await dispatchAfterQualityChecks(restartedRuntime)).toBeUndefined()

    const restartedDoctorCookie = await signIn(
      restartedRuntime,
      'doctor@demo.clinmesh.local',
      password,
    )
    const detailResponse = await restartedRuntime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    const detail = doctorCaseDetailSchema.parse(await detailResponse.json())
    expect(detail.laboratoryRequests?.reportingSupported).toBe(true)
    const reported = detail.laboratoryRequests?.requests.find(request => request.id === issued.id)
    expect(reported).toMatchObject({
      report: {
        conclusion: '白细胞计数 11.2 10^9/L',
        issuedAt: '2026-08-24T09:00:00+08:00',
        results: [{
          code: '6690-2',
          display: '白细胞计数',
          interpretation: 'high',
          referenceRange: { high: 9.5, low: 3.5, text: '3.5-9.5 x10^9/L' },
          unit: {
            code: '10*9/L',
            display: '10^9/L',
            system: 'http://unitsofmeasure.org',
          },
          value: 11.2,
        }],
        status: 'final',
      },
      serviceRequestVersion: '2',
      status: 'reported',
      taskVersion: '4',
      version: 4,
    })
    if (reported?.report === undefined) throw new Error('Laboratory report was not projected')

    const serviceRequestResponse = await restartedRuntime.app.request(
      `/fhir/R5/ServiceRequest/${reported.serviceRequestId}`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    expect(fhirResourceSchema.parse(await serviceRequestResponse.json())).toMatchObject({
      encounter: { reference: `Encounter/${started.encounterId}` },
      meta: { versionId: '2' },
      status: 'completed',
      subject: { reference: `Patient/${started.patientId}` },
    })
    const taskResponse = await restartedRuntime.app.request(
      `/fhir/R5/Task/${reported.taskId}`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    expect(fhirResourceSchema.parse(await taskResponse.json())).toMatchObject({
      focus: { reference: `ServiceRequest/${reported.serviceRequestId}` },
      meta: { versionId: '4' },
      status: 'completed',
    })
    const reportResponse = await restartedRuntime.app.request(
      `/fhir/R5/DiagnosticReport/${reported.report.diagnosticReportId}`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    const report = fhirResourceSchema.parse(await reportResponse.json())
    const observationReferences = reported.report.results.map(
      result => `Observation/${result.observationId}`,
    )
    expect(report).toMatchObject({
      basedOn: [{ reference: `ServiceRequest/${reported.serviceRequestId}` }],
      encounter: { reference: `Encounter/${started.encounterId}` },
      issued: '2026-08-24T09:00:00+08:00',
      result: observationReferences.map(reference => ({ reference })),
      specimen: [{ reference: `Specimen/${reported.report.specimenId}` }],
      status: 'final',
      subject: { reference: `Patient/${started.patientId}` },
    })
    for (const result of reported.report.results) {
      if (typeof result.value !== 'number' || !('unit' in result)) {
        throw new Error('Expected a quantitative result')
      }
      const observationResponse = await restartedRuntime.app.request(
        `/fhir/R5/Observation/${result.observationId}`,
        { headers: { cookie: restartedDoctorCookie } },
      )
      expect(fhirResourceSchema.parse(await observationResponse.json())).toMatchObject({
        basedOn: [{ reference: `ServiceRequest/${reported.serviceRequestId}` }],
        encounter: { reference: `Encounter/${started.encounterId}` },
        interpretation: [{ coding: [{
          code: result.interpretation === 'normal'
            ? 'N'
            : result.interpretation === 'high' ? 'H' : 'L',
        }] }],
        referenceRange: [{
          high: { value: result.referenceRange.high },
          low: { value: result.referenceRange.low },
          text: result.referenceRange.text,
        }],
        specimen: { reference: `Specimen/${reported.report.specimenId}` },
        status: 'final',
        subject: { reference: `Patient/${started.patientId}` },
        valueQuantity: {
          code: result.unit.code,
          system: result.unit.system,
          unit: result.unit.display,
          value: result.value,
        },
      })
    }

    const reportSearch = await restartedRuntime.app.request(
      `/fhir/R5/DiagnosticReport?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    expect(fhirBundleSchema.parse(await reportSearch.json())).toMatchObject({
      entry: [{ resource: { id: reported.report.diagnosticReportId } }],
      total: 1,
    })
    const provenanceSearch = await restartedRuntime.app.request(
      `/fhir/R5/Provenance?target=Specimen/${reported.report.specimenId}&_total=accurate`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    expect(fhirBundleSchema.parse(await provenanceSearch.json())).toMatchObject({
      entry: [{
        resource: {
          target: expect.arrayContaining([{
            reference: `Specimen/${reported.report.specimenId}`,
          }]),
        },
      }],
      total: 1,
    })
    const observationSearch = await restartedRuntime.app.request(
      `/fhir/R5/Observation?encounter=Encounter/${started.encounterId}&_count=100&_total=accurate`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    const observationBundle = fhirBundleSchema.parse(await observationSearch.json())
    expect(observationBundle.entry?.map(entry => entry.resource?.id)).toEqual(
      expect.arrayContaining(reported.report.results.map(result => result.observationId)),
    )
    const serviceRequestHistory = await restartedRuntime.app.request(
      `/fhir/R5/ServiceRequest/${reported.serviceRequestId}/_history`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    expect(fhirBundleSchema.parse(await serviceRequestHistory.json())).toMatchObject({
      entry: [
        { resource: { meta: { versionId: '2' }, status: 'completed' } },
        { resource: { meta: { versionId: '1' }, status: 'active' } },
      ],
      total: 2,
      type: 'history',
    })

    const duplicate = restartedRuntime.workflow.reportLaboratoryRequest({
      context: {
        actorId: 'actor-lis-system',
        epoch: 'epoch-1',
        organizationId: 'organization-clinmesh',
        roleCode: 'lis-system',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      eventId: randomUUID(),
      requestId: reported.id,
    })
    expect(duplicate).toMatchObject({
      data: {
        diagnosticReportId: reported.report.diagnosticReportId,
        requestId: reported.id,
        status: 'reported',
      },
      effects: [],
    })
    const reportsAfterDuplicate = await restartedRuntime.app.request(
      `/fhir/R5/DiagnosticReport?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: restartedDoctorCookie } },
    )
    expect(fhirBundleSchema.parse(await reportsAfterDuplicate.json())).toMatchObject({ total: 1 })
    expect(reported).not.toHaveProperty('acknowledgement')
    expect(restartedRuntime.database.driver.prepare(`
      SELECT status, acknowledged_at FROM laboratory_request
      WHERE workspace_id = ? AND epoch = ? AND request_id = ?
    `).get('workspace-demo', 'epoch-1', reported.id)).toEqual({
      acknowledged_at: null,
      status: 'reported',
    })
  })

  it('reports only an in-progress formal request and deduplicates a different delivery event', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-laboratory-report-guards-http-'))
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
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
    const expectedVersions = { [`Encounter/${started.encounterId}`]: gate.encounterVersion }
    const draftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            catalogItemId: 'lab-crp',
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
    const systemContext = {
      actorId: 'actor-lis-system',
      epoch: 'epoch-1',
      organizationId: 'organization-clinmesh',
      roleCode: 'lis-system',
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    }
    const report = () => runtime.workflow.reportLaboratoryRequest({
      context: systemContext,
      eventId: randomUUID(),
      requestId: issued.id,
    })

    expect(report).toThrow('Only an in-progress laboratory request can be reported')
    await payIndependentLaboratoryRequest(runtime, password, started.caseId, issued)
    expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({
      kind: 'laboratory.accept-request',
      status: 'completed',
    })
    expect(report).toThrow('Only an in-progress laboratory request can be reported')
    expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({
      kind: 'laboratory.start-request',
      status: 'completed',
    })

    const resultFact = z.object({ value_json: z.string() }).strict().parse(
      runtime.database.driver.prepare(`
        SELECT value_json FROM scenario_hidden_fact
        WHERE workspace_id = ? AND epoch = ? AND fact_code = 'laboratory-results'
      `).get('workspace-demo', 'epoch-1'),
    )
    runtime.database.driver.prepare(`
      DELETE FROM scenario_hidden_fact
      WHERE workspace_id = ? AND epoch = ? AND fact_code = 'laboratory-results'
    `).run('workspace-demo', 'epoch-1')
    expect(report).toThrow('The laboratory result fact is unavailable')
    const reportsWhileFactMissing = await runtime.app.request(
      `/fhir/R5/DiagnosticReport?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await reportsWhileFactMissing.json())).toMatchObject({ total: 0 })
    runtime.database.driver.prepare(`
      INSERT INTO scenario_hidden_fact (workspace_id, epoch, fact_code, value_json)
      VALUES (?, ?, 'laboratory-results', ?)
    `).run('workspace-demo', 'epoch-1', resultFact.value_json)

    const firstReport = report()
    expect(firstReport).toMatchObject({
      data: { requestId: issued.id, status: 'reported' },
      effects: expect.arrayContaining([
        expect.objectContaining({
          kind: 'created',
          reference: expect.stringMatching(/^Observation\//),
        }),
        expect.objectContaining({
          kind: 'created',
          reference: expect.stringMatching(/^DiagnosticReport\//),
        }),
        expect.objectContaining({
          kind: 'updated',
          reference: `ServiceRequest/${issued.serviceRequestId}`,
        }),
        expect.objectContaining({
          kind: 'updated',
          reference: `Task/${issued.taskId}`,
        }),
      ]),
    })
    expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({
      kind: 'laboratory.report-request',
      status: 'completed',
    })
    expect(await dispatchAfterQualityChecks(runtime)).toBeUndefined()

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    const detail = doctorCaseDetailSchema.parse(await detailResponse.json())
    expect(detail.laboratoryRequests?.requests).toContainEqual(expect.objectContaining({
      id: issued.id,
      report: expect.objectContaining({
        conclusion: 'C 反应蛋白升高。',
        results: [expect.objectContaining({
          code: '1988-5',
          interpretation: 'high',
          referenceRange: { high: 8, low: 0, text: '0-8 mg/L' },
          unit: {
            code: 'mg/L',
            display: 'mg/L',
            system: 'http://unitsofmeasure.org',
          },
          value: 18.6,
        })],
      }),
      status: 'reported',
      version: 4,
    }))
    const reports = await runtime.app.request(
      `/fhir/R5/DiagnosticReport?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    const observations = await runtime.app.request(
      `/fhir/R5/Observation?encounter=Encounter/${started.encounterId}&_count=100&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await reports.json())).toMatchObject({ total: 1 })
    expect(fhirBundleSchema.parse(await observations.json())).toMatchObject({ total: 2 })
  })


  it('recovers a paid LIS task after restart and creates one final structured report for revisit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-lis-restart-http-'))
    temporaryDirectories.push(directory)
    const databasePath = join(directory, 'clinmesh.sqlite')
    const password = `Test-${randomUUID()}-Aa1!`
    const runtimeOptions = {
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: password,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply' as const,
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    }
    const initialRuntime = await createClinMeshRuntime(runtimeOptions)
    const paidCase = await createPaidLabCase(initialRuntime, password)
    await initialRuntime.close()

    const restartedRuntime = await createClinMeshRuntime(runtimeOptions)
    runtimes.push(restartedRuntime)
    const dispatchResult = await restartedRuntime.dispatcher.dispatchOnce()
    expect(dispatchResult).toMatchObject({ kind: 'lis.process-order', status: 'completed' })
    expect(await restartedRuntime.dispatcher.dispatchOnce()).toBeUndefined()

    const doctorCookie = await signIn(restartedRuntime, 'doctor@demo.clinmesh.local', password)
    const queueResponse = await restartedRuntime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
      headers: { cookie: doctorCookie },
    })
    expect(queueResponse.status).toBe(200)
    const queue = doctorQueueSchema.parse(await queueResponse.json())
    expect(queue.items).toEqual([expect.objectContaining({
      caseId: paidCase.caseId,
      encounterId: paidCase.registration.encounterId,
      status: 'awaiting-revisit',
    })])

    const reportResponse = await restartedRuntime.app.request(
      `/fhir/R5/DiagnosticReport/${queue.items[0]?.diagnosticReportId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(reportResponse.status).toBe(200)
    expect(fhirResourceSchema.parse(await reportResponse.json())).toMatchObject({
      encounter: { reference: `Encounter/${paidCase.registration.encounterId}` },
      result: [expect.any(Object), expect.any(Object)],
      status: 'final',
      subject: { reference: `Patient/${paidCase.patient.id}` },
    })

    for (const [resourceType, total] of [
      ['Specimen', 1],
      ['Observation', 3],
      ['DiagnosticReport', 1],
    ] as const) {
      const response = await restartedRuntime.app.request(
        `/fhir/R5/${resourceType}?_total=accurate`,
        { headers: { cookie: doctorCookie } },
      )
      expect(fhirBundleSchema.parse(await response.json())).toMatchObject({ total })
    }

    const duplicate = restartedRuntime.workflow.processLisOrder({
      context: {
        actorId: 'actor-lis-system',
        epoch: 'epoch-1',
        organizationId: 'organization-clinmesh',
        roleCode: 'lis-system',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      eventId: randomUUID(),
      payload: {
        caseId: paidCase.caseId,
        encounterId: paidCase.registration.encounterId,
        patientId: paidCase.patient.id,
        serviceRequestId: paidCase.order.serviceRequestId,
      },
    })
    expect(duplicate.data).toMatchObject({
      diagnosticReportId: queue.items[0]?.diagnosticReportId,
      status: 'awaiting-revisit',
    })
    expect(duplicate.effects).toEqual([])
    for (const [resourceType, total] of [
      ['Specimen', 1],
      ['Observation', 3],
      ['DiagnosticReport', 1],
    ] as const) {
      const response = await restartedRuntime.app.request(
        `/fhir/R5/${resourceType}?_total=accurate`,
        { headers: { cookie: doctorCookie } },
      )
      expect(fhirBundleSchema.parse(await response.json())).toMatchObject({ total })
    }
  })

  it('rejects an unpaid LIS result without leaving partial report facts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-unpaid-lis-http-'))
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
    const testCase = await createLabOrderedCase(runtime, password)

    expect(() => runtime.workflow.processLisOrder({
      context: {
        actorId: 'actor-lis-system',
        epoch: 'epoch-1',
        organizationId: 'organization-clinmesh',
        roleCode: 'lis-system',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      eventId: randomUUID(),
      payload: {
        caseId: testCase.caseId,
        encounterId: testCase.registration.encounterId,
        patientId: testCase.patient.id,
        serviceRequestId: testCase.order.serviceRequestId,
      },
    })).toThrow('paid laboratory request is not available')
    const reports = await runtime.app.request('/fhir/R5/DiagnosticReport?_total=accurate', {
      headers: { cookie: testCase.doctorCookie },
    })
    const specimens = await runtime.app.request('/fhir/R5/Specimen?_total=accurate', {
      headers: { cookie: testCase.doctorCookie },
    })
    expect(fhirBundleSchema.parse(await reports.json())).toMatchObject({ total: 0 })
    expect(fhirBundleSchema.parse(await specimens.json())).toMatchObject({ total: 0 })
  })

  it('retries the real LIS handler after a persisted transient failure', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-lis-retry-http-'))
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
    const testCase = await createPaidLabCase(runtime, password)
    const processLisOrder = runtime.workflow.processLisOrder.bind(runtime.workflow)
    const handler = vi.spyOn(runtime.workflow, 'processLisOrder')
      .mockImplementationOnce(() => { throw new Error('injected transient LIS failure') })
      .mockImplementation(processLisOrder)

    expect(await runtime.dispatcher.dispatchOnce()).toMatchObject({
      attempt: 1,
      kind: 'lis.process-order',
      status: 'failed',
    })
    runtime.database.driver.prepare(`
      UPDATE outbox_event SET next_attempt_at = '1970-01-01T00:00:00.000Z'
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
        AND kind = 'lis.process-order' AND status = 'failed'
    `).run()
    expect(await runtime.dispatcher.dispatchOnce()).toMatchObject({
      attempt: 2,
      kind: 'lis.process-order',
      status: 'completed',
    })
    handler.mockRestore()
    const reportResponse = await runtime.app.request('/fhir/R5/DiagnosticReport?_total=accurate', {
      headers: { cookie: testCase.doctorCookie },
    })
    expect(fhirBundleSchema.parse(await reportResponse.json())).toMatchObject({ total: 1 })
  })

  it('isolates a claimed LIS result that arrives after an Epoch reset', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-lis-old-epoch-http-'))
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
    await createPaidLabCase(runtime, password)
    const claim = runtime.dispatcher.claimNext()
    if (claim === undefined) throw new Error('Paid laboratory order did not create an LIS event')

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const resetResponse = await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      {
        body: '{}',
        headers: commandHeaders(adminCookie),
        method: 'POST',
      },
    )
    expect(resetResponse.status).toBe(200)
    expect(scenarioCommandResponseSchema.parse(await resetResponse.json())).toMatchObject({
      data: { epoch: 'epoch-2', scenarioRunId: 'scenario-run-2' },
    })

    const payload = claim.payload as {
      caseId: string
      encounterId: string
      patientId: string
      serviceRequestId: string
    }
    expect(() => runtime.workflow.processLisOrder({
      context: {
        actorId: 'actor-lis-system',
        epoch: claim.epoch,
        organizationId: 'organization-clinmesh',
        roleCode: 'lis-system',
        scenarioRunId: claim.scenarioRunId,
        workspaceId: claim.workspaceId,
      },
      eventId: claim.eventId,
      payload,
    })).toThrowError(WorkspaceContextError)

    const oldContext = { epoch: claim.epoch, workspaceId: claim.workspaceId }
    expect(runtime.fhir.search(
      oldContext,
      'DiagnosticReport',
      new URLSearchParams('_total=accurate'),
    )).toMatchObject({ total: 0 })
    expect(new AuditQuery(runtime.database).list(oldContext)).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: 'lis.process-order', outcome: 'failed' }),
    ]))
    expect(runtime.database.driver.prepare(`
      SELECT status FROM outbox_event
      WHERE workspace_id = ? AND epoch = ? AND event_id = ?
    `).get(claim.workspaceId, claim.epoch, claim.eventId)).toEqual({ status: 'abandoned' })
    expect(fhirBundleSchema.parse(await (await runtime.app.request('/fhir/R5/DiagnosticReport?_total=accurate', {
      headers: { cookie: adminCookie },
    })).json())).toMatchObject({ total: 0 })
    expect(fhirBundleSchema.parse(await (await runtime.app.request('/fhir/R5/AuditEvent?_total=accurate', {
      headers: { cookie: adminCookie },
    })).json())).toMatchObject({ total: 0 })
  })

  it('runs the persistent LIS dispatcher from the live runtime without a manual test hook', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-live-dispatch-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      autoDispatchIntervalMs: 10,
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
    const testCase = await createPaidLabCase(runtime, password)
    const deadline = Date.now() + 2_000
    let queueItem: { caseId: string; status: string } | undefined
    while (queueItem === undefined && Date.now() < deadline) {
      const response = await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
        headers: { cookie: testCase.doctorCookie },
      })
      queueItem = doctorQueueSchema.parse(await response.json()).items
        .find(item => item.caseId === testCase.caseId && item.status === 'awaiting-revisit')
      if (queueItem === undefined) await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(queueItem).toMatchObject({ caseId: testCase.caseId, status: 'awaiting-revisit' })
  })

  it('dispatches and reports hemoglobin from consultation fixture truth without duplicate charges (#983)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-hemoglobin-fixture-http-'))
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
      chatCompletionsProvider: {
        completeJson: async input => ({
          content: JSON.stringify(consultationPersona),
          model: input.model,
        }),
      },
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new ConsultationStubSyntheaProvider(),
    })
    runtimes.push(runtime)

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const actor = sessionContextSchema.parse(await (await runtime.app.request(
      '/api/auth/context',
      { headers: { cookie: adminCookie } },
    )).json()).actor
    const hemoglobinConcept = {
      code: '0100401A',
      display: '血红蛋白测定',
      id: 'wst-886:2026:0100401A',
      sourceLocator: 'synthetic:test:0100401A',
      system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/wst-886-2026',
      version: '2026',
    }
    const hemoglobinService = laboratoryServiceSnapshotSchema.parse({
      allowedIndicationCodes: ['clinical-assessment'],
      componentServiceIds: [],
      doctorOrderable: true,
      executingDepartmentId: 'department-laboratory',
      id: 'synthetic-outpatient-hemoglobin',
      localCode: '0100401A',
      nameZh: '血红蛋白测定',
      outpatientBilling: {
        currency: 'CNY',
        effectiveOn: '2026-08-24',
        id: 'synthetic-outpatient-hemoglobin-price',
        priceFen: 800,
        source: 'synthetic-hemoglobin-fixture',
        unit: '项目',
        version: 1,
      },
      priceFen: 800,
      referenceConcept: hemoglobinConcept,
      referenceReleaseId: 'synthetic-hemoglobin-release',
      reportDefinition: {
        conclusionTemplate: '血红蛋白测定结果已完成。',
        results: [{
          alternateCodings: [{ code: '718-7', system: 'http://loinc.org', version: '2.83' }],
          referenceConcept: hemoglobinConcept,
          referenceRange: { high: 150, low: 115, text: '115-150 g/L' },
          unit: { code: 'g/L', display: 'g/L', system: 'http://unitsofmeasure.org' },
          valueType: 'quantity',
        }],
      },
      serviceKind: 'laboratory',
      specimen: { code: 'whole-blood', display: '全血' },
      tatMinutes: 20,
      version: 1,
    })
    runtime.database.driver.prepare(`
      INSERT INTO hospital_service_catalog
        (workspace_id, epoch, service_id, code, name_zh, name_en, version, active, config_json)
      VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)
    `).run(
      actor.workspaceId,
      actor.epoch,
      hemoglobinService.id,
      hemoglobinService.localCode,
      hemoglobinService.nameZh,
      hemoglobinService.nameZh,
      JSON.stringify({ availableScopes: ['outpatient'], laboratoryService: hemoglobinService }),
    )

    const visit = await startConsultationCase(runtime, password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, visit.outpatientCaseId)
    const expectedVersions = { [`Encounter/${visit.encounterId}`]: gate.encounterVersion }

    const draftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            catalogItemId: hemoglobinService.id,
            expectedDraftVersion: 0,
            indicationCode: 'clinical-assessment',
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(draftResponse.status, await draftResponse.clone().text()).toBe(200)
    const draft = laboratoryRequestDraftResponseSchema.parse(await draftResponse.json()).data

    const issueResponse = await runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/laboratory-request/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: draft.draftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(issueResponse.status, await issueResponse.clone().text()).toBe(200)
    const issued = issueLaboratoryRequestResponseSchema.parse(await issueResponse.json()).data

    const queueItem = async (view = 'active') => {
      const response = await runtime.app.request('/api/his/v1/doctor/queue?view=' + view + '&pageSize=1', {
        headers: { cookie: doctorCookie },
      })
      return doctorQueueSchema.parse(await response.json()).items.find(item => item.caseId === visit.outpatientCaseId)
    }
    expect(await queueItem()).toMatchObject({ encounterId: visit.encounterId, investigationProgress: 'awaiting-payment' })
    expect((await queueItem('testing'))?.caseId).toBe(visit.outpatientCaseId)
    expect(await queueItem('reports-ready')).toBeUndefined()
    const payment = await payIndependentLaboratoryRequest(
      runtime,
      password,
      visit.outpatientCaseId,
      issued.request,
    )
    expect(payment.outcome).toBe('success')
    expect(await queueItem()).toMatchObject({ encounterId: visit.encounterId, investigationProgress: 'in-progress' })

    for (const kind of [
      'laboratory.accept-request',
      'laboratory.start-request',
      'laboratory.report-request',
    ]) {
      expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({ kind, status: 'completed' })
    }
    expect(await dispatchAfterQualityChecks(runtime)).toBeUndefined()

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(detailResponse.status).toBe(200)
    const request = doctorCaseDetailSchema.parse(await detailResponse.json())
      .laboratoryRequests?.requests.find(item => item.id === issued.request.id)

    expect(await queueItem()).toMatchObject({ encounterId: visit.encounterId, investigationProgress: 'reports-ready' })
    expect((await queueItem('reports-ready'))?.caseId).toBe(visit.outpatientCaseId)
    expect(await queueItem('testing')).toBeUndefined()
    expect(request?.status, request?.generationError?.code).toBe('reported')
    expect(request?.generationError).toBeUndefined()
    expect(request?.report?.results).toEqual([expect.objectContaining({
      code: '0100401A',
      interpretation: 'normal',
      unit: { code: 'g/L', display: 'g/L', system: 'http://unitsofmeasure.org' },
      value: 135,
    })])

    const observationId = request?.report?.results[0]?.observationId
    expect(observationId).toBeTruthy()
    const observationResponse = await runtime.app.request(
      `/fhir/R5/Observation/${observationId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(observationResponse.status).toBe(200)
    expect(fhirResourceSchema.parse(await observationResponse.json())).toMatchObject({
      status: 'final',
      valueQuantity: {
        code: 'g/L',
        system: 'http://unitsofmeasure.org',
        unit: 'g/L',
        value: 135,
      },
    })

    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const billingResponse = await runtime.app.request(
      `/api/his/v1/billing/cases/${visit.outpatientCaseId}`,
      { headers: { cookie: cashierCookie } },
    )
    expect(billingResponse.status).toBe(200)
    const billing = billingCaseSchema.parse(await billingResponse.json())
    const matchingCharges = billing.charges.filter(charge => charge.requestId === issued.request.id)
    expect(matchingCharges).toHaveLength(1)
    expect(matchingCharges[0]).toMatchObject({
      amountFen: 800,
      paidFen: 800,
      remainingFen: 0,
      status: 'paid',
    })

    const chargeItemBundle = fhirBundleSchema.parse(await (await runtime.app.request(
      `/fhir/R5/ChargeItem?encounter=Encounter/${visit.encounterId}&_total=accurate`,
      { headers: { cookie: cashierCookie } },
    )).json())
    expect(chargeItemBundle.total).toBe(billing.charges.length)
    const labChargeItems = (chargeItemBundle.entry ?? []).filter(entry => (
      entry.resource?.id === matchingCharges[0]?.chargeItemId
    ))
    expect(labChargeItems).toHaveLength(1)

    const paymentTransactions = billing.payments.filter(item => item.chargeItemId === matchingCharges[0]?.chargeItemId)
    expect(paymentTransactions).toHaveLength(1)
    expect(paymentTransactions[0]).toMatchObject({
      amountFen: 800,
      outcome: 'success',
    })

    const outboxRows = runtime.database.driver.prepare(`
      SELECT kind, status, attempt
      FROM outbox_event
      WHERE workspace_id = ? AND epoch = ?
        AND kind IN ('laboratory.accept-request', 'laboratory.start-request', 'laboratory.report-request')
        AND json_extract(payload_json, '$.requestId') = ?
      ORDER BY kind
    `).all(actor.workspaceId, actor.epoch, issued.request.id)
    expect(outboxRows).toEqual([
      { attempt: 1, kind: 'laboratory.accept-request', status: 'completed' },
      { attempt: 1, kind: 'laboratory.report-request', status: 'completed' },
      { attempt: 1, kind: 'laboratory.start-request', status: 'completed' },
    ])
  })

})
