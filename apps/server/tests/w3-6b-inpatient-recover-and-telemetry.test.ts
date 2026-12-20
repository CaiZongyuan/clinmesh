import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CHANGESET_SAGA_DEFINITION_VERSION,
  adoptClinicalChangesetResponseSchema,
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  proposeClinicalChangesetResponseSchema,
  readClinicalChangesetResponseSchema,
  recoverClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  inpatientFullCatalogSchema,
  inpatientFullClinicalResponseSchema,
  inpatientFullClinicalSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import { inpatientDischargeResponseSchema } from '@clinmesh/contracts/inpatient-discharge'
import {
  inpatientInvestigationCatalogSchema,
  inpatientInvestigationResponseSchema,
  inpatientInvestigationsSchema,
} from '@clinmesh/contracts/inpatient-investigations'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALLOWLISTED_LOG_FIELDS,
  ALLOWLISTED_SPAN_ATTRIBUTE_KEYS,
  AuditQuery,
  DEFAULT_ENABLED_MODULE_IDS,
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_SPAN_NAMES,
  createClinMeshTelemetry,
} from '../src/kernel/index.ts'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/ports.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  signIn,
  startSyntheticPatientConsultation,
  type TestRuntime,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { withLockedPreview } from './fixtures/locked-preview.ts'

const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'ClinMesh-W3-6b-Synthetic-Password-Aa1!'

interface CapturedLogSink {
  readonly lines: string[]
  readonly records: Array<Record<string, unknown>>
  readonly destination: { write(chunk: string): void }
}

function createLogCapture(): CapturedLogSink {
  const lines: string[] = []
  const records: Array<Record<string, unknown>> = []
  return {
    lines,
    records,
    destination: {
      write(chunk: string) {
        for (const rawLine of chunk.split('\n')) {
          const trimmed = rawLine.trim()
          if (trimmed.length === 0) continue
          lines.push(trimmed)
          records.push(JSON.parse(trimmed) as Record<string, unknown>)
        }
      },
    },
  }
}

async function createChangesetEnabledRuntime(
  cleanups: Array<() => Promise<void>>,
  extraOptions: Partial<Parameters<typeof createClinMeshRuntime>[0]> = {},
): Promise<TestRuntime> {
  const runtime = await createClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'test-w3-6b-auth-secret-with-at-least-32-chars',
    chatCompletionsProvider: new QueuePersonaProvider(),
    consultationModel: 'fake-consultation-model',
    cursorSecret: 'test-w3-6b-cursor-secret-with-at-least-32-chars',
    databasePath: ':memory:',
    demoPassword: TEST_PASSWORD,
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
    investigationModel: 'fake-investigation-model',
    migrationMode: 'apply',
    patientPersonaModel: 'fake-persona-model',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [ORIGIN],
    ...extraOptions,
  })
  cleanups.push(async () => { await runtime.close() })
  return runtime
}

function previewHeaders(cookie: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie,
    origin: ORIGIN,
  }
}

function cmdHeaders(cookie: string, idempotencyKey: string = randomUUID()): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie,
    'idempotency-key': idempotencyKey,
    origin: ORIGIN,
  }
}

async function fetchSessionContext(runtime: TestRuntime, cookie: string) {
  const res = await runtime.app.request('/api/auth/context', { headers: { cookie } })
  expect(res.status).toBe(200)
  return sessionContextSchema.parse(await res.json())
}

async function issueDoctorAssistGrant(
  runtime: TestRuntime,
  adminCookie: string,
  practitionerRoleId: string,
  operationIds: readonly string[],
): Promise<{ readonly token: string; readonly agentActorId: string; readonly grantId: string }> {
  const adminHeaders = new Headers({
    cookie: adminCookie,
    origin: ORIGIN,
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const client = await runtime.identity.createAgentClient(
    adminHeaders,
    { name: `w3-6b-agent-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  const grant = await runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: client.agentClientId,
      operationIds: [...operationIds],
      practitionerRoleId,
      purpose: 'assist',
      ttlSeconds: 3_600,
    },
    randomUUID(),
  )
  return {
    token: grant.token,
    agentActorId: client.actorId,
    grantId: grant.grantId,
  }
}

async function createActivatedSameWardInpatientDoctor(input: {
  readonly runtime: TestRuntime
  readonly adminCookie: string
  readonly departmentId: string
  readonly wardId: string
  readonly displayName: string
  readonly email: string
}) {
  const createRes = await input.runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: commandHeaders(input.adminCookie),
    body: JSON.stringify({
      input: {
        displayName: input.displayName,
        email: input.email,
        roleAssignments: [{
          roleCode: 'inpatient-doctor',
          departmentId: input.departmentId,
          wardId: input.wardId,
        }],
      },
    }),
  })
  expect(createRes.status, await createRes.clone().text()).toBe(200)
  const created = createStaffAccountResponseSchema.parse(await createRes.json()).data

  const activateRes = await input.runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({
      activationCode: created.activationCode,
      password: TEST_PASSWORD,
    }),
  })
  expect(activateRes.status).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())

  const cookie = await signIn(input.runtime, input.email, TEST_PASSWORD)
  return {
    actorId: created.actorId,
    cookie,
    practitionerId: created.practitionerId,
    practitionerRoleId: created.roles[0]!.practitionerRoleId,
  }
}

async function admitAndReceivePatient(input: {
  readonly runtime: TestRuntime
  readonly registrarCookie: string
  readonly nurseCookie: string
  readonly doctorCookie?: string
  readonly bedId?: string
  readonly existingPatientId?: string
  readonly patientName?: string
  readonly diagnosisId?: string
}) {
  let patientId: string
  let patientVersion: string
  if (input.existingPatientId !== undefined) {
    const patientFhirRes = await input.runtime.app.request(`/fhir/R5/Patient/${input.existingPatientId}`, {
      headers: { cookie: input.registrarCookie },
    })
    expect(patientFhirRes.status).toBe(200)
    const patientFhir = fhirResourceSchema.parse(await patientFhirRes.json())
    patientId = patientFhir.id
    patientVersion = patientFhir.meta!.versionId!
  } else {
    const createPatientRes = await input.runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(input.registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1968-07-15',
          gender: 'male',
          identifier: `PAT-W36B-${randomUUID().slice(0, 8)}`,
          name: input.patientName ?? '住院签批恢复测试患者',
        },
      }),
    })
    expect(createPatientRes.status, await createPatientRes.clone().text()).toBe(200)
    const createdPatient = createPatientResponseSchema.parse(await createPatientRes.json()).data.patient
    patientId = createdPatient.id
    patientVersion = createdPatient.versionId
  }

  const admitRes = await input.runtime.app.request('/api/his/v1/inpatient/admissions', {
    method: 'POST',
    headers: commandHeaders(input.registrarCookie),
    body: JSON.stringify({
      input: {
        expectedEpoch: 'epoch-1',
        patientId,
        patientVersion,
        admissionRoute: 'direct',
        wardId: 'ward-general',
        depositFen: 200_000,
      },
    }),
  })
  expect(admitRes.status, await admitRes.clone().text()).toBe(200)
  const admitted = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission

  const receiveRes = await input.runtime.app.request(
    `/api/his/v1/inpatient/admissions/${admitted.id}/receive`,
    {
      method: 'POST',
      headers: commandHeaders(input.nurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: admitted.versionId,
          bedId: input.bedId ?? 'bed-general-1',
        },
      }),
    },
  )
  expect(receiveRes.status, await receiveRes.clone().text()).toBe(200)
  let received = inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission

  // 若传入住院医生会话，自动确认入院主诊断（及次要诊断）以满足住院药品适应症规则
  if (input.doctorCookie !== undefined) {
    const clinicalCatalogRes = await input.runtime.app.request('/api/his/v1/inpatient/clinical-catalog', {
      headers: { cookie: input.doctorCookie },
    })
    expect(clinicalCatalogRes.status).toBe(200)
    const clinicalCatalog = inpatientFullCatalogSchema.parse(await clinicalCatalogRes.json())
    const diagEntries = clinicalCatalog.diagnoses.filter(diag => input.diagnosisId === undefined || diag.id === input.diagnosisId).slice(0, 1).map((diag) => ({
      catalogItemId: diag.id,
      role: 'primary' as const,
      admissionCondition: '1' as const,
    }))
    if (diagEntries.length > 0) {
      const confirmDxRes = await input.runtime.app.request(
        `/api/his/v1/inpatient/admissions/${received.id}/diagnoses/confirm`,
        {
          method: 'POST',
          headers: commandHeaders(input.doctorCookie),
          body: JSON.stringify({
            input: {
              encounterVersion: received.versionId,
              expectedRevision: 0,
              entries: diagEntries,
            },
          }),
        },
      )
      expect(confirmDxRes.status, await confirmDxRes.clone().text()).toBe(200)
      const detailRes = await input.runtime.app.request(`/api/his/v1/inpatient/admissions/${received.id}`, {
        headers: { cookie: input.doctorCookie },
      })
      expect(detailRes.status).toBe(200)
      received = (await detailRes.json() as { admission: typeof received }).admission
    }
  }

  return {
    admission: received,
    patientId,
  }
}

async function readInpatientCatalogs(runtime: TestRuntime, doctorCookie: string) {
  const [clinicalRes, invRes] = await Promise.all([
    runtime.app.request('/api/his/v1/inpatient/clinical-catalog', { headers: { cookie: doctorCookie } }),
    runtime.app.request('/api/his/v1/inpatient/investigation-catalog', { headers: { cookie: doctorCookie } }),
  ])
  expect(clinicalRes.status).toBe(200)
  expect(invRes.status).toBe(200)
  return {
    clinical: inpatientFullCatalogSchema.parse(await clinicalRes.json()),
    investigations: inpatientInvestigationCatalogSchema.parse(await invRes.json()),
  }
}

async function readInpatientClinical(runtime: TestRuntime, doctorCookie: string, admissionId: string) {
  const res = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admissionId}/clinical`, {
    headers: { cookie: doctorCookie },
  })
  expect(res.status).toBe(200)
  return inpatientFullClinicalSchema.parse(await res.json())
}

async function readInpatientInvestigations(runtime: TestRuntime, doctorCookie: string, admissionId: string) {
  const res = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admissionId}/investigations`, {
    headers: { cookie: doctorCookie },
  })
  expect(res.status).toBe(200)
  return inpatientInvestigationsSchema.parse(await res.json())
}

function buildServiceIssueEditOps(
  serviceItem: ReturnType<typeof inpatientFullCatalogSchema.parse>['services'][number],
  quantity = 1,
) {
  return [
    { kind: 'set' as const, fieldPath: 'inpatientOrder.kind', value: 'service' },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.duration', value: 'temporary' },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.catalogItemId', value: serviceItem.id },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.catalogVersion', value: serviceItem.version },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.doseQuantity', value: quantity },
  ]
}

function buildMedicationIssueEditOps(
  med: ReturnType<typeof inpatientFullCatalogSchema.parse>['medications'][number],
  extraReason?: string,
) {
  const firstDose = med.doses[0]!
  const routeCode = med.defaultRouteCode ?? med.allowedRouteCodes[0] ?? 'PO'
  return [
    { kind: 'set' as const, fieldPath: 'inpatientOrder.kind', value: 'medication' },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.duration', value: 'long' },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.catalogItemId', value: med.id },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.catalogVersion', value: med.version },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.doseText', value: firstDose.doseText },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.doseQuantity', value: firstDose.quantity },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.frequencyCode', value: 'QD' },
    { kind: 'set' as const, fieldPath: 'inpatientOrder.routeCode', value: routeCode },
    ...(extraReason === undefined
      ? []
      : [{ kind: 'set' as const, fieldPath: 'inpatientOrder.reason', value: extraReason }]),
  ]
}

async function previewAndSign(input: {
  readonly runtime: TestRuntime
  readonly cookie: string
  readonly subjectKind: 'inpatient' | 'outpatient'
  readonly subjectId: string
  readonly expectedRev: number
  readonly selectedGroupIds: readonly string[]
  readonly idempotencyKey?: string
}) {
  const previewRes = await input.runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
    method: 'POST',
    headers: previewHeaders(input.cookie),
    body: JSON.stringify({
      input: {
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
        expectedRev: input.expectedRev,
        selectedGroupIds: [...input.selectedGroupIds],
      },
    }),
  })
  expect(previewRes.status, await previewRes.clone().text()).toBe(200)
  const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())

  const signRes = await input.runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
    method: 'POST',
    headers: cmdHeaders(input.cookie, input.idempotencyKey),
    body: JSON.stringify({
      input: {
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
        expectedRev: preview.rev,
        selectedGroupIds: [...input.selectedGroupIds],
        previewDigest: preview.payloadDigest,
        expectedVersions: preview.expectedVersions,
      },
    }),
  })
  return { preview, signRes }
}

describe('Preview W3-6b: inpatient executors, recover & colleague takeover, startup interruption recovery, departure close, and OTel telemetry', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it.each([
    { doseText: '1片', doseQuantity: 1, canSign: true },
    { doseText: '3片', doseQuantity: 3, canSign: false },
  ])('住院制剂剂量 $doseText 在降级预演正确换算并保留极量拦截且无业务写入', async ({ doseText, doseQuantity, canSign }) => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const { admission } = await admitAndReceivePatient({ runtime, registrarCookie, nurseCookie, doctorCookie, diagnosisId: 'diagnosis-hypertension' })
    const { clinical } = await readInpatientCatalogs(runtime, doctorCookie)
    const medication = clinical.medications.find(item => item.id === 'medication-amlodipine')!
    expect(medication).toBeDefined()
    const edited = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({ input: {
        subjectKind: 'inpatient', subjectId: admission.id, expectedRev: 0,
        edits: [{ groupId: 'g-preparation-dose', groupKind: 'inpatient-order', orderAction: 'issue', action: 'patch',
          operations: buildMedicationIssueEditOps(medication).map(op => op.fieldPath === 'inpatientOrder.doseText' ? { ...op, value: doseText }
            : op.fieldPath === 'inpatientOrder.doseQuantity' ? { ...op, value: doseQuantity } : op),
        }],
      } }),
    })
    expect(edited.status, await edited.clone().text()).toBe(200)
    const changeset = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
    const proposal = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    let clockMs = 0
    proposal.setTestHooks?.({ nowMs: () => (clockMs += 100) })
    const response = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST', headers: previewHeaders(doctorCookie), body: JSON.stringify({ input: {
        subjectKind: 'inpatient', subjectId: admission.id, expectedRev: changeset.rev, selectedGroupIds: ['g-preparation-dose'],
      } }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const preview = previewClinicalChangesetSignResponseSchema.parse(await response.json())
    expect(preview, JSON.stringify(preview.groups)).toMatchObject({ degraded: true, canSign })
    if (canSign) expect(preview.groups[0]!.issues).toEqual([])
    else expect(preview.groups[0]!.issues).toContainEqual(expect.objectContaining({ severity: 'hard-block', code: 'MEDICATION_DOSE_LIMIT_EXCEEDED' }))
    const saved = await readInpatientClinical(runtime, doctorCookie, admission.id)
    expect(saved.orders).toEqual([])
    expect(saved.executions).toEqual([])
    expect(saved.chargesFen).toBe(0)
    proposal.setTestHooks?.(undefined)
  })

  it('executes inpatient-order (issue/request-stop/investigation-issue) and inpatient-discharge with Provenance drafting agents, unsigned draft warnings, departure close, and disabled-module no-op', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'clinmesh-discharge-preview-'))
    cleanups.push(async () => { await rm(tempDir, { recursive: true, force: true }) })
    const runtime = await createChangesetEnabledRuntime(cleanups, { databasePath: join(tempDir, 'hospital.sqlite') })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    // 准备院内住院检验目录项，并用合成病例患者办理入院以验证 laboratory 与 examination 住院检查开立
    const prepLabRes = await runtime.app.request('/api/his/v1/inpatient/pci-data/prepare', {
      method: 'POST',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({ input: { expectedEpoch: 'epoch-1' } }),
    })
    expect(prepLabRes.status, await prepLabRes.clone().text()).toBe(200)

    const { started } = await startSyntheticPatientConsultation(runtime, TEST_PASSWORD)
    const { admission } = await admitAndReceivePatient({
      runtime,
      registrarCookie,
      nurseCookie,
      doctorCookie,
      existingPatientId: started.patientId,
    })
    const catalogs = await readInpatientCatalogs(runtime, doctorCookie)
    const medItem = catalogs.clinical.medications[0]!
    const serviceItem = catalogs.clinical.services[0]!
    const labItem = catalogs.investigations.items.find(item => item.kind === 'laboratory' && item.available)!
    const examItem = catalogs.investigations.items.find(item => item.kind === 'examination' && item.available)!
    expect(medItem).toBeDefined()
    expect(serviceItem).toBeDefined()
    expect(labItem).toBeDefined()
    expect(examItem).toBeDefined()

    // 1. 智能体先起草一条住院药品医嘱草稿（g-med-agent）
    const medFirstDose = medItem.doses[0]!
    const medRoute = medItem.defaultRouteCode ?? medItem.allowedRouteCodes[0] ?? 'PO'
    const proposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: 0,
          turnId: 'turn-inpatient-001',
          proposals: [{
            groupId: 'g-med-agent',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            entries: [
              { fieldPath: 'inpatientOrder.kind', operation: 'set', value: 'medication', rationale: '智能体起草住院药品医嘱' },
              { fieldPath: 'inpatientOrder.duration', operation: 'set', value: 'long', rationale: '长期口服' },
              { fieldPath: 'inpatientOrder.catalogItemId', operation: 'set', value: medItem.id, rationale: '选择目录药品' },
              { fieldPath: 'inpatientOrder.catalogVersion', operation: 'set', value: medItem.version, rationale: '绑定目录版本' },
              { fieldPath: 'inpatientOrder.doseText', operation: 'set', value: medFirstDose.doseText, rationale: '标准剂量' },
              { fieldPath: 'inpatientOrder.doseQuantity', operation: 'set', value: medFirstDose.quantity, rationale: '每次数量' },
              { fieldPath: 'inpatientOrder.frequencyCode', operation: 'set', value: 'QD', rationale: '每日一次' },
              { fieldPath: 'inpatientOrder.routeCode', operation: 'set', value: medRoute, rationale: '给药途径' },
            ],
          }],
        },
      }),
    })
    expect(proposeRes.status, await proposeRes.clone().text()).toBe(200)
    const proposedCs = proposeClinicalChangesetResponseSchema.parse(await proposeRes.json()).data.changeset

    // 2. 住院医生采纳智能体起草的药品医嘱草稿，并另行编辑：服务医嘱、检验开立、检查开立与一条留作未签批的草稿医嘱
    const adoptRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: proposedCs.rev,
          scope: 'section',
          groupId: 'g-med-agent',
          draftIds: proposedCs.groups.find(group => group.groupId === 'g-med-agent')!.agentDrafts.map(draft => draft.draftId),
        },
      }),
    })
    expect(adoptRes.status, await adoptRes.clone().text()).toBe(200)
    const adoptedCs = adoptClinicalChangesetResponseSchema.parse(await adoptRes.json()).data.changeset

    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: adoptedCs.rev,
          edits: [
            {
              groupId: 'g-service-1',
              groupKind: 'inpatient-order',
              orderAction: 'issue',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.kind', value: 'service' },
                { kind: 'set', fieldPath: 'inpatientOrder.duration', value: 'temporary' },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogItemId', value: serviceItem.id },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogVersion', value: serviceItem.version },
                { kind: 'set', fieldPath: 'inpatientOrder.doseQuantity', value: 1 },
              ],
            },
            {
              groupId: 'g-inv-lab',
              groupKind: 'inpatient-order',
              orderAction: 'investigation-issue',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.investigationKind', value: 'laboratory' },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogItemId', value: labItem.id },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogVersion', value: labItem.version },
                { kind: 'set', fieldPath: 'inpatientOrder.indicationCode', value: labItem.indicationCodes[0]! },
              ],
            },
            {
              groupId: 'g-inv-exam',
              groupKind: 'inpatient-order',
              orderAction: 'investigation-issue',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.investigationKind', value: 'examination' },
                { kind: 'set', fieldPath: 'inpatientOrder.serviceId', value: examItem.id },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogVersion', value: examItem.version },
                { kind: 'set', fieldPath: 'inpatientOrder.indication', value: '住院复查心电图评估心律' },
              ],
            },
            {
              groupId: 'g-unsigned-leftover',
              groupKind: 'inpatient-order',
              orderAction: 'issue',
              action: 'patch',
              operations: buildMedicationIssueEditOps(medItem, '暂留草稿未签批'),
            },
          ],
        },
      }),
    })
    expect(editRes.status, await editRes.clone().text()).toBe(200)
    const editedCs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset

    // 3. 预演并签批四条住院医嘱组（每条独立命令与独立组，stepNo = 5）
    // 使用受控时钟隔离冷启动 JIT 抖动，确保非降级静默预演断言稳定
    const clinicalProposal = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
    let previewClockMs = 1_000
    clinicalProposal.setTestHooks?.({
      nowMs: () => previewClockMs,
      onPreviewGroupStart: () => {
        previewClockMs += 10
      },
    })
    const { preview: batch1Preview, signRes: batch1SignRes } = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: editedCs.rev,
      selectedGroupIds: ['g-med-agent', 'g-service-1', 'g-inv-lab', 'g-inv-exam'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(batch1Preview.degraded).toBe(false)
    expect(batch1Preview.canSign, JSON.stringify(batch1Preview.groups)).toBe(true)
    expect(
      batch1Preview.groups.every(g => g.stepNo === 5 && g.status === 'ready'),
      JSON.stringify({ degraded: batch1Preview.degraded, groups: batch1Preview.groups }),
    ).toBe(true)
    expect(batch1SignRes.status, await batch1SignRes.clone().text()).toBe(200)
    const batch1Signed = signClinicalChangesetResponseSchema.parse(await batch1SignRes.json()).data
    expect(batch1Signed.outcome).toBe('committed')
    expect(batch1Signed.groups).toHaveLength(4)
    expect(batch1Signed.groups.every(g => g.status === 'committed')).toBe(true)

    // 核实智能体起草并采纳的药品医嘱生成了包含签批医生与起草智能体参与者的 FHIR Provenance
    const medOutcome = batch1Signed.groups.find(g => g.groupId === 'g-med-agent')!
    const medReceiptData = (medOutcome.receipt as { data?: { orderId?: string; provenanceId?: string } }).data!
    expect(medReceiptData.orderId).toBeDefined()
    expect(medReceiptData.provenanceId).toBeDefined()
    const provenanceRes = await runtime.app.request(`/fhir/R5/Provenance/${medReceiptData.provenanceId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(provenanceRes.status).toBe(200)
    const provenance = fhirResourceSchema.parse(await provenanceRes.json()) as {
      readonly agent?: ReadonlyArray<{ readonly who?: { readonly reference?: string; readonly identifier?: { readonly value?: string } } }>
    }
    const agentValues = (provenance.agent ?? []).map(a => a.who?.reference ?? a.who?.identifier?.value)
    expect(agentValues).toContain(doctorSession.actor.actorId)
    expect(agentValues).toContain(`Practitioner/${doctorSession.actor.practitionerId}`)
    expect(agentValues).toContain(grant.agentActorId)

    // 核实业务表中真实落盘 2 条医嘱（1 药品 + 1 服务）与 2 条住院检查（1 检验 + 1 检查）
    const clinicalAfterOrders = await readInpatientClinical(runtime, doctorCookie, admission.id)
    expect(clinicalAfterOrders.orders).toHaveLength(2)
    const medOrder = clinicalAfterOrders.orders.find(o => o.kind === 'medication')!
    const svcOrder = clinicalAfterOrders.orders.find(o => o.kind === 'service')!
    const invAfterOrders = await readInpatientInvestigations(runtime, doctorCookie, admission.id)
    expect(invAfterOrders.laboratoryRequests).toHaveLength(1)
    expect(invAfterOrders.examinationRequests).toHaveLength(1)

    // 取消 2 条在途住院检查（便于后续开立出院医嘱）
    for (const req of [
      invAfterOrders.laboratoryRequests[0]!,
      invAfterOrders.examinationRequests[0]!,
    ]) {
      const cancelRes = await runtime.app.request(
        `/api/his/v1/inpatient/admissions/${admission.id}/investigations/cancel`,
        {
          method: 'POST',
          headers: commandHeaders(doctorCookie),
          body: JSON.stringify({
            input: {
              requestId: req.id,
              expectedRequestVersion: req.version,
              serviceRequestVersion: req.serviceRequestVersion,
              taskVersion: req.taskVersion,
            },
          }),
        },
      )
      expect(cancelRes.status, await cancelRes.clone().text()).toBe(200)
      inpatientInvestigationResponseSchema.parse(await cancelRes.json())
    }

    // 4. 添加停嘱组（request-stop，stepNo = 5）与出院医嘱组（inpatient-discharge，stepNo = 6），同时保留 g-unsigned-leftover 未签批
    const editStopAndDischargeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: batch1Signed.changeset.rev,
          edits: [
            {
              groupId: 'g-stop-med',
              groupKind: 'inpatient-order',
              orderAction: 'request-stop',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.orderId', value: medOrder.id },
                { kind: 'set', fieldPath: 'inpatientOrder.expectedOrderVersion', value: medOrder.version },
                { kind: 'set', fieldPath: 'inpatientOrder.reason', value: '病情好转申请停长期药品医嘱' },
              ],
            },
            {
              groupId: 'g-stop-svc',
              groupKind: 'inpatient-order',
              orderAction: 'request-stop',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.orderId', value: svcOrder.id },
                { kind: 'set', fieldPath: 'inpatientOrder.expectedOrderVersion', value: svcOrder.version },
                { kind: 'set', fieldPath: 'inpatientOrder.reason', value: '病情好转申请停服务医嘱' },
              ],
            },
            {
              groupId: 'g-discharge',
              groupKind: 'inpatient-discharge',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '病情稳定好转出院' },
              ],
            },
          ],
        },
      }),
    })
    expect(editStopAndDischargeRes.status, await editStopAndDischargeRes.clone().text()).toBe(200)
    const csBeforeDischarge = editClinicalChangesetResponseSchema.parse(await editStopAndDischargeRes.json()).data.changeset

    // 预演并同批签批停嘱（步次 5）+ 出院医嘱（步次 6），核实步次排序与未签批医嘱草稿警告（A4）
    previewClockMs = 1_000
    clinicalProposal.setTestHooks?.({
      nowMs: () => previewClockMs,
      onPreviewGroupStart: () => {
        previewClockMs += 10
      },
    })
    const dischargeInput = {
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csBeforeDischarge.rev,
      selectedGroupIds: ['g-discharge', 'g-stop-med', 'g-stop-svc'],
    } as const
    const locked = await withLockedPreview(runtime.database, async () => {
      const response = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
        method: 'POST', headers: previewHeaders(doctorCookie), body: JSON.stringify({ input: dischargeInput }),
      })
      return previewClinicalChangesetSignResponseSchema.parse(await response.json())
    })
    const refreshed = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admission.id}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(readClinicalChangesetResponseSchema.parse(await refreshed.json()).changeset?.lastPreview).toEqual(locked)
    const { preview: dischargePreview, signRes: dischargeSignRes } = await previewAndSign({
      runtime, cookie: doctorCookie, ...dischargeInput,
    })
    expect({ ...locked, checkedAt: dischargePreview.checkedAt }).toEqual(dischargePreview)
    clinicalProposal.setTestHooks?.(undefined)
    expect(dischargePreview.degraded).toBe(false)
    expect(dischargePreview.canSign).toBe(true)
    expect(dischargePreview.selectedGroupIds).toEqual(['g-stop-med', 'g-stop-svc', 'g-discharge'])
    const dischargeGroupPreview = dischargePreview.groups.find(g => g.groupId === 'g-discharge')!
    expect(dischargeGroupPreview.stepNo).toBe(6)
    expect(dischargeGroupPreview.status).toBe('warning')
    expect(dischargeGroupPreview.issues.some(i => i.code === 'INPATIENT_UNSIGNED_ORDER_DRAFTS_REMAINING')).toBe(true)

    expect(dischargeSignRes.status, await dischargeSignRes.clone().text()).toBe(200)
    const dischargeSigned = signClinicalChangesetResponseSchema.parse(await dischargeSignRes.json())
    expect(dischargeSigned.data.outcome, JSON.stringify(dischargeSigned.data.groups)).toBe('committed')
    expect(dischargeSigned.warnings.some(w => w.includes('1 条未签批的住院医嘱草稿'))).toBe(true)

    // 病区护士核停两条医嘱并办理离院（depart），核实未签批草稿自动丢弃、留审计并关闭变更（discharged）
    const clinicalBeforeDepart = await readInpatientClinical(runtime, doctorCookie, admission.id)
    for (const order of clinicalBeforeDepart.orders) {
      const verifyStopRes = await runtime.app.request(
        `/api/his/v1/inpatient/admissions/${admission.id}/orders/verify-stop`,
        {
          method: 'POST',
          headers: commandHeaders(nurseCookie),
          body: JSON.stringify({
            input: {
              orderId: order.id,
              expectedOrderVersion: order.version,
            },
          }),
        },
      )
      expect(verifyStopRes.status, await verifyStopRes.clone().text()).toBe(200)
      inpatientFullClinicalResponseSchema.parse(await verifyStopRes.json())
    }

    const admissionDetailRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}`, {
      headers: { cookie: nurseCookie },
    })
    expect(admissionDetailRes.status).toBe(200)
    const currentAdmissionVersion = (await admissionDetailRes.json() as { admission: { versionId: string } }).admission.versionId

    const departRes = await runtime.app.request(
      `/api/his/v1/inpatient/admissions/${admission.id}/discharge/depart`,
      {
        method: 'POST',
        headers: commandHeaders(nurseCookie),
        body: JSON.stringify({
          input: {
            encounterVersion: currentAdmissionVersion,
            reason: '患者办妥离院出区',
            departureMethod: 'home',
          },
        }),
      },
    )
    expect(departRes.status, await departRes.clone().text()).toBe(200)
    inpatientDischargeResponseSchema.parse(await departRes.json())

    // 查询 API 返回 null，且底层变更已关闭为 discharged、未签批草稿组已置 discarded 并留审计
    const readAfterDepart = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admission.id}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(readAfterDepart.status).toBe(200)
    expect(readClinicalChangesetResponseSchema.parse(await readAfterDepart.json()).changeset).toMatchObject({ status: 'closed', closedReason: 'discharged' })

    const csRow = runtime.database.driver.prepare(`
      SELECT status, closed_reason, closed_at FROM clinical_changeset
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND changeset_id = ?
    `).get(batch1Signed.changeset.changesetId) as { status: string; closed_reason: string; closed_at: string | null }
    expect(csRow.status).toBe('closed')
    expect(csRow.closed_reason).toBe('discharged')
    expect(csRow.closed_at).not.toBeNull()

    const leftoverRow = runtime.database.driver.prepare(`
      SELECT status FROM clinical_changeset_group
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND group_id = 'g-unsigned-leftover'
    `).get() as { status: string }
    expect(leftoverRow.status).toBe('discarded')

    const auditQuery = new AuditQuery(runtime.database)
    const discardAuditIds = auditQuery.listAuditIdsByOperation(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      'clinical-changeset.draft-auto-discarded',
    )
    expect(discardAuditIds.length).toBeGreaterThanOrEqual(1)
    const discardAudit = fhirResourceSchema.parse(
      runtime.fhir.read({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'AuditEvent', discardAuditIds.at(-1)!),
    ) as {
      readonly entity?: ReadonlyArray<{ readonly detail?: ReadonlyArray<{ readonly type?: { readonly text?: string }; readonly valueString?: string }> }>
    }
    const auditDetails = (discardAudit.entity ?? []).flatMap(e => e.detail ?? [])
    expect(auditDetails).toContainEqual({ type: { text: 'closedReason' }, valueString: 'discharged' })
    expect(auditDetails).toContainEqual({ type: { text: 'discardedGroupIds' }, valueString: 'g-unsigned-leftover' })

    // 5. 关闭 clinical-proposal 模块时，住院出院与离院保持为空操作且不受影响
    const noProposalRuntime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-w3-6b-noop-auth-secret-with-at-least-32',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-w3-6b-noop-cursor-secret-with-at-least-32',
      databasePath: ':memory:',
      demoPassword: TEST_PASSWORD,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS],
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(async () => { await noProposalRuntime.close() })
    const reg2 = await signIn(noProposalRuntime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurse2 = await signIn(noProposalRuntime, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const doc2 = await signIn(noProposalRuntime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const { admission: adm2 } = await admitAndReceivePatient({
      runtime: noProposalRuntime,
      registrarCookie: reg2,
      nurseCookie: nurse2,
    })
    const issue2 = await noProposalRuntime.app.request(`/api/his/v1/inpatient/admissions/${adm2.id}/discharge/issue`, {
      method: 'POST',
      headers: commandHeaders(doc2),
      body: JSON.stringify({ input: { encounterVersion: adm2.versionId, reason: '模块关闭常规出院' } }),
    })
    expect(issue2.status).toBe(200)
    const issued2 = inpatientDischargeResponseSchema.parse(await issue2.json())
    expect(issued2.warnings).toEqual([])
    const depart2 = await noProposalRuntime.app.request(`/api/his/v1/inpatient/admissions/${adm2.id}/discharge/depart`, {
      method: 'POST',
      headers: commandHeaders(nurse2),
      body: JSON.stringify({
        input: { encounterVersion: issued2.data.admission.versionId, reason: '模块关闭常规离院', departureMethod: 'home' },
      }),
    })
    expect(depart2.status).toBe(200)
  })

  it('enforces attention-required rules: allows editing/proposing/adopting other drafts, blocks same-slot edits & new signs when failed/frozen exists, allows sign when only downstream-returned, and respects attention priority', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      doctorSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )
    const { admission } = await admitAndReceivePatient({ runtime, registrarCookie, nurseCookie, doctorCookie })
    const catalogs = await readInpatientCatalogs(runtime, doctorCookie)
    const medItem = catalogs.clinical.medications[0]!
    const serviceItem = catalogs.clinical.services[0]!

    const clinicalProposal = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)

    // 创建 1 条待签批的 inpatient-order（先提交供模拟 downstream-returned）+ 1 条 inpatient-discharge（将注入失败）+ 1 条其他草稿医嘱
    const initEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: 0,
          edits: [
            {
              groupId: 'g-committed-1',
              groupKind: 'inpatient-order',
              orderAction: 'issue',
              action: 'patch',
              operations: buildMedicationIssueEditOps(medItem),
            },
            {
              groupId: 'g-discharge-fail',
              groupKind: 'inpatient-discharge',
              action: 'patch',
              operations: [{ kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '预备出院' }],
            },
            {
              groupId: 'g-other-draft',
              groupKind: 'inpatient-order',
              orderAction: 'issue',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.kind', value: 'service' },
                { kind: 'set', fieldPath: 'inpatientOrder.duration', value: 'temporary' },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogItemId', value: serviceItem.id },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogVersion', value: serviceItem.version },
                { kind: 'set', fieldPath: 'inpatientOrder.doseQuantity', value: 1 },
              ],
            },
          ],
        },
      }),
    })
    expect(initEditRes.status).toBe(200)
    const cs1 = editClinicalChangesetResponseSchema.parse(await initEditRes.json()).data.changeset

    // 先签批 g-committed-1
    const firstBatch = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: cs1.rev,
      selectedGroupIds: ['g-committed-1'],
    })
    expect(firstBatch.signRes.status).toBe(200)
    const cs2 = signClinicalChangesetResponseSchema.parse(await firstBatch.signRes.json()).data.changeset

    // 故障注入使 g-discharge-fail 失败，变更进入 attention-required (group-failed)
    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: (info) => {
        if (info.groupId === 'g-discharge-fail') {
          throw new Error('Injected transient failure for inpatient-discharge')
        }
      },
    })
    const failedSign = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: cs2.rev,
      selectedGroupIds: ['g-discharge-fail'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(failedSign.signRes.status).toBe(200)
    const csAttention = signClinicalChangesetResponseSchema.parse(await failedSign.signRes.json()).data.changeset
    expect(csAttention.status).toBe('attention-required')
    expect(csAttention.attentionReason).toBe('group-failed')

    // 1. attention-required 下允许编辑其他草稿组、智能体提出与医生采纳
    const editOtherRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: csAttention.rev,
          edits: [{
            groupId: 'g-other-draft',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'inpatientOrder.doseQuantity', value: 2 }],
          }],
        },
      }),
    })
    expect(editOtherRes.status, await editOtherRes.clone().text()).toBe(200)
    const csAfterOtherEdit = editClinicalChangesetResponseSchema.parse(await editOtherRes.json()).data.changeset

    const proposeOtherRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: csAfterOtherEdit.rev,
          turnId: 'turn-attention-prop',
          proposals: [{
            groupId: 'g-other-draft',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            entries: [{ fieldPath: 'inpatientOrder.reason', operation: 'set', value: '待处理态下提出草稿', rationale: '补充说明' }],
          }],
        },
      }),
    })
    expect(proposeOtherRes.status, await proposeOtherRes.clone().text()).toBe(200)
    const csAfterProp = proposeClinicalChangesetResponseSchema.parse(await proposeOtherRes.json()).data.changeset

    const adoptOtherRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: csAfterProp.rev,
          scope: 'section',
          groupId: 'g-other-draft',
          draftIds: csAfterProp.groups.find(group => group.groupId === 'g-other-draft')!.agentDrafts.map(draft => draft.draftId),
        },
      }),
    })
    expect(adoptOtherRes.status, await adoptOtherRes.clone().text()).toBe(200)
    const csAfterAdopt = adoptClinicalChangesetResponseSchema.parse(await adoptOtherRes.json()).data.changeset

    // 2. 同一槽位（inpatient-discharge）存在失败组时，拒绝为该槽位新建或编辑草稿（409 CHANGESET_ATTENTION_REQUIRED）
    const sameSlotEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: csAfterAdopt.rev,
          edits: [{
            groupKind: 'inpatient-discharge',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '试图在失败槽位新建草稿' }],
          }],
        },
      }),
    })
    expect(sameSlotEditRes.status).toBe(409)
    expect(apiErrorSchema.parse(await sameSlotEditRes.json()).error.code).toBe('CHANGESET_ATTENTION_REQUIRED')

    // 3. 存在 failed 组时发起对其他草稿组的新签批返回 409 CHANGESET_ATTENTION_REQUIRED
    const blockedSign = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csAfterAdopt.rev,
      selectedGroupIds: ['g-other-draft'],
    })
    expect(blockedSign.signRes.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedSign.signRes.json()).error.code).toBe('CHANGESET_ATTENTION_REQUIRED')

    // 4. 模拟同时存在 downstream-returned 与 failed 组：放弃失败组后优先降级为 downstream-returned（而非 open），且仅因 downstream-returned 时允许发起新签批
    runtime.database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET downstream_status = 'returned',
          downstream_status_seq = 1,
          downstream_source = 'internal-pharmacist-review',
          downstream_reason = '药师审核退回待医生核对',
          downstream_updated_at = ?
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND group_id = 'g-committed-1'
    `).run(new Date().toISOString())

    const discardFailedRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-discharge-fail',
          expectedGroupStatus: 'failed',
          action: 'discard',
          reason: '暂缓出院先处理其他医嘱',
        },
      }),
    })
    expect(discardFailedRes.status, await discardFailedRes.clone().text()).toBe(200)
    const afterDiscard = recoverClinicalChangesetResponseSchema.parse(await discardFailedRes.json()).data
    expect(afterDiscard.outcome).toBe('discarded')
    expect(afterDiscard.changeset.status).toBe('attention-required')
    expect(afterDiscard.changeset.attentionReason).toBe('downstream-returned')

    // 仅因 downstream-returned 待处理时，不拒绝签批其他草稿组（g-other-draft）
    const signUnderDownstreamReturn = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: afterDiscard.changeset.rev,
      selectedGroupIds: ['g-other-draft'],
    })
    expect(signUnderDownstreamReturn.signRes.status, await signUnderDownstreamReturn.signRes.clone().text()).toBe(200)
    const signedUnderReturn = signClinicalChangesetResponseSchema.parse(await signUnderDownstreamReturn.signRes.json()).data
    expect(signedUnderReturn.outcome).toBe('committed')
    expect(signedUnderReturn.changeset.status).toBe('attention-required')
    expect(signedUnderReturn.changeset.attentionReason).toBe('downstream-returned')

    // 5. 存在对账冻结（ambiguous / reconciliation_state = 'frozen'）外部组时：恢复返回 409 CHANGESET_GROUP_RECONCILIATION_FROZEN，新签批返回 409 CHANGESET_ATTENTION_REQUIRED
    const nowIso = new Date().toISOString()
    runtime.database.driver.prepare(`
      INSERT INTO clinical_changeset_group (
        workspace_id, epoch, changeset_id, group_id, group_kind, order_action,
        step_no, created_seq, payload_json, locked_field_paths_json, agent_draft_json,
        status, run_id, saga_definition_version, execution_binding, catalog_operation_id,
        command_operation, execution_idempotency_key, frozen_payload_sha256,
        approved_by_actor_id, approved_by_practitioner_role_id, approved_at,
        attempt_actor_id, attempt_practitioner_role_id, frozen_acting_context_json,
        frozen_expected_versions_json, reconciliation_state, created_at, updated_at
      ) VALUES (
        'workspace-demo', 'epoch-1', ?, 'g-ext-frozen', 'inpatient-order', 'issue',
        5, 99, '{}', '[]', '[]',
        'ambiguous', 'run-ext-1', ?, 'external-write-port', 'inpatient.order.issue',
        'inpatient.order.issue', 'ext-frozen-key-1', ?,
        ?, ?, ?,
        ?, ?, '{}', '{}', 'frozen', ?, ?
      )
    `).run(
      signedUnderReturn.changeset.changesetId,
      CHANGESET_SAGA_DEFINITION_VERSION,
      'a'.repeat(64),
      doctorSession.actor.actorId,
      doctorSession.actor.practitionerRoleId,
      nowIso,
      doctorSession.actor.actorId,
      doctorSession.actor.practitionerRoleId,
      nowIso,
      nowIso,
    )

    const recoverFrozenRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-ext-frozen',
          expectedGroupStatus: 'ambiguous',
          action: 'discard',
        },
      }),
    })
    expect(recoverFrozenRes.status).toBe(409)
    expect(apiErrorSchema.parse(await recoverFrozenRes.json()).error.code).toBe('CHANGESET_GROUP_RECONCILIATION_FROZEN')

    // 添加一条新草稿组并尝试签批，因存在冻结组必须返回 409 CHANGESET_ATTENTION_REQUIRED
    const addDraftAfterFrozen = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: signedUnderReturn.changeset.rev,
          edits: [{
            groupId: 'g-after-frozen',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildMedicationIssueEditOps(medItem),
          }],
        },
      }),
    })
    expect(addDraftAfterFrozen.status).toBe(200)
    const csWithFrozen = editClinicalChangesetResponseSchema.parse(await addDraftAfterFrozen.json()).data.changeset
    const signBlockedByFrozen = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csWithFrozen.rev,
      selectedGroupIds: ['g-after-frozen'],
    })
    expect(signBlockedByFrozen.signRes.status).toBe(409)
    expect(apiErrorSchema.parse(await signBlockedByFrozen.signRes.json()).error.code).toBe('CHANGESET_ATTENTION_REQUIRED')
  })

  it('recovers failed internal groups via retry-original-key (receipt hit, replay, version drift, non-owner 403), return-to-draft (in-place + new key), and discard (immutable & non-deletable)', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime, doctorCookie)
    const colleague = await createActivatedSameWardInpatientDoctor({
      runtime,
      adminCookie,
      departmentId: doctorSession.actor.organizationId!,
      wardId: 'ward-general',
      displayName: '同病区恢复测试同事',
      email: 'colleague-recover@demo.clinmesh.local',
    })

    const { admission } = await admitAndReceivePatient({ runtime, registrarCookie, nurseCookie, doctorCookie })
    const catalogs = await readInpatientCatalogs(runtime, doctorCookie)
    const medItem = catalogs.clinical.medications[0]!
    const serviceItem = catalogs.clinical.services[0]!
    const diagItem = catalogs.clinical.diagnoses[0]!
    const clinicalProposal = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)

    // 1. retry-original-key（无既有回执时以原键重放；非原医生返回 403）
    const edit1 = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: 0,
          edits: [{
            groupId: 'g-retry-replay',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildMedicationIssueEditOps(medItem, '原键重放测试'),
          }],
        },
      }),
    })
    expect(edit1.status).toBe(200)
    const csEdit1 = editClinicalChangesetResponseSchema.parse(await edit1.json()).data.changeset

    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: () => {
        throw new Error('Transient fault before replay')
      },
    })
    const signFail1 = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csEdit1.rev,
      selectedGroupIds: ['g-retry-replay'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(signFail1.signRes.status).toBe(200)
    const failedData1 = signClinicalChangesetResponseSchema.parse(await signFail1.signRes.json()).data
    expect(failedData1.outcome).toBe('partial-attention-required')
    const origKey1 = failedData1.groups[0]!.executionIdempotencyKey!
    expect(origKey1).toBeTruthy()
    expect((await readInpatientClinical(runtime, doctorCookie, admission.id)).orders).toHaveLength(0)

    // 非原执行医生尝试原键重试被 403 ROLE_NOT_ALLOWED 拒绝
    const nonOwnerRetryRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(colleague.cookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-retry-replay',
          expectedGroupStatus: 'failed',
          action: 'retry-original-key',
        },
      }),
    })
    expect(nonOwnerRetryRes.status).toBe(403)
    expect(apiErrorSchema.parse(await nonOwnerRetryRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 原执行医生原键重试成功：复用完全相同的原幂等键，且仅创建 1 条医嘱，变更回到 open
    const replayRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-retry-replay',
          expectedGroupStatus: 'failed',
          action: 'retry-original-key',
        },
      }),
    })
    expect(replayRes.status, await replayRes.clone().text()).toBe(200)
    const replayed = recoverClinicalChangesetResponseSchema.parse(await replayRes.json()).data
    expect(replayed.outcome).toBe('replayed-and-committed')
    expect(replayed.group.status).toBe('committed')
    expect(replayed.group.executionIdempotencyKey).toBe(origKey1)
    expect(replayed.changeset.status).toBe('open')
    expect(replayed.changeset.attentionReason).toBeNull()
    expect((await readInpatientClinical(runtime, doctorCookie, admission.id)).orders).toHaveLength(1)

    // 2. retry-original-key 命中既有 command_receipt -> 直接补记 committed，不重复执行
    const edit2 = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: replayed.changeset.rev,
          edits: [{
            groupId: 'g-retry-receipt-hit',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildServiceIssueEditOps(serviceItem, 1),
          }],
        },
      }),
    })
    expect(edit2.status).toBe(200)
    const csEdit2 = editClinicalChangesetResponseSchema.parse(await edit2.json()).data.changeset

    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: () => {
        throw new Error('Simulated crash after receipt unknown')
      },
    })
    const signFail2 = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csEdit2.rev,
      selectedGroupIds: ['g-retry-receipt-hit'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(signFail2.signRes.status, await signFail2.signRes.clone().text()).toBe(200)
    const failedData2 = signClinicalChangesetResponseSchema.parse(await signFail2.signRes.json()).data
    const origKey2 = failedData2.groups[0]!.executionIdempotencyKey!

    // 直接以原医生身份和完全相同的原幂等键提交底层命令，模拟"回执已落盘但变更组仍标为 failed"的真实场景
    const directIssueRes = await runtime.app.request(
      `/api/his/v1/inpatient/admissions/${admission.id}/orders/issue`,
      {
        method: 'POST',
        headers: cmdHeaders(doctorCookie, origKey2),
        body: JSON.stringify({
          input: {
            encounterVersion: admission.versionId,
            duration: 'temporary',
            selection: {
              kind: 'service',
              serviceId: serviceItem.id,
              serviceVersion: serviceItem.version,
              quantity: 1,
            },
          },
        }),
      },
    )
    expect(directIssueRes.status, await directIssueRes.clone().text()).toBe(200)
    expect((await readInpatientClinical(runtime, doctorCookie, admission.id)).orders).toHaveLength(2)

    // 调用原键重试：先查 lookupRecoveryReceipt 命中 -> 补记 committed，绝不重复开立第 3 条医嘱
    const reconcileRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-retry-receipt-hit',
          expectedGroupStatus: 'failed',
          action: 'retry-original-key',
        },
      }),
    })
    expect(reconcileRes.status, await reconcileRes.clone().text()).toBe(200)
    const reconciled = recoverClinicalChangesetResponseSchema.parse(await reconcileRes.json()).data
    expect(reconciled.outcome).toBe('reconciled-from-receipt')
    expect(reconciled.group.status).toBe('committed')
    expect(reconciled.changeset.status).toBe('open')
    expect((await readInpatientClinical(runtime, doctorCookie, admission.id)).orders).toHaveLength(2)

    // 3. return-to-draft（就地复用原组、清空冻结与错误，改后重签使用新幂等键）+ 版本漂移校验（409 EXPECTED_VERSION_CONFLICT）
    const edit3 = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: reconciled.changeset.rev,
          edits: [{
            groupId: 'g-return-draft',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildServiceIssueEditOps(serviceItem, 1),
          }],
        },
      }),
    })
    expect(edit3.status).toBe(200)
    const csEdit3 = editClinicalChangesetResponseSchema.parse(await edit3.json()).data.changeset

    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: () => {
        throw new Error('Injected fault before version drift & return-to-draft')
      },
    })
    const signFail3 = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csEdit3.rev,
      selectedGroupIds: ['g-return-draft'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(signFail3.signRes.status, await signFail3.signRes.clone().text()).toBe(200)
    const failedData3 = signClinicalChangesetResponseSchema.parse(await signFail3.signRes.json()).data
    const origKey3 = failedData3.groups[0]!.executionIdempotencyKey!

    // 外部修改住院诊断使 Encounter 版本漂移，此时原键重试必须返回 409 EXPECTED_VERSION_CONFLICT
    const confirmDxRes = await runtime.app.request(
      `/api/his/v1/inpatient/admissions/${admission.id}/diagnoses/confirm`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          input: {
            encounterVersion: admission.versionId,
            expectedRevision: 1,
            entries: [{ catalogItemId: diagItem.id, role: 'primary', admissionCondition: '1', note: '外部更新诊断触发版本漂移' }],
          },
        }),
      },
    )
    expect(confirmDxRes.status, await confirmDxRes.clone().text()).toBe(200)

    const driftRetryRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-return-draft',
          expectedGroupStatus: 'failed',
          action: 'retry-original-key',
        },
      }),
    })
    expect(driftRetryRes.status).toBe(409)
    expect(apiErrorSchema.parse(await driftRetryRes.json()).error.code).toBe('EXPECTED_VERSION_CONFLICT')

    // 原医生执行 return-to-draft：就地复用 g-return-draft、清空冻结列与错误，变更回到 open
    const returnRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-return-draft',
          expectedGroupStatus: 'failed',
          action: 'return-to-draft',
        },
      }),
    })
    expect(returnRes.status, await returnRes.clone().text()).toBe(200)
    const returned = recoverClinicalChangesetResponseSchema.parse(await returnRes.json()).data
    expect(returned.outcome).toBe('returned-to-draft')
    expect(returned.groupId).toBe('g-return-draft')
    expect(returned.group.status).toBe('draft')
    expect(returned.group.executionIdempotencyKey).toBeNull()
    expect(returned.group.error).toBeNull()
    expect(returned.changeset.status).toBe('open')

    // 改正后重新预演签批，使用新的幂等键并成功提交
    const editAfterReturn = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: returned.changeset.rev,
          edits: [{
            groupId: 'g-return-draft',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: [{ kind: 'set', fieldPath: 'inpatientOrder.doseQuantity', value: 2 }],
          }],
        },
      }),
    })
    expect(editAfterReturn.status).toBe(200)
    const csAfterReturnEdit = editClinicalChangesetResponseSchema.parse(await editAfterReturn.json()).data.changeset
    const reSignAfterReturn = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csAfterReturnEdit.rev,
      selectedGroupIds: ['g-return-draft'],
    })
    expect(reSignAfterReturn.signRes.status, await reSignAfterReturn.signRes.clone().text()).toBe(200)
    const reSigned = signClinicalChangesetResponseSchema.parse(await reSignAfterReturn.signRes.json()).data
    expect(reSigned.groups[0]!.status).toBe('committed')
    expect(reSigned.groups[0]!.executionIdempotencyKey).not.toBe(origKey3)
    expect((await readInpatientClinical(runtime, doctorCookie, admission.id)).orders).toHaveLength(3)

    // 4. discard 失败组：转为 discarded 且签批过的组不可修改或删除（由既有触发器守卫）
    const edit4 = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: reSigned.changeset.rev,
          edits: [{
            groupId: 'g-discard-immutable',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildServiceIssueEditOps(serviceItem, 1),
          }],
        },
      }),
    })
    expect(edit4.status).toBe(200)
    const csEdit4 = editClinicalChangesetResponseSchema.parse(await edit4.json()).data.changeset

    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: () => {
        throw new Error('Injected fault before discard')
      },
    })
    const signFail4 = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csEdit4.rev,
      selectedGroupIds: ['g-discard-immutable'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(signFail4.signRes.status).toBe(200)

    const discardRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-discard-immutable',
          expectedGroupStatus: 'failed',
          action: 'discard',
          reason: '医生决定放弃该失败医嘱',
        },
      }),
    })
    expect(discardRes.status, await discardRes.clone().text()).toBe(200)
    const discarded = recoverClinicalChangesetResponseSchema.parse(await discardRes.json()).data
    expect(discarded.outcome).toBe('discarded')
    expect(discarded.group.status).toBe('discarded')
    expect(discarded.changeset.status).toBe('open')

    // 底层触发器确保已签批过的失败组被放弃后既不可修改也不可删除
    expect(() => runtime.database.driver.prepare(`
      UPDATE clinical_changeset_group
      SET payload_json = '{}'
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND group_id = 'g-discard-immutable'
    `).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)
    expect(() => runtime.database.driver.prepare(`
      DELETE FROM clinical_changeset_group
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND group_id = 'g-discard-immutable'
    `).run()).toThrow(/IMMUTABLE_CHANGESET_GROUP/)
  })

  it('supports colleague-takeover with Provenance lineage, auto-voids takeover when original committed, and guarantees single winner with zero duplicates under concurrent sign and takeover-vs-retry races', async () => {
    const runtime = await createChangesetEnabledRuntime(cleanups)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', TEST_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const docACookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const docASession = await fetchSessionContext(runtime, docACookie)
    const docB = await createActivatedSameWardInpatientDoctor({
      runtime,
      adminCookie,
      departmentId: docASession.actor.organizationId!,
      wardId: 'ward-general',
      displayName: '同病区接手医生乙',
      email: 'inpatient-doc-b@demo.clinmesh.local',
    })
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      docASession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    const { admission } = await admitAndReceivePatient({
      runtime,
      registrarCookie,
      nurseCookie,
      doctorCookie: docACookie,
    })
    const catalogs = await readInpatientCatalogs(runtime, docACookie)
    const medItem = catalogs.clinical.medications[0]!
    const serviceItem = catalogs.clinical.services[0]!
    const medDose = medItem.doses[0]!
    const medRoute = medItem.defaultRouteCode ?? medItem.allowedRouteCodes[0] ?? 'PO'
    const clinicalProposal = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)

    // 1. 常规同事接手：智能体起草 -> 医生甲采纳并签批失败 -> 同病区医生乙接手并以本人身份与新幂等键签批，Provenance 保留起草智能体
    const propRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: 0,
          turnId: 'turn-takeover-001',
          proposals: [{
            groupId: 'g-takeover-orig',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            entries: [
              { fieldPath: 'inpatientOrder.kind', operation: 'set', value: 'medication', rationale: '起草药品' },
              { fieldPath: 'inpatientOrder.duration', operation: 'set', value: 'long', rationale: '长期' },
              { fieldPath: 'inpatientOrder.catalogItemId', operation: 'set', value: medItem.id, rationale: '目录' },
              { fieldPath: 'inpatientOrder.catalogVersion', operation: 'set', value: medItem.version, rationale: '版本' },
              { fieldPath: 'inpatientOrder.doseText', operation: 'set', value: medDose.doseText, rationale: '剂量' },
              { fieldPath: 'inpatientOrder.doseQuantity', operation: 'set', value: medDose.quantity, rationale: '数量' },
              { fieldPath: 'inpatientOrder.frequencyCode', operation: 'set', value: 'QD', rationale: '频次' },
              { fieldPath: 'inpatientOrder.routeCode', operation: 'set', value: medRoute, rationale: '途径' },
            ],
          }],
        },
      }),
    })
    expect(propRes.status).toBe(200)
    const csProp = proposeClinicalChangesetResponseSchema.parse(await propRes.json()).data.changeset

    const adoptRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/adopt', {
      method: 'POST',
      headers: commandHeaders(docACookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: csProp.rev,
          scope: 'section',
          groupId: 'g-takeover-orig',
          draftIds: csProp.groups.find(group => group.groupId === 'g-takeover-orig')!.agentDrafts.map(draft => draft.draftId),
        },
      }),
    })
    expect(adoptRes.status).toBe(200)
    const csAdopted = adoptClinicalChangesetResponseSchema.parse(await adoptRes.json()).data.changeset

    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: () => {
        throw new Error('Doc A transient failure before colleague takeover')
      },
    })
    const docAFail = await previewAndSign({
      runtime,
      cookie: docACookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csAdopted.rev,
      selectedGroupIds: ['g-takeover-orig'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(docAFail.signRes.status).toBe(200)
    const docAFailedData = signClinicalChangesetResponseSchema.parse(await docAFail.signRes.json()).data
    const docAOrigKey = docAFailedData.groups[0]!.executionIdempotencyKey!

    // 医生甲本人调用 colleague-takeover 被拒绝（409）
    const selfTakeover = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(docACookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-takeover-orig',
          expectedGroupStatus: 'failed',
          action: 'colleague-takeover',
        },
      }),
    })
    expect(selfTakeover.status).toBe(409)

    // 同病区医生乙执行 colleague-takeover：原组 skipped + supersededByGroupId 指向新草稿组，变更回到 open
    const takeoverRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(docB.cookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-takeover-orig',
          expectedGroupStatus: 'failed',
          expectedAttemptActorId: docASession.actor.actorId,
          action: 'colleague-takeover',
          reason: '同病区值班同事接手失败医嘱',
        },
      }),
    })
    expect(takeoverRes.status, await takeoverRes.clone().text()).toBe(200)
    const takeoverData = recoverClinicalChangesetResponseSchema.parse(await takeoverRes.json()).data
    expect(takeoverData.outcome).toBe('taken-over')
    expect(takeoverData.group.status).toBe('skipped')
    expect(takeoverData.supersededByGroupId).toBeTruthy()
    expect(takeoverData.replacementGroup?.groupId).toBe(takeoverData.supersededByGroupId)
    expect(takeoverData.replacementGroup?.status).toBe('draft')
    expect(takeoverData.changeset.status).toBe('open')

    // 医生乙以本人身份与新幂等键预演并签批承接组
    const docBSign = await previewAndSign({
      runtime,
      cookie: docB.cookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: takeoverData.changeset.rev,
      selectedGroupIds: [takeoverData.supersededByGroupId!],
    })
    expect(docBSign.signRes.status, await docBSign.signRes.clone().text()).toBe(200)
    const docBSignedData = signClinicalChangesetResponseSchema.parse(await docBSign.signRes.json()).data
    expect(docBSignedData.groups[0]!.status).toBe('committed')
    expect(docBSignedData.groups[0]!.executionIdempotencyKey).not.toBe(docAOrigKey)

    const ordersAfterTakeover = (await readInpatientClinical(runtime, docB.cookie, admission.id)).orders
    expect(ordersAfterTakeover).toHaveLength(1)
    expect(ordersAfterTakeover[0]!.signedBy).toBe(docB.actorId)

    // 核实承接组签批生成的 Provenance 登记接手医生乙并沿 superseded_by_group_id 保留原起草智能体
    const provId = (docBSignedData.groups[0]!.receipt as { data?: { provenanceId?: string } }).data!.provenanceId!
    const provRes = await runtime.app.request(`/fhir/R5/Provenance/${provId}`, {
      headers: { cookie: docB.cookie },
    })
    expect(provRes.status).toBe(200)
    const prov = fhirResourceSchema.parse(await provRes.json()) as {
      readonly agent?: ReadonlyArray<{ readonly who?: { readonly reference?: string; readonly identifier?: { readonly value?: string } } }>
    }
    const provActors = (prov.agent ?? []).map(a => a.who?.reference ?? a.who?.identifier?.value)
    expect(provActors).toContain(docB.actorId)
    expect(provActors).toContain(`Practitioner/${docB.practitionerId}`)
    expect(provActors).toContain(grant.agentActorId)

    // 2. 原医生事务实际已提交（存在原 command_receipt）时，同事接手自动作废并补记原组为 committed，零重复执行
    const editVoidRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(docACookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: docBSignedData.changeset.rev,
          edits: [{
            groupId: 'g-takeover-void',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildServiceIssueEditOps(serviceItem, 1),
          }],
        },
      }),
    })
    expect(editVoidRes.status).toBe(200)
    const csVoid = editClinicalChangesetResponseSchema.parse(await editVoidRes.json()).data.changeset

    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: () => {
        throw new Error('Doc A crash after unknown')
      },
    })
    const docAFailVoid = await previewAndSign({
      runtime,
      cookie: docACookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csVoid.rev,
      selectedGroupIds: ['g-takeover-void'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(docAFailVoid.signRes.status, await docAFailVoid.signRes.clone().text()).toBe(200)
    const failedVoidKey = signClinicalChangesetResponseSchema.parse(await docAFailVoid.signRes.json())
      .data.groups[0]!.executionIdempotencyKey!

    // 模拟原医生甲实际已成功提交该原幂等键命令
    const directCommitDocA = await runtime.app.request(
      `/api/his/v1/inpatient/admissions/${admission.id}/orders/issue`,
      {
        method: 'POST',
        headers: cmdHeaders(docACookie, failedVoidKey),
        body: JSON.stringify({
          input: {
            encounterVersion: admission.versionId,
            duration: 'temporary',
            selection: {
              kind: 'service',
              serviceId: serviceItem.id,
              serviceVersion: serviceItem.version,
              quantity: 1,
            },
          },
        }),
      },
    )
    expect(directCommitDocA.status, await directCommitDocA.clone().text()).toBe(200)
    expect((await readInpatientClinical(runtime, docACookie, admission.id)).orders).toHaveLength(2)

    const voidTakeoverRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(docB.cookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-takeover-void',
          expectedGroupStatus: 'failed',
          action: 'colleague-takeover',
        },
      }),
    })
    expect(voidTakeoverRes.status, await voidTakeoverRes.clone().text()).toBe(200)
    const voidedData = recoverClinicalChangesetResponseSchema.parse(await voidTakeoverRes.json()).data
    expect(voidedData.outcome).toBe('takeover-voided-original-committed')
    expect(voidedData.group.status).toBe('committed')
    expect(voidedData.supersededByGroupId).toBeNull()
    expect(voidedData.replacementGroup).toBeNull()
    expect(voidedData.changeset.status).toBe('open')
    expect((await readInpatientClinical(runtime, docACookie, admission.id)).orders).toHaveLength(2)

    // 3. 并发竞态 A：两名同病区医生并发签批同一草稿组，仅一方成功，零重复医嘱
    const editRaceSignRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(docACookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: voidedData.changeset.rev,
          edits: [{
            groupId: 'g-race-sign',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildServiceIssueEditOps(serviceItem, 1),
          }],
        },
      }),
    })
    expect(editRaceSignRes.status).toBe(200)
    const csRaceSign = editClinicalChangesetResponseSchema.parse(await editRaceSignRes.json()).data.changeset

    const racePreviewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(docACookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: csRaceSign.rev,
          selectedGroupIds: ['g-race-sign'],
        },
      }),
    })
    expect(racePreviewRes.status).toBe(200)
    const racePreview = previewClinicalChangesetSignResponseSchema.parse(await racePreviewRes.json())

    let releaseAfterFreeze!: () => void
    let firstFroze!: () => void
    const firstFrozePromise = new Promise<void>(resolve => { firstFroze = resolve })
    const holdFreezePromise = new Promise<void>(resolve => { releaseAfterFreeze = resolve })
    clinicalProposal.setTestHooks?.({
      onAfterFreeze: async () => {
        firstFroze()
        await holdFreezePromise
      },
    })

    const signBody = JSON.stringify({
      input: {
        subjectKind: 'inpatient',
        subjectId: admission.id,
        expectedRev: racePreview.rev,
        selectedGroupIds: ['g-race-sign'],
        previewDigest: racePreview.payloadDigest,
        expectedVersions: racePreview.expectedVersions,
      },
    })
    const docASignPromise = runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(docACookie),
      body: signBody,
    })
    await firstFrozePromise
    const docBSignRaceRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: commandHeaders(docB.cookie),
      body: signBody,
    })
    releaseAfterFreeze()
    const docASignRaceRes = await docASignPromise
    clinicalProposal.setTestHooks?.(undefined)

    expect(docASignRaceRes.status).toBe(200)
    expect(docBSignRaceRes.status).toBe(409)
    expect(['CHANGESET_EXECUTING', 'CHANGESET_PREVIEW_STALE']).toContain(
      apiErrorSchema.parse(await docBSignRaceRes.json()).error.code,
    )
    expect((await readInpatientClinical(runtime, docACookie, admission.id)).orders).toHaveLength(3)
    const csAfterRaceSign = signClinicalChangesetResponseSchema.parse(await docASignRaceRes.json()).data.changeset

    // 4. 并发竞态 B：同病区同事接手（colleague-takeover）与原医生重试（retry-original-key）并发竞争，仅一方胜出，零重复执行
    const editRaceRecoverRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(docACookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: csAfterRaceSign.rev,
          edits: [{
            groupId: 'g-race-recover',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildServiceIssueEditOps(serviceItem, 1),
          }],
        },
      }),
    })
    expect(editRaceRecoverRes.status).toBe(200)
    const csRaceRecover = editClinicalChangesetResponseSchema.parse(await editRaceRecoverRes.json()).data.changeset

    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: () => {
        throw new Error('Doc A fail before takeover-vs-retry race')
      },
    })
    const failBeforeRace = await previewAndSign({
      runtime,
      cookie: docACookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: csRaceRecover.rev,
      selectedGroupIds: ['g-race-recover'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(failBeforeRace.signRes.status).toBe(200)

    // 使用两方汇合栅栏让 retry-original-key 与 colleague-takeover 同时到达抢占点
    let arrivedCount = 0
    let releaseBarrier!: () => void
    const barrierPromise = new Promise<void>(resolve => { releaseBarrier = resolve })
    clinicalProposal.setTestHooks?.({
      onBeforeRecoverClaim: async () => {
        arrivedCount += 1
        if (arrivedCount === 2) {
          releaseBarrier()
        }
        await barrierPromise
      },
    })

    const [retryRaceRes, takeoverRaceRes] = await Promise.all([
      runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
        method: 'POST',
        headers: commandHeaders(docACookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'inpatient',
            subjectId: admission.id,
            groupId: 'g-race-recover',
            expectedGroupStatus: 'failed',
            action: 'retry-original-key',
          },
        }),
      }),
      runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
        method: 'POST',
        headers: commandHeaders(docB.cookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'inpatient',
            subjectId: admission.id,
            groupId: 'g-race-recover',
            expectedGroupStatus: 'failed',
            action: 'colleague-takeover',
          },
        }),
      }),
    ])
    clinicalProposal.setTestHooks?.(undefined)

    const statuses = [retryRaceRes.status, takeoverRaceRes.status].toSorted()
    expect(statuses).toEqual([200, 409])
    if (takeoverRaceRes.status === 200) {
      const takeoverWin = recoverClinicalChangesetResponseSchema.parse(await takeoverRaceRes.json()).data
      expect(takeoverWin.outcome).toBe('taken-over')
      // 医生乙接手胜出后再签批承接组，全路径最终仍只产生 1 条新医嘱（总计 4 条）
      const finalSign = await previewAndSign({
        runtime,
        cookie: docB.cookie,
        subjectKind: 'inpatient',
        subjectId: admission.id,
        expectedRev: takeoverWin.changeset.rev,
        selectedGroupIds: [takeoverWin.supersededByGroupId!],
      })
      expect(finalSign.signRes.status).toBe(200)
    } else {
      const retryWin = recoverClinicalChangesetResponseSchema.parse(await retryRaceRes.json()).data
      expect(retryWin.outcome).toBe('replayed-and-committed')
    }
    expect((await readInpatientClinical(runtime, docACookie, admission.id)).orders).toHaveLength(4)
  })

  it('recovers residual executing changesets automatically on kernel startup after process interruption and allows subsequent recovery without duplicates', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-6b-restart-'))
    cleanups.push(async () => { await rm(tempDir, { recursive: true, force: true }) })
    const dbPath = join(tempDir, 'hospital.sqlite')

    // 1. 首次启动 Runtime 1，建立住院待签批变更并模拟进程在执行中途异常中断
    const runtime1 = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-w3-6b-restart-auth-secret-with-32-chars',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-w3-6b-restart-cursor-secret-with-32-chars',
      databasePath: dbPath,
      demoPassword: TEST_PASSWORD,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [ORIGIN],
    })
    let runtime1Closed = false
    cleanups.push(async () => {
      if (!runtime1Closed) await runtime1.close()
    })

    const registrar1 = await signIn(runtime1, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurse1 = await signIn(runtime1, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const doctor1 = await signIn(runtime1, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const doctorSession = await fetchSessionContext(runtime1, doctor1)
    const { admission } = await admitAndReceivePatient({
      runtime: runtime1,
      registrarCookie: registrar1,
      nurseCookie: nurse1,
      doctorCookie: doctor1,
    })
    const catalogs = await readInpatientCatalogs(runtime1, doctor1)
    const medItem = catalogs.clinical.medications[0]!
    const serviceItem = catalogs.clinical.services[0]!

    const editRes = await runtime1.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctor1),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: 0,
          edits: [
            {
              groupId: 'g-crash-executing',
              groupKind: 'inpatient-order',
              orderAction: 'issue',
              action: 'patch',
              operations: buildMedicationIssueEditOps(medItem, '进程中断恢复验证'),
            },
            {
              groupId: 'g-crash-queued',
              groupKind: 'inpatient-order',
              orderAction: 'issue',
              action: 'patch',
              operations: [
                { kind: 'set', fieldPath: 'inpatientOrder.kind', value: 'service' },
                { kind: 'set', fieldPath: 'inpatientOrder.duration', value: 'temporary' },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogItemId', value: serviceItem.id },
                { kind: 'set', fieldPath: 'inpatientOrder.catalogVersion', value: serviceItem.version },
                { kind: 'set', fieldPath: 'inpatientOrder.doseQuantity', value: 1 },
              ],
            },
          ],
        },
      }),
    })
    expect(editRes.status).toBe(200)
    const csBeforeCrash = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset

    // 预演获取冻结预期版本，再用真实冻结字段模拟"进程在 g-crash-executing 执行中途断电崩溃"
    const previewRes = await runtime1.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(doctor1),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: csBeforeCrash.rev,
          selectedGroupIds: ['g-crash-executing', 'g-crash-queued'],
        },
      }),
    })
    expect(previewRes.status).toBe(200)
    const previewData = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())
    const gExecPreview = previewData.groups.find(g => g.groupId === 'g-crash-executing')!
    const gQueuedPreview = previewData.groups.find(g => g.groupId === 'g-crash-queued')!

    const crashTime = new Date().toISOString()
    const crashRunId = `run-crash-${randomUUID()}`
    const actingCtxJson = JSON.stringify({
      actorId: doctorSession.actor.actorId,
      actorKind: 'human',
      organizationId: doctorSession.actor.organizationId,
      practitionerId: doctorSession.actor.practitionerId,
      practitionerRoleId: doctorSession.actor.practitionerRoleId,
      roleCode: 'inpatient-doctor',
    })
    runtime1.database.driver.transaction(() => {
      runtime1.database.driver.prepare(`
        UPDATE clinical_changeset
        SET status = 'executing', execution_run_id = ?, execution_started_at = ?, updated_at = ?
        WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND changeset_id = ?
      `).run(crashRunId, crashTime, crashTime, csBeforeCrash.changesetId)

      runtime1.database.driver.prepare(`
        UPDATE clinical_changeset_group
        SET status = 'executing',
            run_id = ?,
            saga_definition_version = ?,
            execution_binding = 'internal-command',
            catalog_operation_id = 'inpatient.order.issue',
            command_operation = 'inpatient.order.issue',
            execution_idempotency_key = ?,
            frozen_payload_sha256 = ?,
            approved_by_actor_id = ?,
            approved_by_practitioner_role_id = ?,
            approved_at = ?,
            attempt_actor_id = ?,
            attempt_practitioner_role_id = ?,
            frozen_acting_context_json = ?,
            frozen_expected_versions_json = ?,
            updated_at = ?
        WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND group_id = 'g-crash-executing'
      `).run(
        crashRunId,
        CHANGESET_SAGA_DEFINITION_VERSION,
        `changeset:${csBeforeCrash.changesetId}:gg-crash-executing:r${csBeforeCrash.rev}`,
        gExecPreview.payloadSha256,
        doctorSession.actor.actorId,
        doctorSession.actor.practitionerRoleId,
        crashTime,
        doctorSession.actor.actorId,
        doctorSession.actor.practitionerRoleId,
        actingCtxJson,
        JSON.stringify(previewData.expectedVersions),
        crashTime,
      )

      runtime1.database.driver.prepare(`
        UPDATE clinical_changeset_group
        SET status = 'queued',
            run_id = ?,
            saga_definition_version = ?,
            execution_binding = 'internal-command',
            catalog_operation_id = 'inpatient.order.issue',
            command_operation = 'inpatient.order.issue',
            execution_idempotency_key = ?,
            frozen_payload_sha256 = ?,
            approved_by_actor_id = ?,
            approved_by_practitioner_role_id = ?,
            approved_at = ?,
            updated_at = ?
        WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND group_id = 'g-crash-queued'
      `).run(
        crashRunId,
        CHANGESET_SAGA_DEFINITION_VERSION,
        `changeset:${csBeforeCrash.changesetId}:gg-crash-queued:r${csBeforeCrash.rev}`,
        gQueuedPreview.payloadSha256,
        doctorSession.actor.actorId,
        doctorSession.actor.practitionerRoleId,
        crashTime,
        crashTime,
      )

      // 同步插入一份处于 executing 的外部写端口变更，验证预留的外部组扩展分支自动转为 ambiguous + frozen
      runtime1.database.driver.prepare(`
        INSERT INTO clinical_changeset (
          workspace_id, epoch, changeset_id, patient_id, subject_kind, subject_id,
          rev, status, execution_run_id, execution_started_at, opened_by_actor_id, created_at, updated_at
        ) VALUES (
          'workspace-demo', 'epoch-1', 'cs-ext-crash', ?, 'inpatient', 'adm-ext-crash-placeholder',
          1, 'executing', 'run-ext-crash', ?, ?, ?, ?
        )
      `).run(admission.patientId, crashTime, doctorSession.actor.actorId, crashTime, crashTime)
      runtime1.database.driver.prepare(`
        INSERT INTO clinical_changeset_group (
          workspace_id, epoch, changeset_id, group_id, group_kind, order_action,
          step_no, created_seq, payload_json, locked_field_paths_json, agent_draft_json,
          status, run_id, saga_definition_version, execution_binding, catalog_operation_id,
          command_operation, execution_idempotency_key, frozen_payload_sha256,
          approved_by_actor_id, approved_by_practitioner_role_id, approved_at,
          attempt_actor_id, attempt_practitioner_role_id, frozen_acting_context_json,
          frozen_expected_versions_json, created_at, updated_at
        ) VALUES (
          'workspace-demo', 'epoch-1', 'cs-ext-crash', 'g-ext-crash', 'inpatient-order', 'issue',
          5, 1, '{}', '[]', '[]',
          'executing', 'run-ext-crash', ?, 'external-write-port', 'inpatient.order.issue',
          'inpatient.order.issue', 'ext-crash-key-1', ?,
          ?, ?, ?, ?, ?, '{}', '{}', ?, ?
        )
      `).run(
        CHANGESET_SAGA_DEFINITION_VERSION,
        'b'.repeat(64),
        doctorSession.actor.actorId,
        doctorSession.actor.practitionerRoleId,
        crashTime,
        doctorSession.actor.actorId,
        doctorSession.actor.practitionerRoleId,
        crashTime,
        crashTime,
      )
    }).immediate()

    await runtime1.close()
    runtime1Closed = true

    // 2. 重启 Runtime 2：内核启动步骤 executing-changeset-recovery 在全部模块启动后自动运行
    const runtime2 = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-w3-6b-restart-auth-secret-with-32-chars',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-w3-6b-restart-cursor-secret-with-32-chars',
      databasePath: dbPath,
      demoPassword: TEST_PASSWORD,
      enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
      investigationModel: 'fake-investigation-model',
      migrationMode: 'verify',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(async () => { await runtime2.close() })

    const doctor2 = await signIn(runtime2, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const readAfterRestart = await runtime2.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admission.id}`,
      { headers: { cookie: doctor2 } },
    )
    expect(readAfterRestart.status).toBe(200)
    const csAfterRestart = readClinicalChangesetResponseSchema.parse(await readAfterRestart.json()).changeset!
    expect(csAfterRestart.status).toBe('attention-required')
    expect(csAfterRestart.attentionReason).toBe('group-failed')

    const execGroupAfterRestart = csAfterRestart.groups.find(g => g.groupId === 'g-crash-executing')!
    expect(execGroupAfterRestart.status).toBe('failed')
    expect(execGroupAfterRestart.error?.code).toBe('CHANGESET_PROCESS_INTERRUPTED')
    expect(execGroupAfterRestart.error?.reason).toBe('process-interrupted')

    const queuedGroupAfterRestart = csAfterRestart.groups.find(g => g.groupId === 'g-crash-queued')!
    expect(queuedGroupAfterRestart.status).toBe('draft')
    expect(queuedGroupAfterRestart.executionIdempotencyKey).toBeNull()

    // 验证外部写端口预留分支已自动转为 ambiguous + reconciliation_state = 'frozen'，变更进入 outcome-ambiguous
    const extCsRow = runtime2.database.driver.prepare(`
      SELECT status, attention_reason FROM clinical_changeset
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND changeset_id = 'cs-ext-crash'
    `).get() as { status: string; attention_reason: string }
    expect(extCsRow).toEqual({ status: 'attention-required', attention_reason: 'outcome-ambiguous' })
    const extGrpRow = runtime2.database.driver.prepare(`
      SELECT status, reconciliation_state FROM clinical_changeset_group
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND group_id = 'g-ext-crash'
    `).get() as { status: string; reconciliation_state: string }
    expect(extGrpRow).toEqual({ status: 'ambiguous', reconciliation_state: 'frozen' })

    // 3. 重启后医生可直接对进程中断失败的内部组执行原键重试，补完提交且无重复
    const retryAfterRestartRes = await runtime2.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctor2),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-crash-executing',
          expectedGroupStatus: 'failed',
          action: 'retry-original-key',
        },
      }),
    })
    expect(retryAfterRestartRes.status, await retryAfterRestartRes.clone().text()).toBe(200)
    const recoveredAfterRestart = recoverClinicalChangesetResponseSchema.parse(await retryAfterRestartRes.json()).data
    expect(recoveredAfterRestart.outcome).toBe('replayed-and-committed')
    expect(recoveredAfterRestart.changeset.status).toBe('open')
    expect((await readInpatientClinical(runtime2, doctor2, admission.id)).orders).toHaveLength(1)
  })

  it('emits allowlisted OTel spans, structured logs, and Prometheus metrics across preview, freeze, group_execute, recover, and startup_recover with zero clinical text or PII leakage', async () => {
    const SENTINEL_PATIENT_NAME = 'SENTINEL_INPATIENT_NAME_PII_8471'
    const SENTINEL_ORDER_REASON = 'SENTINEL_ORDER_CLINICAL_NOTE_5293'
    const SENTINEL_RECOVER_REASON = 'SENTINEL_RECOVER_FREE_TEXT_3910'
    const SENTINELS = [SENTINEL_PATIENT_NAME, SENTINEL_ORDER_REASON, SENTINEL_RECOVER_REASON] as const

    const spanExporter = new InMemorySpanExporter()
    const logSink = createLogCapture()
    const telemetry = createClinMeshTelemetry({
      logDestination: logSink.destination,
      logLevel: 'info',
      serviceName: 'clinmesh-w3-6b-test',
      spanExporters: [spanExporter],
      worldMode: 'sandbox',
    })
    cleanups.push(async () => { await telemetry.close() })

    const runtime = await createChangesetEnabledRuntime(cleanups, { telemetry })
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', TEST_PASSWORD)
    const nurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', TEST_PASSWORD)
    const doctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', TEST_PASSWORD)
    const { admission } = await admitAndReceivePatient({
      runtime,
      registrarCookie,
      nurseCookie,
      doctorCookie,
      patientName: SENTINEL_PATIENT_NAME,
    })
    const catalogs = await readInpatientCatalogs(runtime, doctorCookie)
    const medItem = catalogs.clinical.medications[0]!
    const clinicalProposal = runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)

    // 1. 编辑含敏感临床文本的住院医嘱草稿
    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          expectedRev: 0,
          edits: [{
            groupId: 'g-otel-1',
            groupKind: 'inpatient-order',
            orderAction: 'issue',
            action: 'patch',
            operations: buildMedicationIssueEditOps(medItem, SENTINEL_ORDER_REASON),
          }],
        },
      }),
    })
    expect(editRes.status).toBe(200)
    const cs1 = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset

    // 2. 预演 + 签批（先故障失败一次，再用原键重试成功），覆盖 preview / freeze / group_execute / recover
    clinicalProposal.setTestHooks?.({
      onBeforeInpatientGroupExecute: () => {
        throw new Error(`Fault containing ${SENTINEL_ORDER_REASON}`)
      },
    })
    const failedSign = await previewAndSign({
      runtime,
      cookie: doctorCookie,
      subjectKind: 'inpatient',
      subjectId: admission.id,
      expectedRev: cs1.rev,
      selectedGroupIds: ['g-otel-1'],
    })
    clinicalProposal.setTestHooks?.(undefined)
    expect(failedSign.signRes.status).toBe(200)

    const recoverRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'inpatient',
          subjectId: admission.id,
          groupId: 'g-otel-1',
          expectedGroupStatus: 'failed',
          action: 'retry-original-key',
          reason: SENTINEL_RECOVER_REASON,
        },
      }),
    })
    expect(recoverRes.status).toBe(200)

    // 3. 显式调用一次启动恢复（空扫描同样发射 startup_recover span 与指标）
    clinicalProposal.recoverExecutingChangesetsOnStartup?.()

    await telemetry.forceFlush()

    const finishedSpans = spanExporter.getFinishedSpans()
    const spanNames = new Set(finishedSpans.map(span => span.name))
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.changesetPreview)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.changesetFreeze)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.changesetGroupExecute)).toBe(true)
    expect(spanNames.has(TELEMETRY_SPAN_NAMES.changesetRecover)).toBe(true)

    // 全部 changeset span 属性键均在集中白名单中
    const changesetSpans = finishedSpans.filter(span => span.name.startsWith('clinmesh.changeset.'))
    expect(changesetSpans.length).toBeGreaterThanOrEqual(5)
    for (const span of changesetSpans) {
      for (const attrKey of Object.keys(span.attributes)) {
        expect(
          ALLOWLISTED_SPAN_ATTRIBUTE_KEYS.has(attrKey),
          `unexpected span attribute ${attrKey} on ${span.name}`,
        ).toBe(true)
      }
      expect(typeof span.attributes[TELEMETRY_ATTRIBUTES.durationMs]).toBe('number')
    }

    // 全部 Pino 结构化日志字段均在白名单中（排除 Pino 标准保留键）
    const pinoSystemKeys = new Set(['level', 'time', 'pid', 'hostname', 'service', 'msg'])
    const changesetLogs = logSink.records.filter(
      record => typeof record.event === 'string' && record.event.startsWith('changeset.'),
    )
    expect(changesetLogs.length).toBeGreaterThanOrEqual(5)
    for (const record of changesetLogs) {
      for (const field of Object.keys(record)) {
        if (pinoSystemKeys.has(field)) continue
        expect(
          ALLOWLISTED_LOG_FIELDS.has(field),
          `unexpected log field ${field} on ${String(record.event)}`,
        ).toBe(true)
      }
    }

    // Prometheus 指标包含 clinmesh_changeset_operations_total 与 clinmesh_changeset_duration_seconds
    const prometheusText = await telemetry.metrics.renderPrometheus()
    expect(prometheusText).toContain('clinmesh_changeset_operations_total')
    expect(prometheusText).toContain('clinmesh_changeset_duration_seconds')
    expect(prometheusText).toContain('stage="preview"')
    expect(prometheusText).toContain('stage="freeze"')
    expect(prometheusText).toContain('stage="group_execute"')
    expect(prometheusText).toContain('stage="recover"')

    // 严禁临床正文或患者 PII 泄露至任何 span、日志或 Prometheus 指标
    const serializedSpans = JSON.stringify(finishedSpans.map(s => ({ name: s.name, attributes: s.attributes, status: s.status })))
    const serializedLogs = logSink.lines.join('\n')
    for (const sentinel of SENTINELS) {
      expect(serializedSpans).not.toContain(sentinel)
      expect(serializedLogs).not.toContain(sentinel)
      expect(prometheusText).not.toContain(sentinel)
    }
  })
})
