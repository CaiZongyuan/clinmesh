import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fhirBundleSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  billingQueueSchema,
  billingCaseSchema,
  clinicalCatalogSchema,
  confirmDiagnosisResponseSchema,
  confirmNoMedicationResponseSchema,
  deletePrescriptionDraftRequestSchema,
  diagnosisDraftResponseSchema,
  dispenseResponseSchema,
  doctorCompletedCaseDetailSchema,
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema,
  issuePrescriptionResponseSchema,
  pharmacyQueueSchema,
  prescriptionDraftResponseSchema,
  startVisitResponseSchema,
  withdrawPrescriptionResponseSchema,
} from '@clinmesh/contracts/his'
import {
  afterEach,
  describe,
  expect,
  it,
} from 'vitest'
import { satisfyOutpatientOrderPrerequisites, signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import {
  signIn,
  commandHeaders,
  expectCommandAudit,
  expectCommandAuditOutcomes,
  useLegacyMedicationCatalog,
  QueuePersonaProvider,
  StubSyntheaProvider,
  startSyntheticPatientConsultation,
  selectAdditionalDoctorRole,
  createIssuedIndependentPrescription,
  createReportedCase,
  createSignedCase,
  createPaidMedicationCase,
  createOutpatientWorkflowHarness,
} from './fixtures/outpatient-workflow-http-helpers.ts'

describe('outpatient workflow HTTP contract: diagnoses and prescriptions', () => {
  const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()

  afterEach(cleanup)

  it('serves a legacy medication catalog without advertising independent prescription support', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-legacy-medication-catalog-http-'))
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
    useLegacyMedicationCatalog(runtime)

    const response = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })

    expect(response.status).toBe(200)
    const catalog = clinicalCatalogSchema.parse(await response.json())
    expect(catalog).toMatchObject({
      medications: expect.arrayContaining([
        expect.objectContaining({
          allowedDoseTexts: ['75 mg'],
          allowedFrequencyCodes: ['BID'],
          defaultDoseText: '75 mg',
          defaultFrequencyCode: 'BID',
          id: 'medication-oseltamivir',
        }),
      ]),
      prescriptionConclusionSupported: false,
    })
    expect(catalog.medications[0]).not.toHaveProperty('allowedCourseDays')
  })

  it('rejects independent medication conclusion commands for a legacy medication catalog', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-legacy-medication-command-http-'))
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
    useLegacyMedicationCatalog(runtime)
    const expectedVersions = { [`Encounter/${started.encounterId}`]: started.encounterVersion }
    const draftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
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
    const noMedicationResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect([draftResponse.status, noMedicationResponse.status]).toEqual([409, 409])
    expect([
      apiErrorSchema.parse(await draftResponse.json()).error.code,
      apiErrorSchema.parse(await noMedicationResponse.json()).error.code,
    ]).toEqual(['CATALOG_CONFLICT', 'CATALOG_CONFLICT'])
  })

  it('persists a controlled diagnosis draft without creating formal FHIR Conditions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-draft-http-'))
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

    const catalogResponse = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogResponse.status).toBe(200)
    expect(clinicalCatalogSchema.parse(await catalogResponse.json())).toMatchObject({
      diagnoses: expect.arrayContaining([
        expect.objectContaining({
          code: 'J10.1',
          id: 'diagnosis-influenza',
          nameZh: '流感伴其他呼吸道表现，季节性流感病毒已标明',
          system: 'http://hl7.org/fhir/sid/icd-10',
          version: 1,
        }),
        expect.objectContaining({
          code: 'J06.9',
          id: 'diagnosis-acute-upper-respiratory-infection',
          version: 1,
        }),
      ]),
    })
    const conditionSearchPath
      = `/fhir/R5/Condition?patient=Patient/${started.patientId}&_total=accurate`
    const conditionCountBefore = fhirBundleSchema.parse(await (
      await runtime.app.request(conditionSearchPath, { headers: { cookie: doctorCookie } })
    ).json()).total

    const saveResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: {
            entries: [{
              catalogItemId: 'diagnosis-influenza',
              note: '结合发热与甲型流感抗原结果。',
              role: 'primary',
              verificationStatus: 'unconfirmed',
            }, {
              catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
              role: 'secondary',
            }],
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )

    expect(saveResponse.status).toBe(200)
    expect(diagnosisDraftResponseSchema.parse(await saveResponse.json())).toMatchObject({
      data: { draftVersion: 1 },
      effects: [{
        kind: 'created',
        reference: expect.stringMatching(/^DiagnosisDraft\//),
        versionId: '1',
      }],
    })
    const restoredDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(restoredDetailResponse.status).toBe(200)
    expect(doctorCaseDetailSchema.parse(await restoredDetailResponse.json())).toMatchObject({
      diagnosis: {
        draft: {
          entries: [{
            catalogItemId: 'diagnosis-influenza',
            note: '结合发热与甲型流感抗原结果。',
            role: 'primary',
            verificationStatus: 'unconfirmed',
          }, {
            catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
            role: 'secondary',
          }],
        },
        draftVersion: 1,
      },
    })
    const conditionCountAfter = fhirBundleSchema.parse(await (
      await runtime.app.request(conditionSearchPath, { headers: { cookie: doctorCookie } })
    ).json()).total
    expect(conditionCountAfter).toBe(conditionCountBefore)
  })

  it('rejects a stale diagnosis draft version without overwriting the current draft', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-draft-cas-http-'))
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
    const endpoint = `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`
    const expectedVersions = { [`Encounter/${started.encounterId}`]: started.encounterVersion }
    const saveDraft = (catalogItemId: string, note: string, expectedDraftVersion: number) => (
      runtime.app.request(endpoint, {
        body: JSON.stringify({
          expectedVersions,
          input: {
            entries: [{ catalogItemId, note, role: 'primary' }],
            expectedDraftVersion,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      })
    )

    const initialResponse = await saveDraft(
      'diagnosis-influenza',
      '初始诊断草稿。',
      0,
    )
    expect(initialResponse.status).toBe(200)
    expect(diagnosisDraftResponseSchema.parse(await initialResponse.json())).toMatchObject({
      data: { draftVersion: 1 },
    })
    const currentResponse = await saveDraft(
      'diagnosis-acute-upper-respiratory-infection',
      '较新诊断草稿。',
      1,
    )
    expect(currentResponse.status).toBe(200)
    expect(diagnosisDraftResponseSchema.parse(await currentResponse.json())).toMatchObject({
      data: { draftVersion: 2 },
    })

    const staleResponse = await saveDraft(
      'diagnosis-fever',
      '过期客户端不应覆盖此内容。',
      1,
    )
    expect(staleResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleResponse.json())).toMatchObject({
      error: {
        code: 'WORKFLOW_CONFLICT',
        message: 'The diagnosis draft version has changed',
      },
    })

    const restoredDetail = doctorCaseDetailSchema.parse(await (
      await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, {
        headers: { cookie: doctorCookie },
      })
    ).json())
    expect(restoredDetail.diagnosis).toEqual({
      draft: {
        entries: [{
          catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
          note: '较新诊断草稿。',
          referenceConcept: {
            code: 'J06.9',
            display: '急性上呼吸道感染，未特指',
            id: 'diagnosis-acute-upper-respiratory-infection',
            sourceLocator: 'operational:diagnosis_catalog',
            system: 'http://hl7.org/fhir/sid/icd-10',
            version: '1',
          },
          role: 'primary',
        }],
      },
      draftVersion: 2,
    })
  })

  it('discards the persisted diagnosis draft with version protection and preserves confirmed diagnoses', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-discard-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'), demoPassword: password,
      migrationMode: 'apply', trustedOrigins: ['http://localhost'],
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model', investigationModel: 'fake-investigation-model',
      patientPersonaModel: 'fake-persona-model', syntheaProvider: new StubSyntheaProvider(),
    })
    runtimes.push(runtime)
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
    const endpoint = `/api/his/v1/encounters/${started.encounterId}/diagnosis`
    const readCase = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`, { headers: { cookie: doctorCookie } },
    )).json())
    const save = async (entries: Array<{ catalogItemId: string; role: 'primary' }>, expectedDraftVersion: number,
      encounterVersion: string, headers = commandHeaders(doctorCookie)) => runtime.app.request(`${endpoint}/draft`, {
      method: 'PUT', headers, body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
        input: { entries, expectedDraftVersion },
      }),
    })
    expect((await save([{ catalogItemId: 'diagnosis-influenza', role: 'primary' }], 0, started.encounterVersion)).status).toBe(200)
    const confirmed = await runtime.app.request(`${endpoint}/actions/confirm`, {
      method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion }, input: { expectedDraftVersion: 1 },
      }),
    })
    expect(confirmed.status).toBe(200)
    const before = await readCase()
    const draftVersion = before.diagnosis!.draftVersion
    expect((await save([{ catalogItemId: 'diagnosis-fever', role: 'primary' }], draftVersion, before.encounter.versionId)).status).toBe(200)
    const stale = await save([], draftVersion, before.encounter.versionId)
    expect(stale.status).toBe(409)
    expect((await readCase()).diagnosis?.draft?.entries[0]?.catalogItemId).toBe('diagnosis-fever')
    const headers = commandHeaders(doctorCookie)
    const cleared = await save([], draftVersion + 1, before.encounter.versionId, headers)
    expect(cleared.status).toBe(200)
    const receipt = diagnosisDraftResponseSchema.parse(await cleared.json())
    expect(receipt.data.draftVersion).toBe(draftVersion + 2)
    const replay = await save([], draftVersion + 1, before.encounter.versionId, headers)
    expect(replay.status).toBe(200)
    expect(diagnosisDraftResponseSchema.parse(await replay.json())).toEqual(receipt)
    const after = await readCase()
    expect(after.diagnosis?.draft).toBeUndefined()
    expect(after.diagnosis?.draftVersion).toBe(draftVersion + 2)
    expect(after.diagnosis?.confirmation).toEqual(before.diagnosis?.confirmation)
    expect(after.encounter.versionId).toBe(before.encounter.versionId)
    const completion = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/completion`, { headers: { cookie: doctorCookie } },
    )).json())
    expect(completion.items.find(item => item.code === 'no-pending-drafts')?.status).toBe('complete')
  })

  it('rejects diagnosis confirmation unless exactly one draft entry is primary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-primary-http-'))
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
    const saveResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            entries: [{
              catalogItemId: 'diagnosis-influenza',
              role: 'primary',
            }, {
              catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
              role: 'primary',
            }],
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(saveResponse.status).toBe(200)
    expect(diagnosisDraftResponseSchema.parse(await saveResponse.json())).toMatchObject({
      data: { draftVersion: 1 },
    })
    const conditionSearchPath
      = `/fhir/R5/Condition?patient=Patient/${started.patientId}&_total=accurate`
    const conditionCountBefore = fhirBundleSchema.parse(await (
      await runtime.app.request(conditionSearchPath, { headers: { cookie: doctorCookie } })
    ).json()).total

    const confirmResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    expect(confirmResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await confirmResponse.json())).toEqual({
      error: {
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        code: 'DIAGNOSIS_PRIMARY_REQUIRED',
        message: 'Exactly one primary diagnosis is required',
      },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      diagnosis: {
        draft: {
          entries: [
            expect.objectContaining({ role: 'primary' }),
            expect.objectContaining({ role: 'primary' }),
          ],
        },
        draftVersion: 1,
      },
      encounter: { versionId: expect.stringMatching(/^\d+$/) },
    })
    const conditionCountAfter = fhirBundleSchema.parse(await (
      await runtime.app.request(conditionSearchPath, { headers: { cookie: doctorCookie } })
    ).json()).total
    expect(conditionCountAfter).toBe(conditionCountBefore)
  })

  it('confirms and revises primary and secondary diagnoses with FHIR history and Provenance', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-confirm-http-'))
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
    const initialDetail = doctorCaseDetailSchema.parse(await (
      await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, {
        headers: { cookie: doctorCookie },
      })
    ).json())
    const saveResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            entries: [{
              catalogItemId: 'diagnosis-influenza',
              note: '结合发热与甲型流感抗原结果。',
              role: 'primary',
            }, {
              catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
              role: 'secondary',
            }],
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(saveResponse.status).toBe(200)
    expect(diagnosisDraftResponseSchema.parse(await saveResponse.json())).toMatchObject({
      data: { draftVersion: 1 },
    })
    const confirm = (idempotencyKey: ReturnType<typeof randomUUID>) => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(doctorCookie, idempotencyKey),
        method: 'POST',
      },
    )

    const confirmationKeys = [randomUUID(), randomUUID()] as const
    const responses = await Promise.all(confirmationKeys.map(confirm))
    expect(responses.map(response => response.status).toSorted()).toEqual([200, 409])
    const successfulResponse = responses.find(response => response.status === 200)
    if (successfulResponse === undefined) throw new Error('Diagnosis confirmation did not succeed')
    const successfulIndex = responses.indexOf(successfulResponse)
    const successfulKey = confirmationKeys[successfulIndex]
    if (successfulKey === undefined) throw new Error('Diagnosis confirmation key was not found')
    const confirmed = confirmDiagnosisResponseSchema.parse(await successfulResponse.json()).data
    expect(confirmed).toMatchObject({
      confirmation: {
        confirmedAt: '2026-08-24T09:00:00+08:00',
        entries: [{
          catalogItemId: 'diagnosis-influenza',
          code: 'J10.1',
          conditionVersion: '1',
          display: '流感伴其他呼吸道表现，季节性流感病毒已标明',
          note: '结合发热与甲型流感抗原结果。',
          role: 'primary',
          system: 'http://hl7.org/fhir/sid/icd-10',
        }, {
          catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
          code: 'J06.9',
          conditionVersion: '1',
          display: '急性上呼吸道感染，未特指',
          role: 'secondary',
          system: 'http://hl7.org/fhir/sid/icd-10',
        }],
      },
      diagnosisVersion: 2,
      encounterId: started.encounterId,
      encounterVersion: expect.stringMatching(/^\d+$/),
    })
    runtime.database.driver.prepare(`
      UPDATE command_receipt
      SET response_json = json_remove(response_json, '$.data.confirmation.revisionNumber')
      WHERE workspace_id = ? AND epoch = ? AND operation = 'encounter.confirm-diagnosis'
        AND idempotency_key = ?
    `).run('workspace-demo', 'epoch-1', successfulKey)
    const replayedConfirmation = await confirm(successfulKey)
    expect(replayedConfirmation.status).toBe(200)
    expect(confirmDiagnosisResponseSchema.parse(
      await replayedConfirmation.json(),
    ).data.confirmation.revisionNumber).toBe(1)
    const conditionIds = confirmed.confirmation.entries.map(entry => entry.conditionId)
    const conditionSearchResponse = await runtime.app.request(
      `/fhir/R5/Condition?patient=Patient/${started.patientId}&encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(conditionSearchResponse.status).toBe(200)
    const conditions = fhirBundleSchema.parse(await conditionSearchResponse.json())
    expect(conditions).toMatchObject({ total: 2 })
    expect(conditions.entry?.map(entry => entry.resource)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        category: [expect.objectContaining({
          coding: [expect.objectContaining({ code: 'encounter-diagnosis' })],
        })],
        code: expect.objectContaining({ coding: [expect.objectContaining({ code: 'J10.1' })] }),
        encounter: { reference: `Encounter/${started.encounterId}` },
        id: conditionIds[0],
        note: [{ text: '结合发热与甲型流感抗原结果。' }],
        resourceType: 'Condition',
        subject: { reference: `Patient/${started.patientId}` },
        verificationStatus: expect.objectContaining({
          coding: [expect.objectContaining({ code: 'confirmed' })],
        }),
      }),
      expect.objectContaining({
        code: expect.objectContaining({ coding: [expect.objectContaining({ code: 'J06.9' })] }),
        id: conditionIds[1],
        resourceType: 'Condition',
      }),
    ]))
    const encounter = fhirResourceSchema.parse(await (
      await runtime.app.request(`/fhir/R5/Encounter/${started.encounterId}`, {
        headers: { cookie: doctorCookie },
      })
    ).json())
    expect(encounter).toMatchObject({
      diagnosis: [{
        condition: [{ reference: { reference: `Condition/${conditionIds[0]}` } }],
        use: [{ coding: [expect.objectContaining({ code: 'primary' })] }],
      }, {
        condition: [{ reference: { reference: `Condition/${conditionIds[1]}` } }],
        use: [{ coding: [expect.objectContaining({ code: 'secondary' })] }],
      }],
      meta: { versionId: expect.stringMatching(/^\d+$/) },
    })
    const provenanceSearchResponse = await runtime.app.request(
      `/fhir/R5/Provenance?target=Condition/${conditionIds[0]}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(provenanceSearchResponse.status).toBe(200)
    const provenance = fhirBundleSchema.parse(await provenanceSearchResponse.json())
    expect(provenance).toMatchObject({
      entry: [{ resource: {
        activity: { text: 'Encounter diagnosis confirmation' },
        id: confirmed.confirmation.provenanceId,
        target: expect.arrayContaining([
          { reference: `Condition/${conditionIds[0]}` },
          { reference: `Condition/${conditionIds[1]}` },
          { reference: `Encounter/${started.encounterId}` },
        ]),
      } }],
      total: 1,
    })
    const restoredDetail = doctorCaseDetailSchema.parse(await (
      await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, {
        headers: { cookie: doctorCookie },
      })
    ).json())
    expect(restoredDetail.diagnosis).toEqual({
      confirmation: confirmed.confirmation,
      draftVersion: 2,
      history: [confirmed.confirmation],
    })
    expect(restoredDetail.priorFacts).toEqual(initialDetail.priorFacts)
    expect(restoredDetail.priorFacts.map(fact => fact.id)).not.toEqual(
      expect.arrayContaining(conditionIds),
    )

    const revisedDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: String(Number(started.encounterVersion) + 1) },
          input: {
            entries: [{
              catalogItemId: 'diagnosis-fever',
              note: '复核后调整为发热待查。',
              role: 'primary',
            }],
            expectedDraftVersion: 2,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(revisedDraftResponse.status).toBe(200)
    expect(diagnosisDraftResponseSchema.parse(await revisedDraftResponse.json())).toMatchObject({
      data: { draftVersion: 3 },
    })
    const editingDetail = doctorCaseDetailSchema.parse(await (
      await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, {
        headers: { cookie: doctorCookie },
      })
    ).json())
    expect(editingDetail.diagnosis).toMatchObject({
      confirmation: confirmed.confirmation,
      draft: { entries: [{ catalogItemId: 'diagnosis-fever', role: 'primary' }] },
      draftVersion: 3,
    })

    const reviseResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: String(Number(started.encounterVersion) + 1) },
          input: { expectedDraftVersion: 3 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(reviseResponse.status).toBe(200)
    const revised = confirmDiagnosisResponseSchema.parse(await reviseResponse.json()).data
    expect(revised).toMatchObject({
      confirmation: {
        entries: [{
          catalogItemId: 'diagnosis-fever',
          code: 'R50.9',
          note: '复核后调整为发热待查。',
          role: 'primary',
        }],
        revisionNumber: 2,
        supersedesConfirmationId: confirmed.confirmation.id,
      },
      diagnosisVersion: 4,
      encounterVersion: expect.stringMatching(/^\d+$/),
    })
    for (const conditionId of conditionIds) {
      const previousCondition = fhirResourceSchema.parse(await (
        await runtime.app.request(`/fhir/R5/Condition/${conditionId}`, {
          headers: { cookie: doctorCookie },
        })
      ).json())
      expect(previousCondition).toMatchObject({
        verificationStatus: { coding: [expect.objectContaining({ code: 'entered-in-error' })] },
      })
      expect(previousCondition).not.toHaveProperty('clinicalStatus')
    }
    const revisedConditionId = revised.confirmation.entries[0]?.conditionId
    const revisedEncounter = fhirResourceSchema.parse(await (
      await runtime.app.request(`/fhir/R5/Encounter/${started.encounterId}`, {
        headers: { cookie: doctorCookie },
      })
    ).json())
    expect(revisedEncounter).toMatchObject({
      diagnosis: [{
        condition: [{ reference: { reference: `Condition/${revisedConditionId}` } }],
        use: [{ coding: [expect.objectContaining({ code: 'primary' })] }],
      }],
      meta: { versionId: expect.stringMatching(/^\d+$/) },
    })
    expect(runtime.database.driver.prepare(`
      SELECT COUNT(*) AS count FROM diagnosis_confirmation
      WHERE workspace_id = ? AND epoch = ? AND case_id = ?
    `).get('workspace-demo', 'epoch-1', started.caseId)).toEqual({ count: 2 })

    // doctorCaseDetail 保留完整诊断历史（旧版 Condition 虽已更新为 entered-in-error，仍通过 vread v1 还原当时快照）。
    const caseDetailAfterRevise = doctorCaseDetailSchema.parse(await (
      await runtime.app.request(`/api/his/v1/doctor/cases/${started.caseId}`, {
        headers: { cookie: doctorCookie },
      })
    ).json())
    expect(caseDetailAfterRevise.diagnosis?.history).toHaveLength(2)
    expect(caseDetailAfterRevise.diagnosis?.history?.[0]).toMatchObject({
      confirmedByDisplay: expect.any(String),
      id: confirmed.confirmation.id,
      revisionNumber: 1,
      entries: expect.arrayContaining([
        expect.objectContaining({
          catalogItemId: 'diagnosis-influenza',
          note: confirmed.confirmation.entries[0]?.note,
          role: 'primary',
          verificationStatus: confirmed.confirmation.entries[0]?.verificationStatus,
        }),
      ]),
    })
    expect(caseDetailAfterRevise.diagnosis?.history?.[1]).toMatchObject({
      confirmedByDisplay: expect.any(String),
      id: revised.confirmation.id,
      revisionNumber: 2,
      supersedesConfirmationId: confirmed.confirmation.id,
      entries: [expect.objectContaining({ catalogItemId: 'diagnosis-fever', note: '复核后调整为发热待查。', role: 'primary' })],
    })
  })

  it('keeps independent and legacy diagnosis drafts mutually exclusive', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-diagnosis-owner-http-'))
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
    const testCase = await createReportedCase(runtime, password)
    const encounterId = testCase.registration.encounterId
    const startResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/actions/start-revisit`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${encounterId}`]: '5',
            [`Task/${testCase.report.taskId}`]: '1',
          },
          input: {},
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(startVisitResponseSchema.parse(await startResponse.json())).toMatchObject({
      data: { encounterVersion: '6', status: 'revisit-draft' },
    })
    const saveDiagnosisResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: '6' },
          input: {
            entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }],
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'PUT',
      },
    )
    expect(diagnosisDraftResponseSchema.parse(await saveDiagnosisResponse.json())).toMatchObject({
      data: { draftVersion: 1 },
    })

    const legacyDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/drafts/revisit`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: '6' },
          input: {
            diagnosis: {
              code: 'J10.1',
              display: '流感伴其他呼吸道表现，季节性流感病毒已标明',
            },
            document: {
              assessment: '甲型流感，生命体征稳定。',
              plan: '口服抗病毒药物，对症处理，必要时复诊。',
            },
            expectedVersions: {
              documentDraft: 0,
              prescription: 0,
              revisitDraft: 0,
            },
            medications: [{
              catalogItemId: 'medication-oseltamivir',
              doseText: '75 mg',
              frequencyCode: 'BID',
              quantity: 10,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'PUT',
      },
    )
    expect(legacyDraftResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await legacyDraftResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
    expect(runtime.database.driver.prepare(`
      SELECT 1 FROM clinical_draft
      WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND draft_kind = 'revisit'
    `).get('workspace-demo', 'epoch-1', testCase.caseId)).toBeUndefined()

    runtime.database.driver.prepare(`
      INSERT INTO clinical_draft (
        workspace_id, epoch, case_id, draft_kind, version,
        content_json, updated_by, updated_at
      ) VALUES (?, ?, ?, 'revisit', 1, ?, ?, ?)
    `).run(
      'workspace-demo',
      'epoch-1',
      testCase.caseId,
      JSON.stringify({
        conditionId: 'legacy-condition-owner',
        diagnosis: { code: 'J10.1', display: '甲型流感' },
      }),
      'actor-legacy-doctor',
      '2026-08-24T09:00:00+08:00',
    )
    const confirmResponse = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: '6' },
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(confirmResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await confirmResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
    const conditionSearchResponse = await runtime.app.request(
      `/fhir/R5/Condition?encounter=Encounter/${encounterId}&_total=accurate`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await conditionSearchResponse.json()).total).toBe(0)
  })

  it('persists a controlled prescription draft without creating formal MedicationRequests', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prescription-draft-http-'))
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
    const catalogResponse = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })
    const catalog = clinicalCatalogSchema.parse(await catalogResponse.json())
    expect(catalog.medications).toEqual(expect.arrayContaining([
      expect.objectContaining({
        allowedCourseDays: expect.arrayContaining([5]),
        allowedQuantities: expect.arrayContaining([1, 10]),
        defaultCourseDays: 5,
        defaultQuantity: 10,
        id: 'medication-oseltamivir',
      }),
    ]))
    const medicationSearchPath
      = `/fhir/R5/MedicationRequest?encounter=Encounter/${started.encounterId}&_total=accurate`
    const medicationCountBefore = fhirBundleSchema.parse(await (
      await runtime.app.request(medicationSearchPath, { headers: { cookie: doctorCookie } })
    ).json()).total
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

    const saveResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: { ...draft, expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )

    expect(saveResponse.status).toBe(200)
    expect(prescriptionDraftResponseSchema.parse(await saveResponse.json())).toMatchObject({
      data: { draftVersion: 1 },
      effects: [{
        kind: 'created',
        reference: expect.stringMatching(/^PrescriptionDraft\//),
        versionId: '1',
      }],
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      medicationConclusion: { draft, draftVersion: 1 },
    })
    const medicationCountAfter = fhirBundleSchema.parse(await (
      await runtime.app.request(medicationSearchPath, { headers: { cookie: doctorCookie } })
    ).json()).total
    expect(medicationCountAfter).toBe(medicationCountBefore)
  })

  it('issues a controlled prescription once with a formal FHIR MedicationRequest', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prescription-issue-http-'))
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
    await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
    const saveDiagnosisResponse = await runtime.app.request(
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
    expect(diagnosisDraftResponseSchema.parse(await saveDiagnosisResponse.json())).toMatchObject({
      data: { draftVersion: 1 },
    })
    const confirmDiagnosisResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(confirmDiagnosisResponseSchema.parse(await confirmDiagnosisResponse.json())).toMatchObject({
      data: { encounterVersion: expect.stringMatching(/^\d+$/) },
    })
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
    const savePrescriptionResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: String(Number(started.encounterVersion) + 1) },
          input: { ...draft, expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(prescriptionDraftResponseSchema.parse(await savePrescriptionResponse.json())).toMatchObject({
      data: { draftVersion: 1 },
    })
    const endpoint
      = `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`
    const issue = () => runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: String(Number(started.encounterVersion) + 1) },
        input: { expectedDraftVersion: 1 },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    })

    const issueResponse = await issue()

    expect(issueResponse.status).toBe(200)
    const issued = issuePrescriptionResponseSchema.parse(await issueResponse.json()).data
    expect(issued).toMatchObject({
      draftVersion: 2,
      prescriptions: [{
        authoredAt: '2026-08-24T09:00:00+08:00',
        authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
        items: [{
          ...draft.items[0],
          display: '磷酸奥司他韦胶囊',
          medicationRequestVersion: '1',
        }],
        status: 'signed',
        version: 1,
      }],
    })
    const issuedPrescription = issued.prescriptions[0]!
    const medicationRequestId = issuedPrescription.items[0]?.medicationRequestId
    if (medicationRequestId === undefined) throw new Error('Prescription has no MedicationRequest')
    const medicationRequest = fhirResourceSchema.parse(await (
      await runtime.app.request(`/fhir/R5/MedicationRequest/${medicationRequestId}`, {
        headers: { cookie: doctorCookie },
      })
    ).json())
    expect(medicationRequest).toMatchObject({
      authoredOn: '2026-08-24T09:00:00+08:00',
      dispenseRequest: { quantity: { value: 10 } },
      dosageInstruction: [{
        route: {
          coding: [{
            code: 'PO',
            display: '口服',
            system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/medication-route',
          }],
          text: '口服（po）',
        },
        text: '75 mg BID for 5 days',
        timing: { repeat: { boundsDuration: { code: 'd', value: 5 } } },
      }],
      encounter: { reference: `Encounter/${started.encounterId}` },
      groupIdentifier: { value: issuedPrescription.number },
      intent: 'order',
      medication: { reference: {
        display: '磷酸奥司他韦胶囊',
        reference: 'Medication/medication-oseltamivir',
      } },
      requester: { reference: 'PractitionerRole/practitioner-role-outpatient-doctor' },
      status: 'active',
      subject: { reference: `Patient/${started.patientId}` },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      medicationConclusion: {
        draftVersion: 2,
        prescriptions: [issuedPrescription],
      },
    })
    const duplicateResponse = await issue()
    expect(duplicateResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await duplicateResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
    const medicationSearchResponse = await runtime.app.request(
      `/fhir/R5/MedicationRequest?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await medicationSearchResponse.json()).total).toBe(1)
  })

  it('keeps the prescription draft when diagnosis or allergy validation rejects issuing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prescription-safety-http-'))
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
    await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
    const diagnosisDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: {
            entries: [{
              catalogItemId: 'diagnosis-acute-upper-respiratory-infection',
              role: 'primary',
            }],
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(diagnosisDraftResponse.status).toBe(200)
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
    expect(confirmDiagnosisResponse.status).toBe(200)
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
    expect(prescriptionDraftResponse.status).toBe(200)
    const prescriptionDraftVersion = prescriptionDraftResponseSchema.parse(
      await prescriptionDraftResponse.json(),
    ).data.draftVersion
    const issue = () => runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: prescriptionDraftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )

    const staleRejected = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: prescriptionDraftVersion + 1 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(staleRejected.status).toBe(409)
    expect(apiErrorSchema.parse(await staleRejected.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT', reason: 'PRESCRIPTION_DRAFT_STALE' },
    })

    const diagnosisRejected = await issue()

    expect(diagnosisRejected.status).toBe(409)
    expect(apiErrorSchema.parse(await diagnosisRejected.json())).toMatchObject({
      error: { code: 'CATALOG_CONFLICT', reason: 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED' },
    })
    runtime.fhir.create({ epoch: 'epoch-1', workspaceId: 'workspace-demo' }, {
      resourceType: 'AllergyIntolerance',
      id: `allergy-${randomUUID()}`,
      clinicalStatus: {
        coding: [{
          code: 'active',
          system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical',
        }],
      },
      verificationStatus: {
        coding: [{
          code: 'confirmed',
          system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification',
        }],
      },
      category: ['medication'],
      criticality: 'high',
      code: {
        coding: [{
          code: 'OSELTAMIVIR',
          display: '磷酸奥司他韦',
          system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/synthetic-medication',
        }],
        text: '磷酸奥司他韦过敏',
      },
      patient: { reference: `Patient/${started.patientId}` },
      recordedDate: '2026-08-24T08:30:00+08:00',
    })

    const allergyRejected = await issue()

    expect(allergyRejected.status).toBe(409)
    expect(apiErrorSchema.parse(await allergyRejected.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT', reason: 'PRESCRIPTION_ALLERGY_CONFLICT' },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      medicationConclusion: {
        draft,
        draftVersion: prescriptionDraftVersion,
      },
    })
    const medicationSearchResponse = await runtime.app.request(
      `/fhir/R5/MedicationRequest?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await medicationSearchResponse.json()).total).toBe(0)
  })

  it('reports an unconfirmed diagnosis as the reason when issuing is blocked', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prescription-unconfirmed-http-'))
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
    const prescriptionDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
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
    expect(prescriptionDraftResponse.status).toBe(200)
    const draftVersion = prescriptionDraftResponseSchema.parse(
      await prescriptionDraftResponse.json(),
    ).data.draftVersion
    const unsignedIssueResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: { expectedDraftVersion: draftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(unsignedIssueResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await unsignedIssueResponse.json())).toMatchObject({
      error: { code: 'CLINICAL_DOCUMENT_UNSIGNED' },
    })

    await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
    const issueResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion },
          input: { expectedDraftVersion: draftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(issueResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await issueResponse.json())).toMatchObject({
      error: { code: 'DIAGNOSIS_UNCONFIRMED' },
    })
  })

  it('records a responsible no-medication conclusion and locks prescription editing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-no-medication-http-'))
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
    const endpoint
      = `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`

    const response = await runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: 0 },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    })

    expect(response.status).toBe(200)
    const conclusion = confirmNoMedicationResponseSchema.parse(await response.json()).data
    expect(conclusion).toMatchObject({
      draftVersion: 1,
      noMedication: {
        authoredAt: '2026-08-24T09:00:00+08:00',
        authoredByActorId: 'actor-outpatient-doctor',
        authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
        version: 1,
      },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      medicationConclusion: {
        draftVersion: 1,
        noMedication: conclusion.noMedication,
      },
    })
    const medicationSearchResponse = await runtime.app.request(
      `/fhir/R5/MedicationRequest?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await medicationSearchResponse.json()).total).toBe(0)
    const saveDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: gate.encounterVersion },
          input: {
            expectedDraftVersion: 1,
            items: [{
              catalogItemId: 'medication-acetaminophen',
              courseDays: 3,
              doseText: '0.5 g',
              frequencyCode: 'PRN',
              quantity: 6,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(saveDraftResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await saveDraftResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
    const duplicateResponse = await runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: gate.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
      headers: commandHeaders(doctorCookie),
      method: 'POST',
    })
    expect(duplicateResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await duplicateResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
  })

  it('lets only the responsible doctor withdraw an undispensed prescription', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prescription-withdrawal-http-'))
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
    const testCase = await createSignedCase(runtime, password)
    const medicationRequestId = testCase.draft.medicationRequestIds[0]
    if (medicationRequestId === undefined) throw new Error('Signed prescription has no medication')
    const endpoint
      = `/api/his/v1/prescriptions/${testCase.draft.prescriptionId}/actions/withdraw`

    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)
    const unauthorizedResponse = await runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions: { [`MedicationRequest/${medicationRequestId}`]: '999' },
        input: { expectedPrescriptionVersion: 2 },
      }),
      headers: commandHeaders(otherDoctorCookie),
      method: 'POST',
    })
    expect(unauthorizedResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await unauthorizedResponse.json())).toMatchObject({
      error: {
        code: 'ROLE_NOT_ALLOWED',
        message: '当前执业岗位无权修改该病例或住院记录',
      },
    })

    const response = await runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions: { [`MedicationRequest/${medicationRequestId}`]: '2' },
        input: { expectedPrescriptionVersion: 2 },
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'POST',
    })

    expect(response.status).toBe(200)
    const withdrawal = withdrawPrescriptionResponseSchema.parse(await response.json())
    const withdrawn = withdrawal.data
    expect(withdrawn).toMatchObject({
      medicationRequests: [{ id: medicationRequestId, version: '3' }],
      prescriptionId: testCase.draft.prescriptionId,
      prescriptionVersion: 3,
      status: 'withdrawn',
      withdrawal: {
        prescriptionId: testCase.draft.prescriptionId,
        version: 1,
        withdrawnAt: '2026-08-24T09:00:00+08:00',
        withdrawnByActorId: 'actor-outpatient-doctor',
        withdrawnByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      },
    })
    await expectCommandAudit(
      runtime,
      testCase.doctorCookie,
      withdrawal.auditId,
      'prescription.withdraw',
    )
    const requestResponse = await runtime.app.request(
      `/fhir/R5/MedicationRequest/${medicationRequestId}`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await requestResponse.json())).toMatchObject({
      meta: { versionId: '3' },
      status: 'cancelled',
    })
    const historyResponse = await runtime.app.request(
      `/fhir/R5/MedicationRequest/${medicationRequestId}/_history`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    const history = fhirBundleSchema.parse(await historyResponse.json())
    expect(history.total).toBe(3)
    expect(history.entry?.map(entry => entry.resource?.status)).toEqual([
      'cancelled',
      'active',
      'draft',
    ])
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const billingQueueResponse = await runtime.app.request(
      '/api/his/v1/billing/queue?category=medication&status=pending&pageSize=20',
      { headers: { cookie: cashierCookie } },
    )
    expect(billingQueueSchema.parse(await billingQueueResponse.json())).toMatchObject({
      items: [],
      total: 0,
    })
    const billResponse = await runtime.app.request(`/api/his/v1/billing/cases/${testCase.caseId}`, {
      headers: { cookie: cashierCookie },
    })
    expect(billResponse.status).toBe(200)
    const bill = billingCaseSchema.parse(await billResponse.json())
    expect(bill.charges.every(charge => charge.category !== 'medication')).toBe(true)
    expect(bill.remainingFen).toBe(bill.charges.filter(charge => charge.category === 'registration').reduce((sum, charge) => sum + charge.remainingFen, 0))
    const paymentResponse = await runtime.app.request('/api/his/v1/payments/actions/preview', {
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
    expect(paymentResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await paymentResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
    const duplicateResponse = await runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions: { [`MedicationRequest/${medicationRequestId}`]: '3' },
        input: { expectedPrescriptionVersion: 3 },
      }),
      headers: commandHeaders(testCase.doctorCookie),
      method: 'POST',
    })
    expect(duplicateResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await duplicateResponse.json())).toMatchObject({
      error: {
        code: 'WORKFLOW_CONFLICT',
        conflict: {
          currentStatus: 'withdrawn',
          currentVersion: '3',
          owner: 'prescription',
          resource: `Prescription/${testCase.draft.prescriptionId}`,
        },
        message: 'The prescription is already withdrawn at version 3',
      },
    })
    expectCommandAuditOutcomes(runtime, 'prescription.withdraw', ['failed', 'success', 'failed'])
  })

  it('withdraws a paid prescription without refunding it and excludes pharmacy fulfillment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-paid-prescription-withdrawal-http-'))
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
    const testCase = await createPaidMedicationCase(runtime, password)
    const beforeWithdrawalResponse = await runtime.app.request(
      '/api/his/v1/pharmacy/queue?pageSize=20',
      { headers: { cookie: testCase.pharmacistCookie } },
    )
    const pendingPrescription = pharmacyQueueSchema.parse(
      await beforeWithdrawalResponse.json(),
    ).items[0]
    const pendingMedication = pendingPrescription?.medications[0]
    const pendingLot = pendingMedication?.lots[0]
    if (
      pendingPrescription === undefined
      || pendingMedication === undefined
      || pendingLot === undefined
    ) {
      throw new Error('Paid prescription did not expose dispensable inventory')
    }

    const completedDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${testCase.caseId}`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(doctorCompletedCaseDetailSchema.parse(
      await completedDetailResponse.json(),
    )).toMatchObject({
      medicationConclusion: {
        prescriptions: [{
          id: pendingPrescription.prescriptionId,
          status: 'paid',
          withdrawalSupported: true,
        }],
      },
    })

    const staleMedicationRequestVersion = String(
      Number(pendingMedication.medicationRequestVersion) + 1,
    )
    const staleWithdrawalResponse = await runtime.app.request(
      `/api/his/v1/prescriptions/${pendingPrescription.prescriptionId}/actions/withdraw`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`MedicationRequest/${pendingMedication.medicationRequestId}`]
              : staleMedicationRequestVersion,
          },
          input: { expectedPrescriptionVersion: pendingPrescription.prescriptionVersion },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(staleWithdrawalResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleWithdrawalResponse.json())).toMatchObject({
      error: {
        code: 'WORKFLOW_CONFLICT',
        conflict: {
          currentStatus: 'paid',
          currentVersion: pendingMedication.medicationRequestVersion,
          expectedVersion: staleMedicationRequestVersion,
          owner: 'prescription',
          resource: `MedicationRequest/${pendingMedication.medicationRequestId}`,
        },
      },
    })

    const withdrawalResponse = await runtime.app.request(
      `/api/his/v1/prescriptions/${pendingPrescription.prescriptionId}/actions/withdraw`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`MedicationRequest/${pendingMedication.medicationRequestId}`]
              : pendingMedication.medicationRequestVersion,
          },
          input: { expectedPrescriptionVersion: pendingPrescription.prescriptionVersion },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )

    expect(withdrawalResponse.status).toBe(200)
    const withdrawn = withdrawPrescriptionResponseSchema.parse(
      await withdrawalResponse.json(),
    ).data
    const paidBillingResponse = await runtime.app.request(
      '/api/his/v1/billing/queue?category=medication&status=paid&pageSize=20',
      { headers: { cookie: testCase.cashierCookie } },
    )
    expect(billingQueueSchema.parse(await paidBillingResponse.json())).toMatchObject({
      items: [{
        caseId: testCase.caseId,
        chargeItemId: testCase.signed.chargeItemId,
        status: 'paid',
      }],
      total: 1,
    })
    const pharmacyQueueResponse = await runtime.app.request(
      '/api/his/v1/pharmacy/queue?pageSize=20',
      { headers: { cookie: testCase.pharmacistCookie } },
    )
    expect(pharmacyQueueSchema.parse(await pharmacyQueueResponse.json())).toMatchObject({
      items: [],
      total: 0,
    })
    const withdrawnDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${testCase.caseId}`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(doctorCompletedCaseDetailSchema.parse(
      await withdrawnDetailResponse.json(),
    )).toMatchObject({
      medicationConclusion: {
        prescriptionHistory: [expect.objectContaining({
          status: 'withdrawn',
          withdrawalSupported: false,
        })],
      },
    })
    const dispenseResponse = await runtime.app.request(
      `/api/his/v1/prescriptions/${pendingPrescription.prescriptionId}/actions/dispense`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${pendingPrescription.encounterId}`]
              : pendingPrescription.encounterVersion,
            [`MedicationRequest/${pendingMedication.medicationRequestId}`]
              : withdrawn.medicationRequests[0]?.version,
          },
          input: {
            expectedPrescriptionVersion: withdrawn.prescriptionVersion,
            lotSelections: [{
              expectedVersion: pendingLot.version,
              lotId: pendingLot.id,
              quantity: pendingMedication.remainingQuantity,
            }],
          },
        }),
        headers: commandHeaders(testCase.pharmacistCookie),
        method: 'POST',
      },
    )
    expect(dispenseResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await dispenseResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
  })

  it('prevents the legacy revisit draft from taking over an independent prescription draft', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prescription-owner-http-'))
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
    const testCase = await createReportedCase(runtime, password)
    const startRevisitResponse = await runtime.app.request(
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
    expect(startRevisitResponse.status).toBe(200)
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
    const independentResponse = await runtime.app.request(
      `/api/his/v1/encounters/${testCase.registration.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${testCase.registration.encounterId}`]: '6' },
          input: { ...draft, expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'PUT',
      },
    )
    expect(independentResponse.status).toBe(200)
    const independentVersion = prescriptionDraftResponseSchema.parse(
      await independentResponse.json(),
    ).data.draftVersion

    const legacyResponse = await runtime.app.request(
      `/api/his/v1/encounters/${testCase.registration.encounterId}/drafts/revisit`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${testCase.registration.encounterId}`]: '6' },
          input: {
            diagnosis: { code: 'J10.1', display: '甲型流感' },
            document: {
              assessment: '甲型流感，生命体征稳定。',
              plan: '继续对症治疗并观察。',
            },
            expectedVersions: {
              documentDraft: 0,
              prescription: 0,
              revisitDraft: 0,
            },
            medications: [{
              catalogItemId: 'medication-oseltamivir',
              doseText: '75 mg',
              frequencyCode: 'BID',
              quantity: 10,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'PUT',
      },
    )

    expect(legacyResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await legacyResponse.json())).toMatchObject({
      error: { code: 'WORKFLOW_CONFLICT' },
    })
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${testCase.caseId}`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(doctorCaseDetailSchema.parse(await detailResponse.json())).toMatchObject({
      medicationConclusion: { draft, draftVersion: independentVersion },
    })
    const requestSearchResponse = await runtime.app.request(
      `/fhir/R5/MedicationRequest?encounter=Encounter/${testCase.registration.encounterId}&_total=accurate`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await requestSearchResponse.json()).total).toBe(0)
  })

  it('lets only the responsible doctor delete the current prescription draft', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prescription-draft-delete-http-'))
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
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: {
            expectedDraftVersion: 0,
            items: [{
              catalogItemId: 'medication-acetaminophen',
              courseDays: 3,
              doseText: '0.5 g',
              frequencyCode: 'PRN',
              quantity: 6,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(draftResponse.status).toBe(200)
    const endpoint = `/api/his/v1/encounters/${started.encounterId}/prescription/draft`
    const idempotencyKey = randomUUID()
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)
    const unauthorizedDeleteResponse = await runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: '999' },
        input: { expectedDraftVersion: 1 },
      } satisfies typeof deletePrescriptionDraftRequestSchema._output),
      headers: commandHeaders(otherDoctorCookie),
      method: 'DELETE',
    })
    expect(unauthorizedDeleteResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await unauthorizedDeleteResponse.json())).toMatchObject({
      error: {
        code: 'ROLE_NOT_ALLOWED',
        message: '当前执业岗位无权修改该病例或住院记录',
      },
    })
    const staleFhirDeleteResponse = await runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${started.encounterId}`]: '999' },
        input: { expectedDraftVersion: 1 },
      } satisfies typeof deletePrescriptionDraftRequestSchema._output),
      headers: commandHeaders(doctorCookie),
      method: 'DELETE',
    })
    expect(staleFhirDeleteResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleFhirDeleteResponse.json())).toMatchObject({
      error: {
        code: 'WORKFLOW_CONFLICT',
        conflict: {
          currentStatus: 'draft',
          currentVersion: expect.stringMatching(/^\d+$/),
          expectedVersion: '999',
          owner: 'prescription-draft',
          resource: `Encounter/${started.encounterId}`,
        },
      },
    })
    const remove = () => runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions,
        input: { expectedDraftVersion: 1 },
      } satisfies typeof deletePrescriptionDraftRequestSchema._output),
      headers: commandHeaders(doctorCookie, idempotencyKey),
      method: 'DELETE',
    })

    const deleteResponse = await remove()

    expect(deleteResponse.status).toBe(200)
    const deleted = prescriptionDraftResponseSchema.parse(await deleteResponse.json())
    expect(deleted).toMatchObject({
      data: { draftVersion: 2 },
      effects: [{
        kind: 'updated',
        reference: `PrescriptionDraft/${started.caseId}`,
        versionId: '2',
      }],
    })
    await expectCommandAudit(
      runtime,
      doctorCookie,
      deleted.auditId,
      'encounter.delete-prescription-draft',
    )
    expect(prescriptionDraftResponseSchema.parse(await (await remove()).json())).toEqual(deleted)
    const staleResponse = await runtime.app.request(endpoint, {
      body: JSON.stringify({
        expectedVersions,
        input: { expectedDraftVersion: 1 },
      } satisfies typeof deletePrescriptionDraftRequestSchema._output),
      headers: commandHeaders(doctorCookie),
      method: 'DELETE',
    })
    expect(staleResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await staleResponse.json())).toMatchObject({
      error: {
        code: 'WORKFLOW_CONFLICT',
        conflict: {
          currentStatus: 'empty',
          currentVersion: '2',
          expectedVersion: '1',
          owner: 'prescription-draft',
          resource: `PrescriptionDraft/${started.caseId}`,
        },
        message: 'The prescription draft is empty at version 2',
      },
    })
    expectCommandAuditOutcomes(runtime, 'encounter.delete-prescription-draft', [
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
    expect(detail).toMatchObject({ medicationConclusion: { draftVersion: 2 } })
    expect(detail.medicationConclusion?.draft).toBeUndefined()
    const issueResponse = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions,
          input: { expectedDraftVersion: 2 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(issueResponse.status).toBe(409)
    const requestSearchResponse = await runtime.app.request(
      `/fhir/R5/MedicationRequest?encounter=Encounter/${started.encounterId}&_total=accurate`,
      { headers: { cookie: doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await requestSearchResponse.json()).total).toBe(0)
  })

  it('allows no medication only after the active prescription is withdrawn', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-medication-conclusion-switch-http-'))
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
    const testCase = await createIssuedIndependentPrescription(runtime, password)
    const noMedicationEndpoint
      = `/api/his/v1/encounters/${testCase.started.encounterId}/medication-conclusion/actions/confirm-no-medication`
    const confirmNoMedication = (expectedDraftVersion: number) => runtime.app.request(
      noMedicationEndpoint,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${testCase.started.encounterId}`]: testCase.encounterVersion,
          },
          input: { expectedDraftVersion },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )

    const activeConclusionResponse = await confirmNoMedication(testCase.issued.draftVersion)
    expect(activeConclusionResponse.status).toBe(409)
    // 多张处方体系下，已有生效处方时允许起草补开草稿（同品规补开改为黄牌提示）；清理草稿后仍须先撤回生效处方才可确认无需用药
    const editResponse = await runtime.app.request(
      `/api/his/v1/encounters/${testCase.started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${testCase.started.encounterId}`]: testCase.encounterVersion,
          },
          input: {
            ...testCase.draft,
            expectedDraftVersion: testCase.issued.draftVersion,
          },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'PUT',
      },
    )
    expect(editResponse.status).toBe(200)
    const savedFollowupDraft = prescriptionDraftResponseSchema.parse(await editResponse.json()).data
    const deleteDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${testCase.started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${testCase.started.encounterId}`]: testCase.encounterVersion,
          },
          input: { expectedDraftVersion: savedFollowupDraft.draftVersion },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'DELETE',
      },
    )
    expect(deleteDraftResponse.status).toBe(200)
    const deletedDraft = prescriptionDraftResponseSchema.parse(await deleteDraftResponse.json()).data
    const issuedPrescription = testCase.issued.prescriptions[0]!
    const medicationRequest = issuedPrescription.items[0]
    if (medicationRequest === undefined) throw new Error('Issued prescription has no medication')
    const withdrawalResponse = await runtime.app.request(
      `/api/his/v1/prescriptions/${issuedPrescription.id}/actions/withdraw`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`MedicationRequest/${medicationRequest.medicationRequestId}`]
              : medicationRequest.medicationRequestVersion,
          },
          input: { expectedPrescriptionVersion: issuedPrescription.version },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )
    expect(withdrawalResponse.status).toBe(200)

    const noMedicationResponse = await confirmNoMedication(deletedDraft.draftVersion)

    expect(noMedicationResponse.status).toBe(200)
    const noMedication = confirmNoMedicationResponseSchema.parse(
      await noMedicationResponse.json(),
    ).data
    expect(noMedication.draftVersion).toBe(deletedDraft.draftVersion + 1)
    const detailResponse = await runtime.app.request(
      `/api/his/v1/doctor/cases/${testCase.started.caseId}`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    const parsedAfterNoMed = doctorCaseDetailSchema.parse(await detailResponse.json())
    expect(parsedAfterNoMed.medicationConclusion?.prescriptions).toBeUndefined()
    expect(parsedAfterNoMed).toMatchObject({
      medicationConclusion: {
        draftVersion: noMedication.draftVersion,
        noMedication: noMedication.noMedication,
        prescriptionHistory: [expect.objectContaining({
          id: issuedPrescription.id,
          status: 'withdrawn',
          version: 2,
        })],
      },
    })
  })

  it('rejects prescription withdrawal after any quantity has been dispensed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-dispensed-withdrawal-http-'))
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
    const testCase = await createPaidMedicationCase(runtime, password)
    const queueResponse = await runtime.app.request('/api/his/v1/pharmacy/queue?pageSize=20', {
      headers: { cookie: testCase.pharmacistCookie },
    })
    const prescription = pharmacyQueueSchema.parse(await queueResponse.json()).items[0]
    const medication = prescription?.medications[0]
    const lot = medication?.lots[0]
    if (prescription === undefined || medication === undefined || lot === undefined) {
      throw new Error('Paid prescription did not expose dispensable inventory')
    }
    const dispenseResponse = await runtime.app.request(
      `/api/his/v1/prescriptions/${prescription.prescriptionId}/actions/dispense`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${prescription.encounterId}`]: prescription.encounterVersion,
            [`MedicationRequest/${medication.medicationRequestId}`]
              : medication.medicationRequestVersion,
          },
          input: {
            expectedPrescriptionVersion: prescription.prescriptionVersion,
            lotSelections: [{
              expectedVersion: lot.version,
              lotId: lot.id,
              quantity: 5,
            }],
          },
        }),
        headers: commandHeaders(testCase.pharmacistCookie),
        method: 'POST',
      },
    )
    expect(dispenseResponse.status).toBe(200)
    const dispensed = dispenseResponseSchema.parse(await dispenseResponse.json()).data
    expect(dispensed).toMatchObject({ status: 'partial' })

    const withdrawalResponse = await runtime.app.request(
      `/api/his/v1/prescriptions/${prescription.prescriptionId}/actions/withdraw`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`MedicationRequest/${medication.medicationRequestId}`]
              : medication.medicationRequestVersion,
          },
          input: { expectedPrescriptionVersion: dispensed.prescriptionVersion },
        }),
        headers: commandHeaders(testCase.doctorCookie),
        method: 'POST',
      },
    )

    expect(withdrawalResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await withdrawalResponse.json())).toMatchObject({
      error: {
        code: 'WORKFLOW_CONFLICT',
        conflict: {
          currentStatus: 'dispensing-started',
          currentVersion: String(dispensed.prescriptionVersion),
          owner: 'prescription',
          resource: `Prescription/${prescription.prescriptionId}`,
        },
        message: 'The prescription cannot be withdrawn because its current state is "dispensing-started"',
      },
    })
    const completedDetailResponse = await runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${testCase.caseId}`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(doctorCompletedCaseDetailSchema.parse(
      await completedDetailResponse.json(),
    )).toMatchObject({
      medicationConclusion: {
        prescriptions: [{
          status: 'paid',
          withdrawalSupported: false,
        }],
      },
    })
    expectCommandAuditOutcomes(runtime, 'prescription.withdraw', ['failed'])
    const requestResponse = await runtime.app.request(
      `/fhir/R5/MedicationRequest/${medication.medicationRequestId}`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(fhirResourceSchema.parse(await requestResponse.json())).toMatchObject({
      meta: { versionId: medication.medicationRequestVersion },
      status: 'active',
    })
    const dispenseSearchResponse = await runtime.app.request(
      `/fhir/R5/MedicationDispense?prescription=MedicationRequest/${medication.medicationRequestId}&_total=accurate`,
      { headers: { cookie: testCase.doctorCookie } },
    )
    expect(fhirBundleSchema.parse(await dispenseSearchResponse.json()).total).toBe(1)
  })

  it('exposes mild-observation diagnosis codes and enforces tiered prerequisites for prescription vs no-medication', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-tiered-order-prereq-http-'))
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

    // O03: all 5 mild-observation and symptom diagnosis codes are exposed alongside existing codes
    const catalogResponse = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogResponse.status).toBe(200)
    const catalog = clinicalCatalogSchema.parse(await catalogResponse.json())
    expect(catalog.diagnoses.map(item => item.code)).toEqual(expect.arrayContaining([
      'Z03.9',
      'Z71.1',
      'Z71.9',
      'R05',
      'R51',
      'J06.9',
      'R07.4',
      'R50.9',
    ]))

    await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
    let encounterVersion = started.encounterVersion

    // Zero diagnosis still blocks confirm-no-medication with 409 DIAGNOSIS_UNCONFIRMED
    const zeroDxNoMed = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(zeroDxNoMed.status).toBe(409)
    expect(apiErrorSchema.parse(await zeroDxNoMed.json())).toMatchObject({
      error: { code: 'DIAGNOSIS_UNCONFIRMED' },
    })

    // Confirm R05 as provisional primary diagnosis
    const saveProvisional = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: {
            entries: [{ catalogItemId: 'diagnosis-cough', role: 'primary', verificationStatus: 'provisional' }],
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(saveProvisional.status).toBe(200)
    const confirmProvisional = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: 1 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(confirmProvisional.status).toBe(200)
    encounterVersion = confirmDiagnosisResponseSchema.parse(await confirmProvisional.json()).data.encounterVersion

    // Prescription issuance still strictly requires confirmed primary diagnosis
    const saveRxDraft = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: {
            expectedDraftVersion: 0,
            items: [{
              catalogItemId: 'medication-acetaminophen',
              courseDays: 3,
              doseText: '0.5 g',
              frequencyCode: 'PRN',
              quantity: 6,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(saveRxDraft.status).toBe(200)
    const rxDraftVersion = prescriptionDraftResponseSchema.parse(await saveRxDraft.json()).data.draftVersion
    const blockedRxIssue = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: rxDraftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(blockedRxIssue.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedRxIssue.json())).toMatchObject({
      error: {
        code: 'DIAGNOSIS_UNCONFIRMED',
        message: expect.stringContaining('主诊断仍为初步'),
      },
    })

    // No-medication conclusion succeeds with provisional primary diagnosis and records audit
    const provisionalNoMed = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: rxDraftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(provisionalNoMed.status, await provisionalNoMed.clone().text()).toBe(200)
    const provisionalNoMedParsed = confirmNoMedicationResponseSchema.parse(await provisionalNoMed.json())
    await expectCommandAudit(runtime, doctorCookie, provisionalNoMedParsed.auditId, 'encounter.confirm-no-medication')

    // Withdraw no-medication, switch primary diagnosis to unconfirmed Z71.1, and verify same tiered split
    const withdrawNoMed = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/withdraw-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: {
            conclusionId: provisionalNoMedParsed.data.noMedication.id,
            expectedConclusionVersion: provisionalNoMedParsed.data.noMedication.version,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(withdrawNoMed.status, await withdrawNoMed.clone().text()).toBe(200)

    const saveUnconfirmed = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: {
            entries: [{
              catalogItemId: 'diagnosis-feared-complaint-no-diagnosis',
              role: 'primary',
              verificationStatus: 'unconfirmed',
            }],
            expectedDraftVersion: 2,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(saveUnconfirmed.status).toBe(200)
    const confirmUnconfirmed = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: 3 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(confirmUnconfirmed.status).toBe(200)
    encounterVersion = confirmDiagnosisResponseSchema.parse(await confirmUnconfirmed.json()).data.encounterVersion

    const unconfirmedRxDraft = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: {
            expectedDraftVersion: provisionalNoMedParsed.data.draftVersion,
            items: [{
              catalogItemId: 'medication-acetaminophen',
              courseDays: 3,
              doseText: '0.5 g',
              frequencyCode: 'PRN',
              quantity: 6,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(unconfirmedRxDraft.status).toBe(200)
    const unconfirmedRxDraftVersion = prescriptionDraftResponseSchema.parse(await unconfirmedRxDraft.json()).data.draftVersion

    const blockedUnconfirmedRx = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: unconfirmedRxDraftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(blockedUnconfirmedRx.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedUnconfirmedRx.json())).toMatchObject({
      error: { code: 'DIAGNOSIS_UNCONFIRMED' },
    })

    const unconfirmedNoMed = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: encounterVersion },
          input: { expectedDraftVersion: unconfirmedRxDraftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(unconfirmedNoMed.status, await unconfirmedNoMed.clone().text()).toBe(200)
    expect(confirmNoMedicationResponseSchema.parse(await unconfirmedNoMed.json()).data.noMedication).toBeDefined()
  })

})
