import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fhirDocumentBundleSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  sendConsultationMessageResponseSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentRevisionResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema,
  sessionContextSchema,
  startVisitResponseSchema,
} from '@clinmesh/contracts/his'
import {
  afterEach,
  describe,
  expect,
  it,
} from 'vitest'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import {
  structuredClinicalDocument,
  revisedStructuredClinicalDocument,
  signIn,
  commandHeaders,
  expectCommandAudit,
  expectCommandAuditOutcomes,
  QueuePersonaProvider,
  StubSyntheaProvider,
  startSyntheticPatientConsultation,
  createSignedStructuredClinicalDocument,
  createTriagedCase,
  createRevisitDraftCase,
  createOutpatientWorkflowHarness,
} from './fixtures/outpatient-workflow-http-helpers.ts'

describe('outpatient workflow HTTP contract: clinical documents and consultation dialogue', () => {
  const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()

  afterEach(cleanup)

  it('freezes patient dialogue and restores it separately from clinical drafts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-consultation-record-http-'))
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
    const initialDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await initialDetailResponse.json())).toMatchObject({
      consultation: {
        turns: [
          expect.objectContaining({ sequence: 1, source: 'persona-opening' }),
          expect.objectContaining({ messageText: '您哪里不舒服？', sequence: 2 }),
          expect.objectContaining({ sequence: 3, speaker: 'patient', source: 'patient-agent' }),
        ],
        version: 4,
      },
    })

    const beforeAskDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const beforeAskVersion = beforeAskDetail.consultation?.version
    if (beforeAskVersion === undefined) throw new Error('Consultation was unavailable')
    const askResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/ask-consultation-question`, {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${started.encounterId}`]: started.encounterVersion,
            [`Task/${started.queueTaskId}`]: started.taskVersion,
          },
          input: {
            expectedConsultationVersion: beforeAskVersion,
            message: '什么时候开始不舒服？',
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect(askResponse.status).toBe(200)
    expect(sendConsultationMessageResponseSchema.parse(await askResponse.json()).data).toMatchObject({
      caseId: started.caseId,
      consultationVersion: 6,
      doctorTurn: {
        messageText: '什么时候开始不舒服？',
        sequence: 4,
        speaker: 'doctor',
      },
      patientTurn: {
        messageText: '我就是头晕，别的没什么不舒服。',
        personaRevision: 1,
        sequence: 5,
        speaker: 'patient',
        source: 'patient-agent',
      },
    })
    const restoredDoctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const restoredDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: restoredDoctorCookie } },
    )
    const restoredDetail = doctorCaseDetailSchema.parse(await restoredDetailResponse.json())
    expect(restoredDetail).toMatchObject({
      consultation: {
        turns: [
          expect.objectContaining({ sequence: 1, source: 'persona-opening' }),
          expect.objectContaining({ messageText: '您哪里不舒服？', sequence: 2 }),
          expect.objectContaining({ sequence: 3, source: 'patient-agent' }),
          expect.objectContaining({ messageText: '什么时候开始不舒服？', sequence: 4 }),
          expect.objectContaining({ messageText: '我就是头晕，别的没什么不舒服。', sequence: 5 }),
        ],
        version: 6,
      },
    })
    expect(restoredDetail.drafts).toBeUndefined()
  })

  it('restores the structured Clinical Document draft and rejects a stale version without overwriting it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-document-draft-http-'))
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
    const saveDraft = (document: typeof structuredClinicalDocument, expectedDraftVersion: number) => (
      runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
        {
          body: JSON.stringify({
            expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
            input: { document, expectedDraftVersion },
          }),
          headers: commandHeaders(doctorCookie),
          method: 'PUT',
        },
      )
    )

    const incompleteResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: {
            document: { ...structuredClinicalDocument, followUp: undefined },
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(incompleteResponse.status).toBe(400)
    expect(apiErrorSchema.parse(await incompleteResponse.json())).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    })

    const savedResponse = await saveDraft(structuredClinicalDocument, 0)
    expect(savedResponse.status).toBe(200)
    expect(clinicalDocumentDraftResponseSchema.parse(await savedResponse.json()).data).toEqual({
      caseId: started.caseId,
      draftVersion: 1,
    })

    const staleResponse = await saveDraft({
      ...structuredClinicalDocument,
      assessment: '这一份旧编辑不能覆盖已保存内容。',
    }, 0)
    expect(staleResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleResponse.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'WORKFLOW_CONFLICT',
        message: 'The Clinical Document draft version has changed',
      },
    })

    const restoredDoctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: restoredDoctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      clinicalDocument: {
        draft: {
          ...structuredClinicalDocument,
          updatedAt: '2026-08-24T09:00:00+08:00',
          version: 1,
        },
        signed: [],
      },
    })
  })

  it('previews and signs an immutable structured Clinical Document without completing the Encounter', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-document-sign-http-'))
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
    expect(previewResponse.status).toBe(200)
    const preview = clinicalDocumentSignPreviewResponseSchema.parse(await previewResponse.json())
    expect(preview.data.document.content).toEqual(structuredClinicalDocument)

    const updatedDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { document: revisedStructuredClinicalDocument, expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(updatedDraftResponse.status).toBe(200)
    expect(clinicalDocumentDraftResponseSchema.parse(
      await updatedDraftResponse.json(),
    ).data.draftVersion).toBe(2)

    const staleSignResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/sign`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            commitToken: preview.data.commitToken,
            previewId: preview.data.previewId,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(staleSignResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleSignResponse.json())).toMatchObject({
      error: { message: 'The Clinical Document draft version has changed' },
    })

    const currentPreviewResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/preview-sign`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 2 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(currentPreviewResponse.status).toBe(200)
    const currentPreview = clinicalDocumentSignPreviewResponseSchema.parse(
      await currentPreviewResponse.json(),
    )
    expect(currentPreview.data.document.content).toEqual(revisedStructuredClinicalDocument)

    const signIdempotencyKey = randomUUID()
    const sign = () => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/sign`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            commitToken: currentPreview.data.commitToken,
            previewId: currentPreview.data.previewId,
          },
        }),
        headers: commandHeaders(doctorCookie, signIdempotencyKey),
        method: 'POST',
      },
    )
    const signedResponse = await sign()
    expect(signedResponse.status).toBe(200)
    const signed = clinicalDocumentSignResponseSchema.parse(await signedResponse.json())
    expect(clinicalDocumentSignResponseSchema.parse(await (await sign()).json())).toEqual(signed)

    const compositionResponse = await runtime.app.request(
      `/fhir/R5/Composition/${signed.data.compositionId}`,
      { headers: { cookie: doctorCookie } },
    )
    const composition = fhirResourceSchema.parse(await compositionResponse.json())
    expect(composition).toMatchObject({
      encounter: { reference: `Encounter/${started.encounterId}` },
      meta: { versionId: '1' },
      status: 'final',
      title: '门诊结构化病历',
    })
    expect(composition.section).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: expect.objectContaining({
          coding: expect.arrayContaining([expect.objectContaining({ code: 'chief-complaint' })]),
        }),
        title: '主诉',
      }),
      expect.objectContaining({
        code: expect.objectContaining({
          coding: expect.arrayContaining([expect.objectContaining({ code: 'follow-up' })]),
        }),
        title: '随访',
      }),
    ]))
    const bundleResponse = await runtime.app.request(
      `/fhir/R5/Bundle/${signed.data.bundleId}`,
      { headers: { cookie: doctorCookie } },
    )
    const documentBundle = fhirDocumentBundleSchema.parse(await bundleResponse.json())
    expect(documentBundle).toMatchObject({
      identifier: {
        system: 'https://caizongyuan.github.io/clinmesh/fhir/identifier/clinical-document-bundle',
        value: signed.data.bundleId,
      },
      type: 'document',
    })
    const documentEntries = documentBundle.entry
    expect(documentEntries[0]?.resource).toMatchObject({
      id: signed.data.compositionId,
      resourceType: 'Composition',
    })
    expect(documentEntries.map(entry => (
      `${entry.resource.resourceType}/${entry.resource.id}`
    )).toSorted()).toEqual([
      `Composition/${signed.data.compositionId}`,
      `Encounter/${started.encounterId}`,
      'Location/location-outpatient',
      'Location/location-outpatient-doctor',
      'Organization/organization-clinmesh',
      `Patient/${started.patientId}`,
      'Practitioner/practitioner-outpatient-doctor',
      'PractitionerRole/practitioner-role-outpatient-doctor',
    ].toSorted())
    const provenanceResponse = await runtime.app.request(
      `/fhir/R5/Provenance/${signed.data.provenanceId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await provenanceResponse.json())).toMatchObject({
      target: [
        { reference: `Composition/${signed.data.compositionId}` },
        { reference: `Bundle/${signed.data.bundleId}` },
      ],
    })
    const encounterResponse = await runtime.app.request(
      `/fhir/R5/Encounter/${started.encounterId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await encounterResponse.json())).toMatchObject({
      meta: { versionId: expect.stringMatching(/^\d+$/) },
      status: 'in-progress',
    })

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      clinicalDocument: {
        signed: [{
          bundleId: signed.data.bundleId,
          compositionId: signed.data.compositionId,
          compositionVersion: '1',
          content: revisedStructuredClinicalDocument,
          documentId: signed.data.documentId,
          provenanceId: signed.data.provenanceId,
          revisionNumber: 1,
          signedAt: '2026-08-24T09:00:00+08:00',
        }],
      },
    })

    const overwriteResponse = await runtime.app.request(
      `/fhir/R5/Composition/${signed.data.compositionId}`,
      {
        body: JSON.stringify({ resourceType: 'Composition', id: signed.data.compositionId }),
        headers: {
          'content-type': 'application/fhir+json',
          cookie: doctorCookie,
          'if-match': 'W/"1"',
        },
        method: 'PUT',
      },
    )
    expect(overwriteResponse.status).toBe(405)
  })

  it('rejects a structured Clinical Document preview after the Encounter version changes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-document-encounter-preview-http-'))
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
    const testCase = await createTriagedCase(runtime, password)
    const encounterId = testCase.registration.encounterId
    const unassignedPreview = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/clinical-document/actions/preview-sign`,
      {
        body: JSON.stringify({ expectedVersions: { [`Encounter/${encounterId}`]: '2' }, input: { expectedDraftVersion: 1 } }),
        headers: commandHeaders(testCase.doctorCookie), method: 'POST',
      },
    )
    expect(unassignedPreview.status).toBe(403)
    expect(apiErrorSchema.parse(await unassignedPreview.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const startResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/actions/start-first-visit`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: '2', [`Task/${testCase.triage.doctorTaskId}`]: '1' },
          input: {},
        }),
        headers: commandHeaders(testCase.doctorCookie), method: 'POST',
      },
    )
    expect(startVisitResponseSchema.parse(await startResponse.json()).data.encounterVersion).toBe('3')
    const previewExpectedVersions = { [`Encounter/${encounterId}`]: '3' }

    const draftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/clinical-document/draft`,
      {
        body: JSON.stringify({
          expectedVersions: previewExpectedVersions,
          input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'PUT',
      },
    )
    expect(clinicalDocumentDraftResponseSchema.parse(await draftResponse.json()).data.draftVersion).toBe(1)
    const previewResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/clinical-document/actions/preview-sign`,
      {
        body: JSON.stringify({
          expectedVersions: previewExpectedVersions,
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )
    const preview = clinicalDocumentSignPreviewResponseSchema.parse(await previewResponse.json()).data
    const session = await runtime.identity.resolveSessionContext(new Headers({ cookie: testCase.doctorCookie }))
    const encounter = runtime.fhir.read(session.actor, 'Encounter', encounterId)
    runtime.fhir.update(session.actor, { ...encounter, reason: [{ value: [{ concept: { text: '就诊原因已补充' } }] }] }, '3')

    const signResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/clinical-document/actions/sign`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: '4' },
          input: {
            commitToken: preview.commitToken,
            previewId: preview.previewId,
          },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(signResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await signResponse.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'WORKFLOW_CONFLICT',
        message: 'The Clinical Document signing preview context has changed',
      },
    })
  })

  it('rejects a structured Clinical Document preview in a different Actor context', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-document-actor-preview-http-'))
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
    const administratorCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const roleResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-outpatient-doctor' }),
      headers: {
        'content-type': 'application/json',
        cookie: administratorCookie,
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(sessionContextSchema.parse(await roleResponse.json()).actor.actorId).toBe('actor-administrator')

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
        headers: commandHeaders(administratorCookie),
        method: 'POST',
      },
    )
    expect(signResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await signResponse.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'WORKFLOW_CONFLICT',
        message: 'The Clinical Document signing preview context has changed',
      },
    })
  })

  it('expires a structured Clinical Document preview on real time while Virtual Time is frozen', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-document-preview-expiry-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    let securityTime = new Date('2026-08-25T00:00:00.000Z')
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      now: () => securityTime,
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
    expect(preview.expiresAt).toBe('2026-08-25T00:05:00.000Z')
    securityTime = new Date('2026-08-25T00:05:00.001Z')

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
    expect(signResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await signResponse.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'WORKFLOW_CONFLICT',
        message: 'The Clinical Document signing preview is unavailable',
      },
    })
  })

  it('rejects the legacy combined signing flow after a structured Clinical Document is signed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-mixed-clinical-sign-http-'))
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
    const testCase = await createRevisitDraftCase(runtime, password)
    const encounterId = testCase.registration.encounterId
    const encounterVersions = { [`Encounter/${encounterId}`]: '6' }
    const draftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/clinical-document/draft`,
      {
        body: JSON.stringify({
          expectedVersions: encounterVersions,
          input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'PUT',
      },
    )
    clinicalDocumentDraftResponseSchema.parse(await draftResponse.json())
    const structuredPreviewResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/clinical-document/actions/preview-sign`,
      {
        body: JSON.stringify({
          expectedVersions: encounterVersions,
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )
    const structuredPreview = clinicalDocumentSignPreviewResponseSchema.parse(
      await structuredPreviewResponse.json(),
    ).data
    const structuredSignResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/clinical-document/actions/sign`,
      {
        body: JSON.stringify({
          expectedVersions: encounterVersions,
          input: {
            commitToken: structuredPreview.commitToken,
            previewId: structuredPreview.previewId,
          },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(structuredSignResponse.status).toBe(200)
    clinicalDocumentSignResponseSchema.parse(await structuredSignResponse.json())

    const combinedPreviewResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/actions/preview-sign`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Condition/${testCase.draft.conditionId}`]: '1',
            [`Encounter/${encounterId}`]: '6',
            [`MedicationRequest/${testCase.draft.medicationRequestIds[0]}`]: '1',
            [`Task/${testCase.report.taskId}`]: '2',
          },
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
    expect(combinedPreviewResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await combinedPreviewResponse.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'WORKFLOW_CONFLICT',
        message: 'The Clinical Document is already signed',
      },
    })
  })

  it('revises only the latest signed Clinical Document and preserves the immutable version history', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-document-revision-http-'))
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
    const { doctorCookie, expectedVersions, signed, started } = await createSignedStructuredClinicalDocument(
      runtime,
      password,
    )

    const ordinarySaveResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { document: revisedStructuredClinicalDocument, expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(ordinarySaveResponse.status).toBe(200)
    expect(clinicalDocumentDraftResponseSchema.parse(await ordinarySaveResponse.json()).data).toMatchObject({
      caseId: started.caseId,
      draftVersion: 2,
    })
    const completionWhileRevisionPending = encounterCompletionPreviewSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/completion`,
        { headers: { cookie: doctorCookie } },
      )).json(),
    )
    expect(completionWhileRevisionPending.items.find(item => item.code === 'no-pending-drafts')).toMatchObject({
      status: 'incomplete',
      target: 'clinical-document',
    })

    const staleRevisionResponse = await runtime.app.request(
      `/api/his/v1/clinical-documents/${signed.compositionId}/actions/revise`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Composition/${signed.compositionId}`]: '999',
            ...expectedVersions,
          },
          input: {
            document: revisedStructuredClinicalDocument,
            reason: '验证过期病历版本反馈。',
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(staleRevisionResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleRevisionResponse.json())).toMatchObject({
      error: {
        code: 'WORKFLOW_CONFLICT',
        conflict: {
          currentStatus: 'signed',
          currentVersion: signed.compositionVersion,
          expectedVersion: '999',
          owner: 'clinical-document',
          resource: `Composition/${signed.compositionId}`,
        },
      },
    })

    const revisionIdempotencyKey = randomUUID()
    const revise = () => runtime.app.request(
      `/api/his/v1/clinical-documents/${signed.compositionId}/actions/revise`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Composition/${signed.compositionId}`]: signed.compositionVersion,
            ...expectedVersions,
          },
          input: {
            document: revisedStructuredClinicalDocument,
            reason: '复核检验结果后更正评估、处置和随访。',
          },
        }),
        headers: commandHeaders(doctorCookie, revisionIdempotencyKey),
        method: 'POST',
      },
    )
    const observer = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const stream = await runtime.app.request('/api/his/v1/workspace/events', {
      headers: { cookie: observer, 'X-ClinMesh-Practitioner-Role': 'practitioner-role-outpatient-doctor' },
    })
    const reader = stream.body!.getReader()
    const nextFrame = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value)) as unknown
    expect(await nextFrame()).toMatchObject({ type: 'ready' })
    const revisionResponse = await revise()
    try {
      expect(await nextFrame()).toMatchObject({ type: 'invalidate', event: { family: 'outpatient', subjectId: started.caseId } })
    } finally {
      await reader.cancel()
    }
    expect(revisionResponse.status).toBe(200)
    const revision = clinicalDocumentRevisionResponseSchema.parse(await revisionResponse.json())
    expect(revision.data).toMatchObject({
      compositionVersion: '1',
      revisionNumber: 2,
      revisionOfCompositionId: signed.compositionId,
    })
    await expectCommandAudit(
      runtime,
      doctorCookie,
      revision.auditId,
      'clinical-document.revise',
    )
    expect(clinicalDocumentRevisionResponseSchema.parse(await (await revise()).json())).toEqual(revision)

    const originalResponse = await runtime.app.request(
      `/fhir/R5/Composition/${signed.compositionId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await originalResponse.json())).toMatchObject({
      meta: { versionId: '1' },
      status: 'final',
    })
    const revisedResponse = await runtime.app.request(
      `/fhir/R5/Composition/${revision.data.compositionId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await revisedResponse.json())).toMatchObject({
      meta: { versionId: '1' },
      relatesTo: [{
        resourceReference: { reference: `Composition/${signed.compositionId}` },
        type: 'replaces',
      }],
      status: 'amended',
      title: '门诊结构化病历修订',
    })
    const revisedBundleResponse = await runtime.app.request(
      `/fhir/R5/Bundle/${revision.data.bundleId}`,
      { headers: { cookie: doctorCookie } },
    )
    const revisedBundle = fhirDocumentBundleSchema.parse(await revisedBundleResponse.json())
    expect(revisedBundle.entry[0]?.resource).toMatchObject({
      id: revision.data.compositionId,
      resourceType: 'Composition',
    })
    expect(revisedBundle.entry.map(entry => (
      `${entry.resource.resourceType}/${entry.resource.id}`
    ))).toEqual(expect.arrayContaining([
      `Composition/${revision.data.compositionId}`,
      `Composition/${signed.compositionId}`,
    ]))

    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      clinicalDocument: {
        signed: [
          expect.objectContaining({
            compositionId: signed.compositionId,
            content: structuredClinicalDocument,
            revisionNumber: 1,
          }),
          expect.objectContaining({
            compositionId: revision.data.compositionId,
            content: revisedStructuredClinicalDocument,
            revisionNumber: 2,
            revisionOfCompositionId: signed.compositionId,
            revisionReason: '复核检验结果后更正评估、处置和随访。',
          }),
        ],
      },
    })

    const forkResponse = await runtime.app.request(
      `/api/his/v1/clinical-documents/${signed.compositionId}/actions/revise`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Composition/${signed.compositionId}`]: signed.compositionVersion,
            ...expectedVersions,
          },
          input: {
            document: revisedStructuredClinicalDocument,
            reason: '这次旧根分叉应被拒绝。',
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(forkResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await forkResponse.json())).toMatchObject({
      error: {
        conflict: {
          currentStatus: 'superseded',
          owner: 'clinical-document',
          resource: `Composition/${signed.compositionId}`,
        },
        message: 'The Clinical Document is superseded; only the latest version can be revised',
      },
    })
    expectCommandAuditOutcomes(runtime, 'clinical-document.revise', [
      'failed',
      'success',
      'failed',
    ])
  })

  it('rejects legacy revision content for a structured Clinical Document without hiding its history', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-structured-clinical-document-legacy-revision-http-'))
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
    const { doctorCookie, expectedVersions, signed, started } = await createSignedStructuredClinicalDocument(
      runtime,
      password,
    )

    const response = await runtime.app.request(
      `/api/his/v1/clinical-documents/${signed.compositionId}/actions/revise`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Composition/${signed.compositionId}`]: signed.compositionVersion,
            ...expectedVersions,
          },
          input: {
            assessment: '旧版两字段评估不应改写六字段病历。',
            plan: '旧版两字段计划不应成为结构化修订。',
            reason: '验证修订合同边界。',
          },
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
        message: 'The structured Clinical Document requires structured revision content',
      },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json()).clinicalDocument?.signed).toHaveLength(1)
  })

  it('orders Consultation Records and rejects a stale aggregate version without duplication', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-consultation-order-http-'))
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
    const detailBeforeAsks = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const initialConsultationVersion = detailBeforeAsks.consultation?.version
    if (initialConsultationVersion === undefined) throw new Error('Consultation was unavailable')
    const ask = (message: string, expectedConsultationVersion: number, idempotencyKey = randomUUID()) => (
      runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/actions/ask-consultation-question`, {
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${started.encounterId}`]: started.encounterVersion,
              [`Task/${started.queueTaskId}`]: started.taskVersion,
            },
            input: { expectedConsultationVersion, message },
          }),
          headers: commandHeaders(doctorCookie, idempotencyKey),
          method: 'POST',
        },
      )
    )
    const firstIdempotencyKey = randomUUID()
    const firstResponse = await ask('什么时候开始不舒服？', initialConsultationVersion, firstIdempotencyKey)
    const first = sendConsultationMessageResponseSchema.parse(await firstResponse.json())

    const replayResponse = await ask('什么时候开始不舒服？', initialConsultationVersion, firstIdempotencyKey)
    expect(sendConsultationMessageResponseSchema.parse(await replayResponse.json())).toEqual(first)
    const secondResponse = await ask('还有哪里不舒服？', first.data.consultationVersion)

    expect(secondResponse.status).toBe(200)
    expect(sendConsultationMessageResponseSchema.parse(await secondResponse.json()).data).toMatchObject({
      consultationVersion: first.data.consultationVersion + 2,
      doctorTurn: {
        messageText: '还有哪里不舒服？',
        sequence: first.data.doctorTurn.sequence + 2,
        speaker: 'doctor',
      },
      patientTurn: {
        sequence: first.data.patientTurn.sequence + 2,
        speaker: 'patient',
        source: 'patient-agent',
      },
    })
    const staleResponse = await ask('什么时候开始不舒服？', first.data.consultationVersion)
    expect(staleResponse.status).toBe(409)
    expect(await staleResponse.json()).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'WORKFLOW_CONFLICT',
        message: 'The Consultation Record version has changed',
      },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      consultation: {
        turns: [
          expect.objectContaining({ sequence: 1, source: 'persona-opening' }),
          expect.objectContaining({ messageText: '您哪里不舒服？', sequence: 2 }),
          expect.objectContaining({ sequence: 3, source: 'patient-agent' }),
          expect.objectContaining({ messageText: '什么时候开始不舒服？', sequence: first.data.doctorTurn.sequence }),
          expect.objectContaining({ sequence: first.data.patientTurn.sequence, source: 'patient-agent' }),
          expect.objectContaining({ messageText: '还有哪里不舒服？', sequence: first.data.doctorTurn.sequence + 2 }),
          expect.objectContaining({ sequence: first.data.patientTurn.sequence + 2, source: 'patient-agent' }),
        ],
        version: first.data.consultationVersion + 2,
      },
    })
  })

  it('rejects a Consultation Record command from a non-doctor role', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-consultation-role-http-'))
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
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)

    const forbiddenResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/ask-consultation-question`, {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${started.encounterId}`]: started.encounterVersion,
            [`Task/${started.queueTaskId}`]: '1',
          },
          input: {
            expectedConsultationVersion: 4,
            message: '什么时候开始不舒服？',
          },
        }),
        headers: commandHeaders(registrarCookie),
        method: 'POST',
      },
    )

    expect(forbiddenResponse.status).toBe(403)
    expect(await forbiddenResponse.json()).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'ROLE_NOT_ALLOWED',
        message: 'Operation encounter.consultation.ask is not available to Practitioner Role registrar',
      },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      consultation: {
        turns: [
          expect.objectContaining({ sequence: 1, source: 'persona-opening' }),
          expect.objectContaining({ sequence: 2, speaker: 'doctor' }),
          expect.objectContaining({ sequence: 3, source: 'patient-agent' }),
        ],
        version: 4,
      },
    })
  })

  it('rejects a Consultation Record after the Encounter is completed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-consultation-completed-http-'))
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
    const repositoryContext = { epoch: 'epoch-1', workspaceId: 'workspace-demo' }

    // The signing workflow's state transition is covered separately; this isolates the ask guard.
    const encounter = runtime.fhir.read(repositoryContext, 'Encounter', started.encounterId)
    const completedEncounter = runtime.fhir.update(repositoryContext, {
      ...encounter,
      status: 'completed',
    }, encounter.meta?.versionId ?? '1')
    const task = runtime.fhir.read(repositoryContext, 'Task', started.queueTaskId)
    const completedTask = runtime.fhir.update(repositoryContext, {
      ...task,
      status: 'completed',
    }, task.meta?.versionId ?? '1')
    runtime.database.driver.prepare(`
      UPDATE outpatient_case SET status = 'awaiting-medication-payment'
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
    `).run(repositoryContext.workspaceId, repositoryContext.epoch, started.caseId)

    const response = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/actions/ask-consultation-question`, {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${started.encounterId}`]: completedEncounter.meta?.versionId,
            [`Task/${started.queueTaskId}`]: completedTask.meta?.versionId,
          },
          input: {
            expectedConsultationVersion: 4,
            message: '什么时候开始不舒服？',
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'WORKFLOW_CONFLICT',
        message: 'The Encounter is not available for consultation',
      },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      consultation: {
        turns: [
          expect.objectContaining({ sequence: 1, source: 'persona-opening' }),
          expect.objectContaining({ sequence: 2, speaker: 'doctor' }),
          expect.objectContaining({ sequence: 3, source: 'patient-agent' }),
        ],
        version: 4,
      },
    })
  })

})
