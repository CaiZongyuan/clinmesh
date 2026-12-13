import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentSessionDetailSchema,
  clinicalEntitiesResponseSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import {
  apiErrorSchema,
  clinicalSignPreviewResponseSchema,
  confirmDiagnosisResponseSchema,
  confirmNoMedicationResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  firstVisitDraftResponseSchema,
  issueLaboratoryRequestResponseSchema,
  issuePrescriptionResponseSchema,
  laboratoryRequestDraftResponseSchema,
  prescriptionDraftResponseSchema,
  revisitDraftResponseSchema,
  startVisitResponseSchema,
} from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/modules/data-governance/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { satisfyOutpatientOrderPrerequisites, signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  createCompletionReadyConsultation,
  createOutpatientWorkflowHarness,
  createReportedCase,
  createTriagedCase,
  dispatchAfterQualityChecks,
  payIndependentLaboratoryRequest,
  selectAdditionalDoctorRole,
  startSyntheticPatientConsultation,
  structuredClinicalDocument,
  useLegacyMedicationCatalog,
} from './fixtures/outpatient-workflow-http-helpers.ts'

describe('outpatient responsibility HTTP authorization (#694)', () => {
  const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()

  afterEach(cleanup)

  async function setupRuntime(prefix: string, extra?: { withMirage?: boolean }) {
    const directory = await mkdtemp(join(tmpdir(), prefix))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      ...(extra?.withMirage === true
        ? { enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'agent-mirage'] as const }
        : {}),
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    return { password, runtime }
  }

  it('allows same-role read while awaiting-doctor, then blocks non-responsible doctor on case detail and delegated diagnostics routes', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w0-2a-case-read-')
    const triaged = await createTriagedCase(runtime, password)
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)

    const delegatedReadPaths = [
      `/api/his/v1/doctor/cases/${triaged.caseId}`,
      `/api/his/v1/doctor/cases/${triaged.caseId}/examination-services`,
      `/api/his/v1/doctor/cases/${triaged.caseId}/imaging-services`,
      `/api/his/v1/doctor/cases/${triaged.caseId}/pathology-services`,
      `/api/his/v1/doctor/cases/${triaged.caseId}/reference-catalogs/laboratory`,
    ]

    // While awaiting-doctor (no responsibility record yet), any outpatient-doctor may read to open & accept the visit.
    for (const path of delegatedReadPaths) {
      const response = await runtime.app.request(path, { headers: { cookie: otherDoctorCookie } })
      expect(response.status, `awaiting-doctor read failed for ${path}`).toBe(200)
    }

    // Doctor A starts the first visit and becomes the sole responsible outpatient doctor.
    const startResponse = await runtime.app.request(
      `/api/his/v1/encounters/${triaged.registration.encounterId}/actions/start-first-visit`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${triaged.registration.encounterId}`]: '2',
            [`Task/${triaged.triage.doctorTaskId}`]: '1',
          },
          input: {},
        }),
        headers: commandHeaders(triaged.doctorCookie),
        method: 'POST',
      },
    )
    expect(startResponse.status).toBe(200)
    expect(startVisitResponseSchema.parse(await startResponse.json()).data.status).toBe('first-visit')

    // Responsible doctor A continues to read case detail and all delegated diagnostics routes.
    for (const path of delegatedReadPaths) {
      const response = await runtime.app.request(path, { headers: { cookie: triaged.doctorCookie } })
      expect(response.status, `responsible doctor read failed for ${path}`).toBe(200)
      if (path === `/api/his/v1/doctor/cases/${triaged.caseId}`) {
        expect(doctorCaseDetailSchema.parse(await response.json()).status).toBe('first-visit')
      }
    }

    // Non-responsible doctor B is rejected with 403 ROLE_NOT_ALLOWED across case detail & all delegated diagnostics routes.
    for (const path of delegatedReadPaths) {
      const response = await runtime.app.request(path, { headers: { cookie: otherDoctorCookie } })
      expect(response.status, `expected 403 for non-responsible doctor on ${path}`).toBe(403)
      expect(apiErrorSchema.parse(await response.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }
  })

  it('requires case responsibility for encounter completion preview and completion', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w0-2a-completion-')
    const triaged = await createTriagedCase(runtime, password)
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)

    // Unassigned (awaiting-doctor) encounter must reject completion preview, completion (including empty/wrong expectedVersions), and representative outpatient writes with 403 ROLE_NOT_ALLOWED.
    const unassignedPreview = await runtime.app.request(
      `/api/his/v1/encounters/${triaged.registration.encounterId}/completion`,
      { headers: { cookie: triaged.doctorCookie } },
    )
    expect(unassignedPreview.status).toBe(403)
    expect(apiErrorSchema.parse(await unassignedPreview.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    for (const expectedVersions of [
      { [`Encounter/${triaged.registration.encounterId}`]: '2' },
      { 'Encounter/other-encounter': '1' },
    ]) {
      const unassignedComplete = await runtime.app.request(
        `/api/his/v1/encounters/${triaged.registration.encounterId}/actions/complete`,
        {
          body: JSON.stringify({
            expectedVersions,
            input: {},
          }),
          headers: commandHeaders(triaged.doctorCookie),
          method: 'POST',
        },
      )
      expect(unassignedComplete.status).toBe(403)
      expect(apiErrorSchema.parse(await unassignedComplete.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }

    const unassignedWrites = [
      {
        body: {
          expectedVersions: { [`Encounter/${triaged.registration.encounterId}`]: '2' },
          input: {
            entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }],
            expectedDraftVersion: 0,
          },
        },
        method: 'PUT',
        path: `/api/his/v1/encounters/${triaged.registration.encounterId}/diagnosis/draft`,
      },
      {
        body: {
          expectedVersions: { [`Encounter/${triaged.registration.encounterId}`]: '2' },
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
        },
        method: 'PUT',
        path: `/api/his/v1/encounters/${triaged.registration.encounterId}/prescription/draft`,
      },
      {
        body: {
          expectedVersions: { [`Encounter/${triaged.registration.encounterId}`]: '2' },
          input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
        },
        method: 'PUT',
        path: `/api/his/v1/encounters/${triaged.registration.encounterId}/clinical-document/draft`,
      },
    ] as const
    for (const write of unassignedWrites) {
      const response = await runtime.app.request(write.path, {
        body: JSON.stringify(write.body),
        headers: commandHeaders(triaged.doctorCookie),
        method: write.method,
      })
      expect(response.status, `expected 403 for awaiting-doctor write ${write.path}`).toBe(403)
      expect(apiErrorSchema.parse(await response.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }

    // Completion-ready consultation owned by doctor A.
    const ready = await createCompletionReadyConsultation(runtime, password)
    const encounterId = ready.started.encounterId

    // Non-responsible doctor B is blocked on completion preview.
    const otherPreview = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/completion`,
      { headers: { cookie: otherDoctorCookie } },
    )
    expect(otherPreview.status).toBe(403)
    expect(apiErrorSchema.parse(await otherPreview.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Non-responsible doctor B is blocked on complete (current, stale, or wrong-key expectedVersions) with zero side effects.
    for (const expectedVersions of [
      { [`Encounter/${encounterId}`]: ready.encounterVersion },
      { [`Encounter/${encounterId}`]: '999' },
      { 'Encounter/other-encounter': '1' },
    ]) {
      const otherComplete = await runtime.app.request(
        `/api/his/v1/encounters/${encounterId}/actions/complete`,
        {
          body: JSON.stringify({
            expectedVersions,
            input: {},
          }),
          headers: commandHeaders(otherDoctorCookie),
          method: 'POST',
        },
      )
      expect(otherComplete.status).toBe(403)
      expect(apiErrorSchema.parse(await otherComplete.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }

    // Non-responsible doctor B issuing an inpatient referral with stale encounterVersion must get 403 ROLE_NOT_ALLOWED (not 409).
    const otherReferral = await runtime.app.request(
      '/api/his/v1/inpatient/referrals',
      {
        body: JSON.stringify({
          input: {
            encounterId,
            encounterVersion: '999',
            reason: '非责任医生越权开具住院证',
            wardId: 'ward-general',
          },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(otherReferral.status).toBe(403)
    expect(apiErrorSchema.parse(await otherReferral.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Encounter remains in-progress and responsible doctor A can preview & complete normally.
    const ownerDetailBefore = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${ready.started.caseId}`,
      { headers: { cookie: ready.doctorCookie } },
    )).json())
    expect(ownerDetailBefore.encounter.status).toBe('in-progress')

    const ownerPreview = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/completion`,
      { headers: { cookie: ready.doctorCookie } },
    )
    expect(ownerPreview.status).toBe(200)
    expect(encounterCompletionPreviewSchema.parse(await ownerPreview.json()).canComplete).toBe(true)

    const ownerComplete = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/actions/complete`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: ready.encounterVersion },
          input: {},
        }),
        headers: commandHeaders(ready.doctorCookie),
        method: 'POST',
      },
    )
    expect(ownerComplete.status).toBe(200)
    expect(encounterCompletionResponseSchema.parse(await ownerComplete.json()).data.status).toBe('completed')
  })

  it('blocks non-responsible doctor on all 5 single-item diagnosis and prescription write endpoints with zero side effects', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w0-2a-diag-rx-')
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
    await signInitialOutpatientDocument(runtime, doctorCookie, started.caseId)
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)

    const readDetail = async (caseId: string) => doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())

    let encounterVersion = (await readDetail(started.caseId)).encounter.versionId!
    const encounterRef = `Encounter/${started.encounterId}`

    // 1. PUT /diagnosis/draft
    for (const version of [encounterVersion, '999']) {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
        {
          body: JSON.stringify({
            expectedVersions: { [encounterRef]: version },
            input: {
              entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }],
              expectedDraftVersion: 0,
            },
          }),
          headers: commandHeaders(otherDoctorCookie),
          method: 'PUT',
        },
      )
      expect(response.status).toBe(403)
      expect(apiErrorSchema.parse(await response.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }
    expect((await readDetail(started.caseId)).diagnosis).toBeUndefined()

    const ownerDiagDraft = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: encounterVersion },
          input: {
            entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }],
            expectedDraftVersion: 0,
          },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(ownerDiagDraft.status).toBe(200)
    const diagDraftVersion = diagnosisDraftResponseSchema.parse(await ownerDiagDraft.json()).data.draftVersion

    // 2. POST /diagnosis/actions/confirm
    for (const version of [encounterVersion, '999']) {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
        {
          body: JSON.stringify({
            expectedVersions: { [encounterRef]: version },
            input: { expectedDraftVersion: diagDraftVersion },
          }),
          headers: commandHeaders(otherDoctorCookie),
          method: 'POST',
        },
      )
      expect(response.status).toBe(403)
      expect(apiErrorSchema.parse(await response.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }
    expect((await readDetail(started.caseId)).diagnosis?.confirmation).toBeUndefined()

    const ownerDiagConfirm = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: encounterVersion },
          input: { expectedDraftVersion: diagDraftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(ownerDiagConfirm.status).toBe(200)
    encounterVersion = confirmDiagnosisResponseSchema.parse(await ownerDiagConfirm.json()).data.encounterVersion

    // 3. PUT /prescription/draft
    const rxItems = [{
      catalogItemId: 'medication-oseltamivir',
      courseDays: 5,
      doseText: '75 mg',
      frequencyCode: 'BID',
      quantity: 10,
      routeCode: 'PO',
    }]
    for (const version of [encounterVersion, '999']) {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
        {
          body: JSON.stringify({
            expectedVersions: { [encounterRef]: version },
            input: { expectedDraftVersion: 0, items: rxItems },
          }),
          headers: commandHeaders(otherDoctorCookie),
          method: 'PUT',
        },
      )
      expect(response.status).toBe(403)
      expect(apiErrorSchema.parse(await response.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }
    expect((await readDetail(started.caseId)).medicationConclusion).toBeUndefined()

    const ownerRxDraft = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: encounterVersion },
          input: { expectedDraftVersion: 0, items: rxItems },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )
    expect(ownerRxDraft.status).toBe(200)
    const rxDraftVersion = prescriptionDraftResponseSchema.parse(await ownerRxDraft.json()).data.draftVersion

    // 4. POST /prescription/actions/issue
    for (const version of [encounterVersion, '999']) {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
        {
          body: JSON.stringify({
            expectedVersions: { [encounterRef]: version },
            input: { expectedDraftVersion: rxDraftVersion },
          }),
          headers: commandHeaders(otherDoctorCookie),
          method: 'POST',
        },
      )
      expect(response.status).toBe(403)
      expect(apiErrorSchema.parse(await response.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }
    expect((await readDetail(started.caseId)).medicationConclusion?.prescription).toBeUndefined()

    const ownerRxIssue = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/prescription/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: encounterVersion },
          input: { expectedDraftVersion: rxDraftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(ownerRxIssue.status).toBe(200)
    expect(issuePrescriptionResponseSchema.parse(await ownerRxIssue.json()).data.prescription.status).toBe('signed')

    // 5. POST /medication-conclusion/actions/confirm-no-medication (on a second case owned by doctor A)
    const noMedReady = await createCompletionReadyConsultation(runtime, password, { medication: false })
    const noMedEncRef = `Encounter/${noMedReady.started.encounterId}`
    for (const version of [noMedReady.encounterVersion, '999']) {
      const response = await runtime.app.request(
        `/api/his/v1/encounters/${noMedReady.started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
        {
          body: JSON.stringify({
            expectedVersions: { [noMedEncRef]: version },
            input: { expectedDraftVersion: 0 },
          }),
          headers: commandHeaders(otherDoctorCookie),
          method: 'POST',
        },
      )
      expect(response.status).toBe(403)
      expect(apiErrorSchema.parse(await response.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }
    expect((await readDetail(noMedReady.started.caseId)).medicationConclusion?.noMedication).toBeUndefined()

    const ownerNoMed = await runtime.app.request(
      `/api/his/v1/encounters/${noMedReady.started.encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        body: JSON.stringify({
          expectedVersions: { [noMedEncRef]: noMedReady.encounterVersion },
          input: { expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )
    expect(ownerNoMed.status).toBe(200)
    expect(confirmNoMedicationResponseSchema.parse(await ownerNoMed.json()).data.noMedication.id).toBeTruthy()
  })

  it('blocks non-responsible doctor on pre-sign clinical document draft, legacy visit writes, and diagnostics cancel/retry/acknowledge', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w0-2a-audit-writes-')
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)

    // A. Pre-sign clinical document draft & diagnostics cancel / retry / acknowledge
    const { doctorCookie, started } = await startSyntheticPatientConsultation(runtime, password)
    const encounterRef = `Encounter/${started.encounterId}`

    const otherPreSignDraft = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: started.encounterVersion },
          input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'PUT',
      },
    )
    expect(otherPreSignDraft.status).toBe(403)
    expect(apiErrorSchema.parse(await otherPreSignDraft.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Confirm zero draft created
    const detailBeforeLab = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(detailBeforeLab.clinicalDocument).toBeUndefined()

    // Sign initial document + confirm primary diagnosis so doctor A can issue a laboratory request
    await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, started.caseId)
    const detailAfterPrereq = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const encVer = detailAfterPrereq.encounter.versionId!

    // Stale-version lab draft save by doctor B must still return 403 ROLE_NOT_ALLOWED (not 409)
    const otherStaleLabDraft = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: '999' },
          input: { catalogItemId: 'lab-cbc', expectedDraftVersion: 0, indicationCode: 'fever' },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'PUT',
      },
    )
    expect(otherStaleLabDraft.status).toBe(403)
    expect(apiErrorSchema.parse(await otherStaleLabDraft.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Doctor A saves draft & issues lab request
    const labDraft = laboratoryRequestDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/draft`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: encVer },
          input: { catalogItemId: 'lab-cbc', expectedDraftVersion: 0, indicationCode: 'fever' },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'PUT',
      },
    )).json()).data

    const issuedLab = issueLaboratoryRequestResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/laboratory-request/actions/issue`,
      {
        body: JSON.stringify({
          expectedVersions: { [encounterRef]: encVer },
          input: { expectedDraftVersion: labDraft.draftVersion },
        }),
        headers: commandHeaders(doctorCookie),
        method: 'POST',
      },
    )).json()).data.request

    // Doctor B attempting cancel must receive 403 ROLE_NOT_ALLOWED (not 409 WORKFLOW_CONFLICT)
    const otherCancel = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${issuedLab.id}/actions/cancel`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`ServiceRequest/${issuedLab.serviceRequestId}`]: issuedLab.serviceRequestVersion,
            [`Task/${issuedLab.taskId}`]: issuedLab.taskVersion,
          },
          input: { expectedRequestVersion: issuedLab.version, reasonCode: 'no-longer-needed' },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(otherCancel.status).toBe(403)
    expect(apiErrorSchema.parse(await otherCancel.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Doctor B attempting retry-generation must receive 403 ROLE_NOT_ALLOWED (not 409)
    const otherRetry = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${issuedLab.id}/actions/retry-generation`,
      {
        body: JSON.stringify({
          expectedVersions: { [`Task/${issuedLab.taskId}`]: '999' },
          input: { expectedRequestVersion: issuedLab.version },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(otherRetry.status).toBe(403)
    expect(apiErrorSchema.parse(await otherRetry.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Pay & report the lab request so we can test acknowledge with stale expectedVersions by doctor B
    await payIndependentLaboratoryRequest(runtime, password, started.caseId, issuedLab)
    for (const kind of ['laboratory.accept-request', 'laboratory.start-request', 'laboratory.report-request']) {
      expect(await dispatchAfterQualityChecks(runtime)).toMatchObject({ kind, status: 'completed' })
    }
    const detailWithReport = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.caseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const reportedLab = detailWithReport.laboratoryRequests!.requests.find(item => item.id === issuedLab.id)!

    const otherAck = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${reportedLab.id}/reports/${reportedLab.report!.diagnosticReportId}/actions/acknowledge`,
      {
        body: JSON.stringify({
          expectedVersions: { [`DiagnosticReport/${reportedLab.report!.diagnosticReportId}`]: '999' },
          input: { expectedRequestVersion: reportedLab.version },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(otherAck.status).toBe(403)
    expect(apiErrorSchema.parse(await otherAck.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // B. Legacy first-visit & revisit flow writes by non-responsible doctor B
    const legacyCase = await createTriagedCase(runtime, password)
    const legacyEncId = legacyCase.registration.encounterId
    const legacyEncRef = `Encounter/${legacyEncId}`
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${legacyEncId}/actions/start-first-visit`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [legacyEncRef]: '2',
            [`Task/${legacyCase.triage.doctorTaskId}`]: '1',
          },
          input: {},
        }),
        headers: commandHeaders(legacyCase.doctorCookie),
        method: 'POST',
      },
    )).status).toBe(200)

    const otherFirstVisitDraft = await runtime.app.request(
      `/api/his/v1/encounters/${legacyEncId}/drafts/first-visit`,
      {
        body: JSON.stringify({
          expectedVersions: { [legacyEncRef]: '3' },
          input: {
            assessment: '非责任医生尝试写入初诊草稿',
            expectedDraftVersion: 0,
            historyOfPresentIllness: '非责任医生尝试写入现病史',
          },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'PUT',
      },
    )
    expect(otherFirstVisitDraft.status).toBe(403)
    expect(apiErrorSchema.parse(await otherFirstVisitDraft.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const ownerFirstVisitDraft = firstVisitDraftResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${legacyEncId}/drafts/first-visit`,
      {
        body: JSON.stringify({
          expectedVersions: { [legacyEncRef]: '3' },
          input: {
            assessment: '主接诊医生记录初诊评估',
            expectedDraftVersion: 0,
            historyOfPresentIllness: '发热两天伴咳嗽',
          },
        }),
        headers: commandHeaders(legacyCase.doctorCookie),
        method: 'PUT',
      },
    )).json()).data

    const otherLegacyLabOrder = await runtime.app.request(
      `/api/his/v1/encounters/${legacyEncId}/actions/issue-laboratory-order`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [legacyEncRef]: '3',
            [`Task/${legacyCase.triage.doctorTaskId}`]: '2',
          },
          input: {
            catalogItemId: 'lab-cbc',
            expectedDraftVersion: ownerFirstVisitDraft.draftVersion,
            indicationCode: 'fever',
          },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(otherLegacyLabOrder.status).toBe(403)
    expect(apiErrorSchema.parse(await otherLegacyLabOrder.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
  })

  it('blocks non-responsible doctor on legacy revisit start, draft, preview-sign, and sign-and-complete', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-w0-2a-legacy-revisit-')
    useLegacyMedicationCatalog(runtime)
    const reported = await createReportedCase(runtime, password)
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)
    const revEncId = reported.registration.encounterId
    const revEncRef = `Encounter/${revEncId}`

    // Non-responsible doctor B cannot start revisit
    const otherStartRevisit = await runtime.app.request(
      `/api/his/v1/encounters/${revEncId}/actions/start-revisit`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [revEncRef]: '5',
            [`Task/${reported.report.taskId}`]: '1',
          },
          input: {},
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(otherStartRevisit.status).toBe(403)
    expect(apiErrorSchema.parse(await otherStartRevisit.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Responsible doctor A starts revisit & saves draft
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${revEncId}/actions/start-revisit`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [revEncRef]: '5',
            [`Task/${reported.report.taskId}`]: '1',
          },
          input: {},
        }),
        headers: commandHeaders(reported.doctorCookie),
        method: 'POST',
      },
    )).status).toBe(200)

    const otherRevisitDraft = await runtime.app.request(
      `/api/his/v1/encounters/${revEncId}/drafts/revisit`,
      {
        body: JSON.stringify({
          expectedVersions: { [revEncRef]: '6' },
          input: {
            diagnosis: { code: 'J10.1', display: '流感伴其他呼吸道表现，季节性流感病毒已标明' },
            document: { assessment: '非责任医生评估', plan: '非责任医生计划' },
            expectedVersions: { documentDraft: 0, prescription: 0, revisitDraft: 0 },
            medications: [{
              catalogItemId: 'medication-oseltamivir',
              doseText: '75 mg',
              frequencyCode: 'BID',
              quantity: 10,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'PUT',
      },
    )
    expect(otherRevisitDraft.status).toBe(403)
    expect(apiErrorSchema.parse(await otherRevisitDraft.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const ownerDraftResponse = await runtime.app.request(
      `/api/his/v1/encounters/${revEncId}/drafts/revisit`,
      {
        body: JSON.stringify({
          expectedVersions: { [revEncRef]: '6' },
          input: {
            diagnosis: { code: 'J10.1', display: '流感伴其他呼吸道表现，季节性流感病毒已标明' },
            document: { assessment: '甲型流感，生命体征稳定。', plan: '口服抗病毒药物，对症处理。' },
            expectedVersions: { documentDraft: 0, prescription: 0, revisitDraft: 0 },
            medications: [{
              catalogItemId: 'medication-oseltamivir',
              doseText: '75 mg',
              frequencyCode: 'BID',
              quantity: 10,
              routeCode: 'PO',
            }],
          },
        }),
        headers: commandHeaders(reported.doctorCookie),
        method: 'PUT',
      },
    )
    expect(ownerDraftResponse.status).toBe(200)
    const ownerDraft = revisitDraftResponseSchema.parse(await ownerDraftResponse.json()).data
    const signExpectedVersions: Record<string, string> = {
      [revEncRef]: '6',
      [`Task/${reported.report.taskId}`]: '2',
      [`Condition/${ownerDraft.conditionId}`]: '1',
      ...Object.fromEntries(ownerDraft.medicationRequestIds.map(id => [`MedicationRequest/${id}`, '1'])),
    }

    const otherPreviewSign = await runtime.app.request(
      `/api/his/v1/encounters/${revEncId}/actions/preview-sign`,
      {
        body: JSON.stringify({
          expectedVersions: signExpectedVersions,
          input: { expectedDraftVersions: { documentDraft: 1, prescription: 1, revisitDraft: 1 } },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(otherPreviewSign.status).toBe(403)
    expect(apiErrorSchema.parse(await otherPreviewSign.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const ownerPreviewSign = clinicalSignPreviewResponseSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${revEncId}/actions/preview-sign`,
      {
        body: JSON.stringify({
          expectedVersions: signExpectedVersions,
          input: { expectedDraftVersions: { documentDraft: 1, prescription: 1, revisitDraft: 1 } },
        }),
        headers: commandHeaders(reported.doctorCookie),
        method: 'POST',
      },
    )).json()).data

    const otherSignAndComplete = await runtime.app.request(
      `/api/his/v1/encounters/${revEncId}/actions/sign-and-complete`,
      {
        body: JSON.stringify({
          expectedVersions: signExpectedVersions,
          input: {
            commitToken: ownerPreviewSign.commitToken,
            previewId: ownerPreviewSign.previewId,
          },
        }),
        headers: commandHeaders(otherDoctorCookie),
        method: 'POST',
      },
    )
    expect(otherSignAndComplete.status).toBe(403)
    expect(apiErrorSchema.parse(await otherSignAndComplete.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
  })

  it('propagates real actor identity to clinician assistant and Mirage so only the responsible doctor can read assigned case summaries', async () => {
    const mirageExecSchema = z.object({
      stdout: z.string(),
      stderr: z.string(),
      exitCode: z.number(),
    })

    const { password, runtime } = await setupRuntime('clinmesh-w0-2a-agent-read-', {
      withMirage: true,
    })
    const triaged = await createTriagedCase(runtime, password)
    const otherDoctorCookie = await selectAdditionalDoctorRole(runtime, password)

    // Responsible doctor A accepts the visit and binds case responsibility.
    const startResponse = await runtime.app.request(
      `/api/his/v1/encounters/${triaged.registration.encounterId}/actions/start-first-visit`,
      {
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${triaged.registration.encounterId}`]: '2',
            [`Task/${triaged.triage.doctorTaskId}`]: '1',
          },
          input: {},
        }),
        headers: commandHeaders(triaged.doctorCookie),
        method: 'POST',
      },
    )
    expect(startResponse.status).toBe(200)

    const ownerCaseDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${triaged.caseId}`,
      { headers: { cookie: triaged.doctorCookie } },
    )).json())
    const patientName = ownerCaseDetail.patient.name
    const chiefComplaint = ownerCaseDetail.triage?.chiefComplaint ?? ''
    expect(patientName.length).toBeGreaterThan(0)
    expect(chiefComplaint.length).toBeGreaterThan(0)

    const execMirageSummary = async (cookie: string) => {
      const response = await runtime.app.request('/api/agent/mirage/v1/exec', {
        method: 'POST',
        headers: {
          cookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          command: 'cat /clinical/read-view/summary.md',
          caseId: triaged.caseId,
          encounterId: triaged.registration.encounterId,
        }),
      })
      expect(response.status).toBe(200)
      return mirageExecSchema.parse(await response.json())
    }

    const waitForIdle = async (cookie: string, sessionId: string) => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
          headers: { cookie },
        })
        expect(res.status).toBe(200)
        const detail = agentSessionDetailSchema.parse(await res.json())
        if (detail.session.status !== 'running') return detail
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      throw new Error(`Timed out waiting for session ${sessionId} to become idle`)
    }

    // 1. Agent Mirage VFS read: responsible doctor A succeeds; non-responsible doctor B fails closed.
    const ownerMirage = await execMirageSummary(triaged.doctorCookie)
    expect(ownerMirage.exitCode).toBe(0)
    expect(ownerMirage.stdout).toContain(patientName)
    expect(ownerMirage.stdout).toContain(chiefComplaint)

    const otherMirage = await execMirageSummary(otherDoctorCookie)
    expect(otherMirage.exitCode).toBe(0)
    expect(otherMirage.stdout).toContain('无法读取当前病例的医生可见摘要')
    expect(otherMirage.stdout).not.toContain(patientName)
    expect(otherMirage.stdout).not.toContain(chiefComplaint)

    // 2. Clinical entities mention endpoint: responsible doctor A sees entities; doctor B gets empty list.
    const entitiesUrl = `/api/agents/clinical-entities?encounterId=${encodeURIComponent(triaged.registration.encounterId)}&caseId=${encodeURIComponent(triaged.caseId)}`
    const ownerEntities = clinicalEntitiesResponseSchema.parse(await (await runtime.app.request(entitiesUrl, {
      headers: { cookie: triaged.doctorCookie },
    })).json())
    expect(ownerEntities.entities.length).toBeGreaterThan(0)

    const otherEntities = clinicalEntitiesResponseSchema.parse(await (await runtime.app.request(entitiesUrl, {
      headers: { cookie: otherDoctorCookie },
    })).json())
    expect(otherEntities.entities).toHaveLength(0)

    // 3. Clinician Assistant session & read_visible_case_summary tool: responsible doctor A reads real summary; doctor B is denied.
    const createAssistantSession = async (cookie: string) => {
      const res = await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: {
          cookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          caseId: triaged.caseId,
          encounterId: triaged.registration.encounterId,
        }),
      })
      expect(res.status).toBe(201)
      return agentSessionDetailSchema.parse(await res.json())
    }

    const sendMockSummaryPrompt = async (cookie: string, sessionId: string) => {
      const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie,
          origin: 'http://localhost',
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify({ content: '请帮我整理当前病例摘要' }),
      })
      expect(sendRes.status).toBe(202)
      return waitForIdle(cookie, sessionId)
    }

    const ownerSession = await createAssistantSession(triaged.doctorCookie)
    expect(ownerSession.session.patientName).toBe(patientName)
    const ownerIdle = await sendMockSummaryPrompt(triaged.doctorCookie, ownerSession.session.sessionId)
    const ownerToolOutputs = ownerIdle.messages
      .flatMap(message => message.blocks)
      .flatMap(block => (block.type === 'tool-call' && block.name === 'read_visible_case_summary' ? [block.output ?? ''] : []))
      .join('\n')
    expect(ownerToolOutputs).toContain(patientName)
    expect(ownerToolOutputs).toContain(chiefComplaint)

    // Unrelated doctor B is rejected at session creation (403 ROLE_NOT_ALLOWED) without leaking patient/encounter IDs
    const otherCreateRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: {
        cookie: otherDoctorCookie,
        origin: 'http://localhost',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        caseId: triaged.caseId,
        encounterId: triaged.registration.encounterId,
      }),
    })
    const otherCreateText = await otherCreateRes.clone().text()
    expect(otherCreateRes.status).toBe(403)
    expect(apiErrorSchema.parse(await otherCreateRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    expect(otherCreateText).not.toContain(patientName)
    expect(otherCreateText).not.toContain(chiefComplaint)
  })
})
