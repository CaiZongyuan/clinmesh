import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acknowledgeClinicalDirectiveResponseSchema,
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  readClinicalChangesetResponseSchema,
  recoverClinicalChangesetResponseSchema,
  signClinicalChangesetResponseSchema,
} from '@clinmesh/contracts/clinical-proposal'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  directIntakeResponseSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  registrationCatalogSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import type {
  ExternalClinicalWritePort,
  ExternalClinicalWriteSubmitInput,
  OutboundWriteReceiptLookupInput,
  OutboundWriteReceiptLookupResult,
  OutboundWriteSubmitResult,
} from '@clinmesh/contracts/narrow-ports'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { createReferenceExternalClinicalWriteAdapter } from '../src/adapters/index.ts'
import {
  DEFAULT_ENABLED_MODULE_IDS,
  EXTERNAL_CLINICAL_WRITE_PORT,
  type ClinMeshModuleId,
} from '../src/kernel/index.ts'
import {
  isStructuredDirectiveSupportedGroup,
  mapGroupToExternalWriteKind,
  resolveGroupExecutionBinding,
  sortGroupsForExecution,
} from '../src/modules/clinical-proposal/domain/changeset-rules.ts'
import { CLINICAL_PROPOSAL_PORT } from '../src/modules/clinical-proposal/ports.ts'
import { IDENTITY_PORT } from '../src/modules/identity/ports.ts'
import type { ClinMeshSliceRuntime, ExternalAdapterBinding } from '../src/runtime.ts'
import { structuredClinicalDocument } from './fixtures/outpatient-workflow-http-helpers.ts'
import { createClinMeshRuntimeWithTestRoleClient as createClinMeshRuntime } from './fixtures/request-role.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'ClinMesh-W3-7-Synthetic-Password-Aa1!'

const SPECIALIST_LITE_MODULES: readonly ClinMeshModuleId[] = [
  'identity',
  'hospital-catalog',
  'data-governance',
  'outpatient',
  'clinical-evidence',
  'cds',
  'clinical-proposal',
]

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function baseSliceOptions(databasePath: string, dataRoot: string) {
  return {
    authBaseUrl: ORIGIN,
    authSecret: 'test-w3-7-auth-secret-with-at-least-32-chars',
    cursorSecret: 'test-w3-7-cursor-secret-with-at-least-32-chars',
    databasePath,
    databaseSynchronous: 'NORMAL' as const,
    dataGovernance: {
      blobRootDir: join(dataRoot, 'blobs'),
      catalogDatabasePath: join(dataRoot, 'catalog.sqlite'),
      packsRootDir: join(dataRoot, 'packs'),
      remoteCredentialsPath: join(dataRoot, 'remote-credentials.json'),
      runtimeAssemblyPath: join(dataRoot, 'runtime-assembly.json'),
      syncOnBoot: false,
    },
    demoPassword: TEST_PASSWORD,
    migrationMode: 'apply' as const,
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    skipStartupExamVerification: true,
    trustedOrigins: [ORIGIN],
  }
}

async function createSpecialistLiteRuntime(options: {
  readonly enabledModules?: readonly ClinMeshModuleId[] | undefined
  readonly externalPorts?: readonly ExternalAdapterBinding[] | undefined
  readonly databasePath?: string | undefined
  readonly dataRoot?: string | undefined
} = {}): Promise<ClinMeshSliceRuntime> {
  const dir = options.dataRoot ?? await makeTempDir('clinmesh-w3-7-lite-')
  const databasePath = options.databasePath ?? join(dir, 'clinmesh.sqlite')
  const runtime = await createClinMeshRuntime({
    ...baseSliceOptions(databasePath, dir),
    assembly: {
      capabilityScope: 'specialist-lite',
      paymentGatePolicy: 'waived',
      enabledModules: options.enabledModules ?? SPECIALIST_LITE_MODULES,
      ...(options.externalPorts === undefined ? {} : { externalPorts: options.externalPorts }),
    },
  })
  cleanups.push(() => runtime.close())
  return runtime
}

async function signIn(runtime: { readonly app: ClinMeshSliceRuntime['app'] }, email: string): Promise<string> {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({ email, password: TEST_PASSWORD }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const setCookie = response.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';', 1)[0]!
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

async function fetchSessionContext(runtime: { readonly app: ClinMeshSliceRuntime['app'] }, cookie: string) {
  const res = await runtime.app.request('/api/auth/context', { headers: { cookie } })
  expect(res.status).toBe(200)
  return sessionContextSchema.parse(await res.json())
}

async function createDirectIntakeOutpatientCase(
  runtime: { readonly app: ClinMeshSliceRuntime['app'] },
  registrarCookie: string,
  doctorCookie: string,
  suffix: string,
): Promise<{
  readonly caseId: string
  readonly encounterId: string
  readonly encounterVersion: string
  readonly patientId: string
}> {
  const catalogRes = await runtime.app.request('/api/his/v1/catalogs/registration', {
    headers: { cookie: registrarCookie },
  })
  expect(catalogRes.status).toBe(200)
  const catalog = registrationCatalogSchema.parse(await catalogRes.json())

  const patientRes = await runtime.app.request('/api/his/v1/patients', {
    method: 'POST',
    headers: cmdHeaders(registrarCookie),
    body: JSON.stringify({
      expectedVersions: {},
      input: {
        birthDate: '1988-06-15',
        gender: 'male',
        identifier: `SYN-W3-7-${suffix}-${randomUUID().slice(0, 6)}`,
        name: `合成患者${suffix}`,
      },
    }),
  })
  expect(patientRes.status, await patientRes.clone().text()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

  const intakeRes = await runtime.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
    method: 'POST',
    headers: cmdHeaders(doctorCookie),
    body: JSON.stringify({
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
      input: {
        departmentId: catalog.departments[0]!.id,
        locationId: catalog.locations[0]!.id,
        patientId: patient.id,
        visitDate: catalog.virtualDate,
        visitTypeId: catalog.visitTypes[0]!.id,
        intakeSource: 'direct-intake',
        initialStatus: 'first-visit',
      },
    }),
  })
  expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
  const intake = directIntakeResponseSchema.parse(await intakeRes.json()).data
  return {
    caseId: intake.caseId,
    encounterId: intake.encounterId,
    encounterVersion: intake.encounterVersion,
    patientId: patient.id,
  }
}

async function issueDoctorAssistGrant(
  runtime: ClinMeshSliceRuntime,
  adminCookie: string,
  practitionerRoleId: string,
  operationIds: readonly string[],
): Promise<{ readonly token: string; readonly agentActorId: string }> {
  const identity = runtime.resolvePort(IDENTITY_PORT)
  const adminHeaders = new Headers({
    cookie: adminCookie,
    origin: ORIGIN,
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const client = await identity.createAgentClient(
    adminHeaders,
    { name: `w3-7-agent-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  const grant = await identity.createAgentGrant(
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
  }
}

async function createActivatedOutpatientDoctor(input: {
  readonly runtime: ClinMeshSliceRuntime
  readonly adminCookie: string
  readonly email: string
  readonly displayName: string
}): Promise<{ readonly actorId: string; readonly cookie: string; readonly practitionerRoleId: string }> {
  const createRes = await input.runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: cmdHeaders(input.adminCookie),
    body: JSON.stringify({
      input: {
        displayName: input.displayName,
        email: input.email,
        roleAssignments: [{
          roleCode: 'outpatient-doctor',
          departmentId: 'organization-clinmesh',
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
  expect(activateRes.status, await activateRes.clone().text()).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())

  const cookie = await signIn(input.runtime, input.email)
  return {
    actorId: created.actorId,
    cookie,
    practitionerRoleId: created.roles[0]!.practitionerRoleId,
  }
}

function fullClinicalNoteEditOperations(overrides?: Partial<Record<string, string>>) {
  const fields: Record<string, string> = {
    chiefComplaint: structuredClinicalDocument.chiefComplaint,
    presentIllness: structuredClinicalDocument.historyOfPresentIllness,
    pastHistory: '既往体健。',
    allergyHistory: '否认药物过敏史。',
    familyHistory: '否认家族遗传病史。',
    physicalExamination: structuredClinicalDocument.physicalExamination,
    assessment: structuredClinicalDocument.assessment,
    disposition: structuredClinicalDocument.disposition,
    followUp: structuredClinicalDocument.followUp,
    ...overrides,
  }
  return Object.entries(fields).map(([field, value]) => ({
    kind: 'set' as const,
    fieldPath: `clinicalNote.${field}`,
    value,
  }))
}

function defaultDiagnosisEditOperations() {
  return [{
    kind: 'upsert-row' as const,
    fieldPath: 'diagnosis.items',
    rowId: 'dx-1',
    value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
  }]
}

function defaultPrescriptionEditOperations(rowId = 'rx-1') {
  return [{
    kind: 'upsert-row' as const,
    fieldPath: 'prescription.items',
    rowId,
    value: {
      catalogItemId: 'medication-oseltamivir',
      doseText: '75 mg',
      frequencyCode: 'BID',
      routeCode: 'PO',
      quantity: 10,
      courseDays: 5,
    },
  }]
}

function defaultLaboratoryEditOperations(rowId = 'lab-1') {
  return [{
    kind: 'upsert-row' as const,
    fieldPath: 'investigation.items',
    rowId,
    value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
  }]
}

function defaultNoMedicationEditOperations() {
  return [
    { kind: 'set' as const, fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
    { kind: 'set' as const, fieldPath: 'medicationConclusion.reason', value: '症状轻微，观察随访' },
  ]
}

async function previewAndSign(
  runtime: { readonly app: ClinMeshSliceRuntime['app'] },
  doctorCookie: string,
  input: {
    readonly subjectId: string
    readonly expectedRev: number
    readonly selectedGroupIds: readonly string[]
    readonly signIdempotencyKey?: string | undefined
  },
) {
  const previewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
    method: 'POST',
    headers: previewHeaders(doctorCookie),
    body: JSON.stringify({
      input: {
        subjectKind: 'outpatient',
        subjectId: input.subjectId,
        expectedRev: input.expectedRev,
        selectedGroupIds: [...input.selectedGroupIds],
      },
    }),
  })
  expect(previewRes.status, await previewRes.clone().text()).toBe(200)
  const previewData = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())

  const signRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
    method: 'POST',
    headers: cmdHeaders(doctorCookie, input.signIdempotencyKey),
    body: JSON.stringify({
      input: {
        subjectKind: 'outpatient',
        subjectId: input.subjectId,
        expectedRev: previewData.rev,
        selectedGroupIds: [...input.selectedGroupIds],
        previewDigest: previewData.payloadDigest,
      },
    }),
  })
  return { previewData, signRes }
}

describe('Preview W3-7: external-write-port, structured-directive, lease fencing, reconciliation freeze & medication conclusion injection', () => {
  it('enforces execution binding selection matrix and step-preserving internal-before-external ordering rules', () => {
    const fullExternalCapabilities = {
      provider: 'external-adapter' as const,
      supportedWriteKinds: [
        'medication-order-draft' as const,
        'diagnostic-request-draft' as const,
        'clinical-note-draft' as const,
        'diagnosis-draft' as const,
      ],
      supportsExpectedVersion: true,
      supportsRevision: false,
      supportsReceiptLookup: true,
      supportsStatusPush: false,
      maxBatchSize: 20,
      readOnly: false,
    }

    // 1. 病历与诊断只能走 internal-command（即便外部写端口声称支持 clinical-note-draft / diagnosis-draft）
    expect(mapGroupToExternalWriteKind('clinical-note')).toBeNull()
    expect(mapGroupToExternalWriteKind('diagnosis-set')).toBeNull()
    expect(resolveGroupExecutionBinding({
      subjectKind: 'outpatient',
      groupKind: 'clinical-note',
      hasOutpatientModule: true,
      hasInpatientModule: false,
      hasDiagnosticsModule: false,
      hasPharmacyModule: false,
      externalWriteProvider: 'external-adapter',
      externalWriteCapabilities: fullExternalCapabilities,
    })).toBe('internal-command')
    expect(resolveGroupExecutionBinding({
      subjectKind: 'outpatient',
      groupKind: 'diagnosis-set',
      hasOutpatientModule: true,
      hasInpatientModule: false,
      hasDiagnosticsModule: false,
      hasPharmacyModule: false,
      externalWriteProvider: 'external-adapter',
      externalWriteCapabilities: fullExternalCapabilities,
    })).toBe('internal-command')

    // 2. 内置模块启用时优先 internal-command；关闭且外部写端口支持时走 external-write-port；不支持或未接通时降级 structured-directive
    expect(resolveGroupExecutionBinding({
      subjectKind: 'outpatient',
      groupKind: 'prescription-sheet',
      hasOutpatientModule: true,
      hasInpatientModule: false,
      hasDiagnosticsModule: false,
      hasPharmacyModule: true,
      externalWriteProvider: 'external-adapter',
      externalWriteCapabilities: fullExternalCapabilities,
    })).toBe('internal-command')
    expect(resolveGroupExecutionBinding({
      subjectKind: 'outpatient',
      groupKind: 'prescription-sheet',
      hasOutpatientModule: true,
      hasInpatientModule: false,
      hasDiagnosticsModule: false,
      hasPharmacyModule: false,
      externalWriteProvider: 'external-adapter',
      externalWriteCapabilities: fullExternalCapabilities,
    })).toBe('external-write-port')
    expect(resolveGroupExecutionBinding({
      subjectKind: 'outpatient',
      groupKind: 'investigation-batch',
      hasOutpatientModule: true,
      hasInpatientModule: false,
      hasDiagnosticsModule: false,
      hasPharmacyModule: false,
      externalWriteProvider: 'external-adapter',
      externalWriteCapabilities: {
        ...fullExternalCapabilities,
        supportedWriteKinds: ['medication-order-draft'],
      },
    })).toBe('structured-directive')
    expect(resolveGroupExecutionBinding({
      subjectKind: 'outpatient',
      groupKind: 'medication-conclusion',
      hasOutpatientModule: true,
      hasInpatientModule: false,
      hasDiagnosticsModule: false,
      hasPharmacyModule: false,
      externalWriteProvider: 'unconnected',
    })).toBe('structured-directive')
    expect(resolveGroupExecutionBinding({
      subjectKind: 'outpatient',
      groupKind: 'prescription-sheet',
      hasOutpatientModule: true,
      hasInpatientModule: false,
      hasDiagnosticsModule: false,
      hasPharmacyModule: false,
      externalWriteProvider: 'external-adapter',
      externalWriteCapabilities: {
        ...fullExternalCapabilities,
        readOnly: true,
      },
    })).toBe('structured-directive')

    // 3. 结构化指令在 W3 只覆盖门诊处方、无需用药与门诊检查；住院医嘱无内置模块且无外部端口时拒绝（422）
    expect(isStructuredDirectiveSupportedGroup('outpatient', 'prescription-sheet')).toBe(true)
    expect(isStructuredDirectiveSupportedGroup('outpatient', 'medication-conclusion')).toBe(true)
    expect(isStructuredDirectiveSupportedGroup('outpatient', 'investigation-batch')).toBe(true)
    expect(isStructuredDirectiveSupportedGroup('outpatient', 'clinical-note')).toBe(false)
    expect(isStructuredDirectiveSupportedGroup('inpatient', 'inpatient-order')).toBe(false)
    expect(() => resolveGroupExecutionBinding({
      subjectKind: 'inpatient',
      groupKind: 'inpatient-order',
      orderAction: 'investigation-issue',
      hasOutpatientModule: true,
      hasInpatientModule: true,
      hasDiagnosticsModule: false,
      hasPharmacyModule: true,
      externalWriteProvider: 'unconnected',
    })).toThrow(/CHANGESET_GROUP_KIND_NOT_ENABLED|当前装配不支持执行/)

    // 4. 排序加固：不违反 step_no 先后，同 step_no 下内部命令排在外部写入与结构化指令之前
    const sorted = sortGroupsForExecution([
      { id: 's5-directive-1', stepNo: 5, createdSeq: 1, executionBinding: 'structured-directive' },
      { id: 's5-external-2', stepNo: 5, createdSeq: 2, executionBinding: 'external-write-port' },
      { id: 's5-internal-3', stepNo: 5, createdSeq: 3, executionBinding: 'internal-command' },
      { id: 's4-internal-4', stepNo: 4, createdSeq: 4, executionBinding: 'internal-command' },
      { id: 's3-external-5', stepNo: 3, createdSeq: 5, executionBinding: 'external-write-port' },
      { id: 's1-internal-6', stepNo: 1, createdSeq: 6, executionBinding: 'internal-command' },
    ])
    expect(sorted.map(item => item.id)).toEqual([
      's1-internal-6',
      's3-external-5',
      's4-internal-4',
      's5-internal-3',
      's5-external-2',
      's5-directive-1',
    ])
  })

  it('selects bindings per runtime assembly, skips external write execution during previewSign, and enforces prerequisites', async () => {
    // 1. 全院部署（内置药房/医技已启用）即便接入外部写端口，门诊四组仍全部走 internal-command
    const fullAdapter = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft', 'diagnostic-request-draft', 'clinical-note-draft', 'diagnosis-draft'],
    })
    let fullSubmitCalls = 0
    const spyFullAdapter: ExternalClinicalWritePort = {
      portKey: fullAdapter.portKey,
      provider: fullAdapter.provider,
      getCapabilities: () => fullAdapter.getCapabilities(),
      submitCommand: async (input) => {
        fullSubmitCalls += 1
        return fullAdapter.submitCommand(input)
      },
      lookupReceipt: input => fullAdapter.lookupReceipt(input),
      handshake: input => fullAdapter.handshake(input),
      pollStatusUpdates: input => fullAdapter.pollStatusUpdates(input),
    }
    const fullDir = await makeTempDir('clinmesh-w3-7-full-')
    const fullRuntime = await createClinMeshRuntime({
      ...baseSliceOptions(join(fullDir, 'full.sqlite'), fullDir),
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
        externalPorts: [{
          token: EXTERNAL_CLINICAL_WRITE_PORT,
          implementation: spyFullAdapter,
          providerModuleId: 'external',
        }],
      },
    })
    cleanups.push(() => fullRuntime.close())
    expect(fullRuntime.resolvePort(EXTERNAL_CLINICAL_WRITE_PORT).provider).toBe('external-adapter')

    const fullReg = await signIn(fullRuntime, 'registrar@demo.clinmesh.local')
    const fullDoc = await signIn(fullRuntime, 'doctor@demo.clinmesh.local')
    const fullCase = await createDirectIntakeOutpatientCase(fullRuntime, fullReg, fullDoc, 'FULL')
    const fullEditRes = await fullRuntime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(fullDoc),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: fullCase.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch', operations: defaultLaboratoryEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    expect(fullEditRes.status).toBe(200)
    const fullCs = editClinicalChangesetResponseSchema.parse(await fullEditRes.json()).data.changeset
    const fullPreviewRes = await fullRuntime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(fullDoc),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: fullCase.caseId,
          expectedRev: fullCs.rev,
          selectedGroupIds: fullCs.groups.map(g => g.groupId),
        },
      }),
    })
    expect(fullPreviewRes.status).toBe(200)
    const fullPreview = previewClinicalChangesetSignResponseSchema.parse(await fullPreviewRes.json())
    expect(fullPreview.groups.map(g => [g.groupKind, g.executionBinding])).toEqual([
      ['clinical-note', 'internal-command'],
      ['diagnosis-set', 'internal-command'],
      ['investigation-batch', 'internal-command'],
      ['prescription-sheet', 'internal-command'],
    ])
    expect(fullSubmitCalls).toBe(0)

    // 2. 专科轻切面（关闭药房与检查检验）+ 仅支持 medication-order-draft 的外部写端口：
    //    - clinical-note / diagnosis-set -> internal-command
    //    - prescription-sheet -> external-write-port
    //    - investigation-batch -> structured-directive（能力不支持自动降级）
    //    - 仅预演 prescription-sheet 而病历/主诊断未签 -> 409 CHANGESET_PREREQUISITE_UNSIGNED
    //    - 预演期间严禁调用外部写端口 submitCommand
    const partialAdapter = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft', 'clinical-note-draft', 'diagnosis-draft'],
    })
    let partialSubmitCalls = 0
    const spyPartialAdapter: ExternalClinicalWritePort = {
      portKey: partialAdapter.portKey,
      provider: partialAdapter.provider,
      getCapabilities: () => partialAdapter.getCapabilities(),
      submitCommand: async (input) => {
        partialSubmitCalls += 1
        return partialAdapter.submitCommand(input)
      },
      lookupReceipt: input => partialAdapter.lookupReceipt(input),
      handshake: input => partialAdapter.handshake(input),
      pollStatusUpdates: input => partialAdapter.pollStatusUpdates(input),
    }

    const partialRuntime = await createSpecialistLiteRuntime({
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: spyPartialAdapter,
        providerModuleId: 'external',
      }],
    })
    const regCookie = await signIn(partialRuntime, 'registrar@demo.clinmesh.local')
    const docCookie = await signIn(partialRuntime, 'doctor@demo.clinmesh.local')
    const liteCase = await createDirectIntakeOutpatientCase(partialRuntime, regCookie, docCookie, 'PARTIAL')

    const editRes = await partialRuntime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: liteCase.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch', operations: defaultLaboratoryEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    expect(editRes.status).toBe(200)
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const rxId = cs.groups.find(g => g.groupKind === 'prescription-sheet')!.groupId

    // 单独预演处方组而病历/主诊断未签 -> 409 CHANGESET_PREREQUISITE_UNSIGNED，且不触发外部提交
    const prereqBlockRes = await partialRuntime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: liteCase.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: [rxId],
        },
      }),
    })
    expect(prereqBlockRes.status).toBe(409)
    expect(apiErrorSchema.parse(await prereqBlockRes.json()).error.code).toBe('CHANGESET_PREREQUISITE_UNSIGNED')
    expect(partialSubmitCalls).toBe(0)

    // 四组一并预演 -> 外部与结构化指令组不做真实写事务预演（submitCommand 仍为 0）
    const combinedPreviewRes = await partialRuntime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: liteCase.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: cs.groups.map(g => g.groupId),
        },
      }),
    })
    expect(combinedPreviewRes.status).toBe(200)
    const combinedPreview = previewClinicalChangesetSignResponseSchema.parse(await combinedPreviewRes.json())
    expect(combinedPreview.groups.map(g => [g.groupKind, g.executionBinding])).toEqual([
      ['clinical-note', 'internal-command'],
      ['diagnosis-set', 'internal-command'],
      ['investigation-batch', 'structured-directive'],
      ['prescription-sheet', 'external-write-port'],
    ])
    expect(partialSubmitCalls).toBe(0)
  })

  it('handles reference external adapter submitted, rejected, ambiguous-committed, timeout-retry, reconciliation freeze guards, and manual verdicts without rolling back committed groups', async () => {
    const submittedInputs: ExternalClinicalWriteSubmitInput[] = []
    const receiptLookups: OutboundWriteReceiptLookupInput[] = []
    const refAdapter = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft', 'diagnostic-request-draft'],
    })
    const trackedAdapter: ExternalClinicalWritePort = {
      portKey: refAdapter.portKey,
      provider: refAdapter.provider,
      getCapabilities: () => refAdapter.getCapabilities(),
      submitCommand: async (input) => {
        submittedInputs.push(input)
        return refAdapter.submitCommand(input)
      },
      lookupReceipt: async (input) => {
        receiptLookups.push(input)
        return refAdapter.lookupReceipt(input)
      },
      handshake: input => refAdapter.handshake(input),
      pollStatusUpdates: input => refAdapter.pollStatusUpdates(input),
    }

    const runtime = await createSpecialistLiteRuntime({
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: trackedAdapter,
        providerModuleId: 'external',
      }],
    })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const docCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const docSession = await fetchSessionContext(runtime, docCookie)
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      docSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    // ── 场景 A：直接 submitted、ambiguous-write-committed 自动查回执补记、timeout 确认未执行后原键重试递增 lease_version ──
    const caseA = await createDirectIntakeOutpatientCase(runtime, regCookie, docCookie, 'EXT-A')
    const editARes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseA.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch', operations: defaultLaboratoryEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    expect(editARes.status).toBe(200)
    const csA = editClinicalChangesetResponseSchema.parse(await editARes.json()).data.changeset
    const labGroupA = csA.groups.find(g => g.groupKind === 'investigation-batch')!
    const rxGroupA = csA.groups.find(g => g.groupKind === 'prescription-sheet')!

    // 检验组注入 ambiguous-write-committed（先超时 unknown，随后按原键 lookupReceipt 确认已执行 -> committed）；
    // 处方组注入 timeout（lookupReceipt 返回 not-found -> failed，不回滚已提交的病历/诊断/检验）
    refAdapter.faults.enqueueFault('submitCommand', { kind: 'ambiguous-write-committed' })
    refAdapter.faults.enqueueFault('submitCommand', { kind: 'timeout' })

    const { signRes: signARes } = await previewAndSign(runtime, docCookie, {
      subjectId: caseA.caseId,
      expectedRev: csA.rev,
      selectedGroupIds: csA.groups.map(g => g.groupId),
    })
    expect(signARes.status, await signARes.clone().text()).toBe(200)
    const signA = signClinicalChangesetResponseSchema.parse(await signARes.json()).data
    expect(signA.outcome).toBe('partial-attention-required')
    expect(signA.changeset.status).toBe('attention-required')
    expect(signA.changeset.attentionReason).toBe('group-failed')

    const signedLabA = signA.changeset.groups.find(g => g.groupId === labGroupA.groupId)!
    expect(signedLabA.status).toBe('committed')
    expect(signedLabA.executionBinding).toBe('external-write-port')
    expect(signedLabA.leaseVersion).toBe(1)

    const failedRxA = signA.changeset.groups.find(g => g.groupId === rxGroupA.groupId)!
    expect(failedRxA.status).toBe('failed')
    expect(failedRxA.executionBinding).toBe('external-write-port')
    expect(failedRxA.leaseVersion).toBe(1)
    const frozenRxKeyA = failedRxA.executionIdempotencyKey!
    expect(frozenRxKeyA).toMatch(/^changeset:/)
    expect(receiptLookups.some(lookup => lookup.idempotencyKey === signedLabA.executionIdempotencyKey)).toBe(true)
    expect(receiptLookups.some(lookup => lookup.idempotencyKey === frozenRxKeyA)).toBe(true)

    // 外部失败组拒绝 return-to-draft 与 colleague-takeover（409）
    for (const disallowedAction of ['return-to-draft', 'colleague-takeover'] as const) {
      const denyRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
        method: 'POST',
        headers: cmdHeaders(docCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: caseA.caseId,
            groupId: rxGroupA.groupId,
            action: disallowedAction,
            expectedGroupStatus: 'failed',
          },
        }),
      })
      expect(denyRes.status).toBe(409)
    }

    // 外部失败组原键重试：严禁换键，lease_version 递增 1 -> 2，提交成功后变更回到 open
    const retryARes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseA.caseId,
          groupId: rxGroupA.groupId,
          action: 'retry-original-key',
          expectedGroupStatus: 'failed',
        },
      }),
    })
    expect(retryARes.status, await retryARes.clone().text()).toBe(200)
    const retryA = recoverClinicalChangesetResponseSchema.parse(await retryARes.json()).data
    expect(retryA.outcome).toBe('replayed-and-committed')
    expect(retryA.group.status).toBe('committed')
    expect(retryA.group.leaseVersion).toBe(2)
    expect(retryA.group.executionIdempotencyKey).toBe(frozenRxKeyA)
    expect(retryA.changeset.status).toBe('open')
    expect(retryA.changeset.attentionReason).toBeNull()
    const rxSubmissions = submittedInputs.filter(item => item.idempotencyKey === frozenRxKeyA)
    expect(rxSubmissions.map(item => item.leaseVersion)).toEqual([1, 2])

    // ── 场景 B：ambiguous-write-pending 对账冻结、全套冻结守卫、同槽位阻断新建与两种人工核实结论 ──
    const caseB = await createDirectIntakeOutpatientCase(runtime, regCookie, docCookie, 'EXT-B')
    const editBRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch', operations: defaultLaboratoryEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    expect(editBRes.status).toBe(200)
    const csB = editClinicalChangesetResponseSchema.parse(await editBRes.json()).data.changeset
    const noteGroupB = csB.groups.find(g => g.groupKind === 'clinical-note')!
    const dxGroupB = csB.groups.find(g => g.groupKind === 'diagnosis-set')!
    const labGroupB = csB.groups.find(g => g.groupKind === 'investigation-batch')!
    const rxGroupB = csB.groups.find(g => g.groupKind === 'prescription-sheet')!

    // 检验组（step 3）注入 ambiguous-write-pending -> 对账冻结，已提交病历/诊断不回滚，后续处方组（step 4）退回 draft
    refAdapter.faults.enqueueFault('submitCommand', { kind: 'ambiguous-write-pending' })
    const { signRes: signBRes } = await previewAndSign(runtime, docCookie, {
      subjectId: caseB.caseId,
      expectedRev: csB.rev,
      selectedGroupIds: csB.groups.map(g => g.groupId),
    })
    expect(signBRes.status).toBe(200)
    const signB = signClinicalChangesetResponseSchema.parse(await signBRes.json()).data
    expect(signB.outcome).toBe('partial-attention-required')
    expect(signB.changeset.status).toBe('attention-required')
    expect(signB.changeset.attentionReason).toBe('outcome-ambiguous')
    expect(signB.changeset.groups.find(g => g.groupId === noteGroupB.groupId)?.status).toBe('committed')
    expect(signB.changeset.groups.find(g => g.groupId === dxGroupB.groupId)?.status).toBe('committed')
    const frozenLabB = signB.changeset.groups.find(g => g.groupId === labGroupB.groupId)!
    expect(frozenLabB.status).toBe('ambiguous')
    expect(frozenLabB.reconciliationState).toBe('frozen')
    expect(signB.changeset.groups.find(g => g.groupId === rxGroupB.groupId)?.status).toBe('draft')

    // 冻结守卫 1：recover 的重试 / 放弃 / 退回草稿 / 同事接手一律返回 409 CHANGESET_GROUP_RECONCILIATION_FROZEN
    for (const blockedAction of ['retry-original-key', 'discard', 'return-to-draft', 'colleague-takeover'] as const) {
      const frozenRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
        method: 'POST',
        headers: cmdHeaders(docCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: caseB.caseId,
            groupId: labGroupB.groupId,
            action: blockedAction,
            expectedGroupStatus: 'ambiguous',
          },
        }),
      })
      expect(frozenRes.status, blockedAction).toBe(409)
      expect(apiErrorSchema.parse(await frozenRes.json()).error.code).toBe('CHANGESET_GROUP_RECONCILIATION_FROZEN')
    }

    // 冻结守卫 2：数据库触发器禁止直接将对账冻结组置为 discarded
    expect(() => {
      runtime.database.driver.prepare(
        `UPDATE clinical_changeset_group SET status = 'discarded' WHERE group_id = ?`,
      ).run(labGroupB.groupId)
    }).toThrow()

    // 冻结守卫 3：同槽位（investigation-batch）新建草稿返回 409 CHANGESET_ATTENTION_REQUIRED（医生 edit 与智能体 propose 均拦截）
    const sameSlotEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          expectedRev: signB.changeset.rev,
          edits: [{
            groupKind: 'investigation-batch',
            investigationKind: 'laboratory',
            action: 'patch',
            operations: defaultLaboratoryEditOperations('lab-2'),
          }],
        },
      }),
    })
    expect(sameSlotEditRes.status).toBe(409)
    expect(apiErrorSchema.parse(await sameSlotEditRes.json()).error.code).toBe('CHANGESET_ATTENTION_REQUIRED')

    const sameSlotProposeRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/propose', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${grant.token}`,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          expectedRev: signB.changeset.rev,
          turnId: 'turn-frozen-slot-1',
          proposals: [{
            groupKind: 'investigation-batch',
            investigationKind: 'laboratory',
            entries: [{
              fieldPath: 'investigation.items',
              operation: 'list-add',
              rowId: 'lab-agent-1',
              value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
              rationale: '测试冻结槽位拦截',
            }],
          }],
        },
      }),
    })
    expect(sameSlotProposeRes.status).toBe(409)
    expect(apiErrorSchema.parse(await sameSlotProposeRes.json()).error.code).toBe('CHANGESET_ATTENTION_REQUIRED')

    // 冻结守卫 4：非冻结槽位（prescription-sheet）仍可编辑；但存在冻结组时再次签批返回 409 CHANGESET_ATTENTION_REQUIRED
    const otherSlotEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          expectedRev: signB.changeset.rev,
          edits: [{
            groupKind: 'prescription-sheet',
            action: 'patch',
            operations: defaultPrescriptionEditOperations('rx-1'),
          }],
        },
      }),
    })
    expect(otherSlotEditRes.status).toBe(200)
    const afterOtherEdit = editClinicalChangesetResponseSchema.parse(await otherSlotEditRes.json()).data.changeset

    const { signRes: blockedSignRes } = await previewAndSign(runtime, docCookie, {
      subjectId: caseB.caseId,
      expectedRev: afterOtherEdit.rev,
      selectedGroupIds: [rxGroupB.groupId],
    })
    expect(blockedSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await blockedSignRes.json()).error.code).toBe('CHANGESET_ATTENTION_REQUIRED')

    // 人工核实结论 1：confirmed-applied -> committed，变更回到 open
    const verdictAppliedRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          groupId: labGroupB.groupId,
          action: 'reconcile-verdict',
          reconciliationVerdict: 'confirmed-applied',
          externalReceiptId: 'ext-manual-receipt-001',
          expectedGroupStatus: 'ambiguous',
        },
      }),
    })
    expect(verdictAppliedRes.status, await verdictAppliedRes.clone().text()).toBe(200)
    const verdictApplied = recoverClinicalChangesetResponseSchema.parse(await verdictAppliedRes.json()).data
    expect(verdictApplied.outcome).toBe('reconciled-confirmed-applied')
    expect(verdictApplied.group.status).toBe('committed')
    expect(verdictApplied.group.reconciliationState).toBe('confirmed-applied')
    expect(verdictApplied.changeset.status).toBe('open')

    // 人工核实结论 2 + 共享用药槽位冻结拦截 + 确认未执行后放弃重开：
    // 签批处方组并注入 ambiguous-write-pending -> 共享用药槽位 medication-conclusion 新建草稿同样返回 409 CHANGESET_ATTENTION_REQUIRED
    refAdapter.faults.enqueueFault('submitCommand', { kind: 'ambiguous-write-pending' })
    const { signRes: signRxBRes } = await previewAndSign(runtime, docCookie, {
      subjectId: caseB.caseId,
      expectedRev: verdictApplied.changeset.rev,
      selectedGroupIds: [rxGroupB.groupId],
    })
    expect(signRxBRes.status, await signRxBRes.clone().text()).toBe(200)
    const signRxB = signClinicalChangesetResponseSchema.parse(await signRxBRes.json()).data
    expect(signRxB.changeset.groups.find(g => g.groupId === rxGroupB.groupId)?.reconciliationState).toBe('frozen')

    const sharedSlotBlockedRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          expectedRev: signRxB.changeset.rev,
          edits: [{
            groupKind: 'medication-conclusion',
            action: 'patch',
            operations: defaultNoMedicationEditOperations(),
          }],
        },
      }),
    })
    expect(sharedSlotBlockedRes.status).toBe(409)
    expect(apiErrorSchema.parse(await sharedSlotBlockedRes.json()).error.code).toBe('CHANGESET_ATTENTION_REQUIRED')

    // 登记 confirmed-not-applied -> failed，再选择 discard（放弃旧失败组，重开须新建一组）-> 变更回到 open
    const verdictNotAppliedRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          groupId: rxGroupB.groupId,
          action: 'reconcile-verdict',
          reconciliationVerdict: 'confirmed-not-applied',
          expectedGroupStatus: 'ambiguous',
        },
      }),
    })
    expect(verdictNotAppliedRes.status).toBe(200)
    const verdictNotApplied = recoverClinicalChangesetResponseSchema.parse(await verdictNotAppliedRes.json()).data
    expect(verdictNotApplied.outcome).toBe('reconciled-confirmed-not-applied')
    expect(verdictNotApplied.group.status).toBe('failed')
    expect(verdictNotApplied.group.reconciliationState).toBe('confirmed-not-applied')
    expect(verdictNotApplied.changeset.status).toBe('attention-required')

    const discardBRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          groupId: rxGroupB.groupId,
          action: 'discard',
          expectedGroupStatus: 'failed',
        },
      }),
    })
    expect(discardBRes.status).toBe(200)
    const discardedB = recoverClinicalChangesetResponseSchema.parse(await discardBRes.json()).data
    expect(discardedB.group.status).toBe('discarded')
    expect(discardedB.changeset.status).toBe('open')

    // 放弃后可在同一用药槽位新建一组并签批
    const reopenEditRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseB.caseId,
          expectedRev: discardedB.changeset.rev,
          edits: [{
            groupKind: 'medication-conclusion',
            action: 'patch',
            operations: defaultNoMedicationEditOperations(),
          }],
        },
      }),
    })
    expect(reopenEditRes.status).toBe(200)
    const reopenedB = editClinicalChangesetResponseSchema.parse(await reopenEditRes.json()).data.changeset
    const newMedGroup = reopenedB.groups.find(g => g.groupKind === 'medication-conclusion' && g.status === 'draft')!
    expect(newMedGroup.groupId).not.toBe(rxGroupB.groupId)

    // ── 场景 C：对端明确拒绝（programRejection）-> failed 并保留原键与绑定 ──
    const caseC = await createDirectIntakeOutpatientCase(runtime, regCookie, docCookie, 'EXT-C')
    const editCRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: caseC.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    const csC = editClinicalChangesetResponseSchema.parse(await editCRes.json()).data.changeset
    const rxGroupC = csC.groups.find(g => g.groupKind === 'prescription-sheet')!
    const expectedRxKeyC = `changeset:${csC.changesetId}:g${rxGroupC.groupId}:r${csC.rev}`
    refAdapter.programRejection(expectedRxKeyC, {
      rejectionCode: 'EXTERNAL_FORMULARY_UNAVAILABLE',
      reason: '院内药房外接接口库存不足拒绝收单',
      retryable: false,
    })
    const { signRes: signCRes } = await previewAndSign(runtime, docCookie, {
      subjectId: caseC.caseId,
      expectedRev: csC.rev,
      selectedGroupIds: csC.groups.map(g => g.groupId),
    })
    expect(signCRes.status).toBe(200)
    const signC = signClinicalChangesetResponseSchema.parse(await signCRes.json()).data
    const rejectedRxC = signC.changeset.groups.find(g => g.groupId === rxGroupC.groupId)!
    expect(rejectedRxC.status).toBe('failed')
    expect(rejectedRxC.executionBinding).toBe('external-write-port')
    expect(rejectedRxC.executionIdempotencyKey).toBe(expectedRxKeyC)
    expect(rejectedRxC.error?.code).toBe('EXTERNAL_FORMULARY_UNAVAILABLE')
  })

  it('enforces lease_version fencing so late-arriving stale attempts are ignored and guards executing external groups', async () => {
    const attempt1Started = createDeferred<ExternalClinicalWriteSubmitInput>()
    const attempt1Finish = createDeferred<OutboundWriteSubmitResult>()
    const attempt2Started = createDeferred<ExternalClinicalWriteSubmitInput>()
    const attempt2Finish = createDeferred<OutboundWriteSubmitResult>()
    let submitCount = 0

    const baseRef = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft'],
    })
    const programmablePort: ExternalClinicalWritePort = {
      portKey: 'external-clinical-write',
      provider: 'external-adapter',
      getCapabilities: () => baseRef.getCapabilities(),
      async submitCommand(input) {
        submitCount += 1
        if (submitCount === 1) {
          attempt1Started.resolve(input)
          return attempt1Finish.promise
        }
        if (submitCount === 2) {
          attempt2Started.resolve(input)
          return attempt2Finish.promise
        }
        throw new Error(`Unexpected submitCommand #${submitCount}`)
      },
      async lookupReceipt(input): Promise<OutboundWriteReceiptLookupResult> {
        return {
          status: 'not-found',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
        }
      },
      handshake: input => baseRef.handshake(input),
      pollStatusUpdates: input => baseRef.pollStatusUpdates(input),
    }

    const runtime = await createSpecialistLiteRuntime({
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: programmablePort,
        providerModuleId: 'external',
      }],
    })
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const docCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const kase = await createDirectIntakeOutpatientCase(runtime, regCookie, docCookie, 'LEASE')

    const editRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const rxGroupId = cs.groups.find(g => g.groupKind === 'prescription-sheet')!.groupId

    // 先预演拿到摘要，再启动第 1 次外部提交（leaseVersion = 1）并暂停在外部端口
    const previewRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: cs.groups.map(g => g.groupId),
        },
      }),
    })
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())

    const attempt1SignPromise = runtime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase.caseId,
          expectedRev: preview.rev,
          selectedGroupIds: cs.groups.map(g => g.groupId),
          previewDigest: preview.payloadDigest,
        },
      }),
    })

    const attempt1Input = await attempt1Started.promise
    expect(attempt1Input.leaseVersion).toBe(1)

    // 外部组处于 executing 期间：不可重试、放弃、同事接手或提前登记结论（一律 409 CHANGESET_GROUP_RECONCILIATION_FROZEN）
    for (const action of ['retry-original-key', 'discard', 'colleague-takeover', 'reconcile-verdict'] as const) {
      const guardRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
        method: 'POST',
        headers: cmdHeaders(docCookie),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kase.caseId,
            groupId: rxGroupId,
            action,
            ...(action === 'reconcile-verdict' ? { reconciliationVerdict: 'confirmed-not-applied' } : {}),
            expectedGroupStatus: 'executing',
          },
        }),
      })
      expect(guardRes.status, action).toBe(409)
      expect(apiErrorSchema.parse(await guardRes.json()).error.code).toBe('CHANGESET_GROUP_RECONCILIATION_FROZEN')
    }

    // 模拟故障恢复将执行中的外部组转入对账冻结，随后医生人工核实未执行 -> failed
    const clinicalProposal = runtime.resolvePort(CLINICAL_PROPOSAL_PORT)
    expect(clinicalProposal.recoverExecutingChangesetsOnStartup).toBeDefined()
    const startupSummary = clinicalProposal.recoverExecutingChangesetsOnStartup!()
    expect(startupSummary.interruptedExternalGroupCount).toBe(1)

    const verdictRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase.caseId,
          groupId: rxGroupId,
          action: 'reconcile-verdict',
          reconciliationVerdict: 'confirmed-not-applied',
          expectedGroupStatus: 'ambiguous',
        },
      }),
    })
    expect(verdictRes.status).toBe(200)

    // 启动第 2 次原键重试（leaseVersion = 2，同一冻结幂等键）并暂停在外部端口
    const attempt2RecoverPromise = runtime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase.caseId,
          groupId: rxGroupId,
          action: 'retry-original-key',
          expectedGroupStatus: 'failed',
        },
      }),
    })
    const attempt2Input = await attempt2Started.promise
    expect(attempt2Input.leaseVersion).toBe(2)
    expect(attempt2Input.idempotencyKey).toBe(attempt1Input.idempotencyKey)

    // 第 1 次旧尝试（leaseVersion = 1）在第 2 次执行期间晚到并返回 submitted -> 条件更新不匹配，必须被忽略且不触碰当前组或变更
    attempt1Finish.resolve({
      status: 'submitted',
      provider: 'external-adapter',
      idempotencyKey: attempt1Input.idempotencyKey,
      externalReceiptId: 'stale-late-receipt-lease-1',
      acceptedAt: new Date().toISOString(),
      externalStatus: 'accepted-draft',
      reconciliationState: 'none',
    })
    const attempt1Res = await attempt1SignPromise
    expect(attempt1Res.status).toBe(409)
    expect(apiErrorSchema.parse(await attempt1Res.json()).error.code).toBe('CHANGESET_FENCING_LOST')

    // 验证组仍由第 2 次尝试（executing, leaseVersion = 2）持有，未受旧尝试污染
    const midReadRes = await runtime.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${kase.caseId}`,
      { headers: { cookie: docCookie } },
    )
    const midChangeset = readClinicalChangesetResponseSchema.parse(await midReadRes.json()).changeset!
    expect(midChangeset.status).toBe('executing')
    const midRx = midChangeset.groups.find(g => g.groupId === rxGroupId)!
    expect(midRx.status).toBe('executing')
    expect(midRx.leaseVersion).toBe(2)

    // 第 2 次新尝试（leaseVersion = 2）正常提交成功 -> committed，回执为 fresh-lease-2
    attempt2Finish.resolve({
      status: 'submitted',
      provider: 'external-adapter',
      idempotencyKey: attempt2Input.idempotencyKey,
      externalReceiptId: 'fresh-receipt-lease-2',
      acceptedAt: new Date().toISOString(),
      externalStatus: 'accepted-draft',
      reconciliationState: 'none',
    })
    const attempt2Res = await attempt2RecoverPromise
    expect(attempt2Res.status, await attempt2Res.clone().text()).toBe(200)
    const attempt2Data = recoverClinicalChangesetResponseSchema.parse(await attempt2Res.json()).data
    expect(attempt2Data.group.status).toBe('committed')
    expect(attempt2Data.group.leaseVersion).toBe(2)
    expect(attempt2Data.group.receipt?.externalReceiptId).toBe('fresh-receipt-lease-2')
    expect(attempt2Data.changeset.status).toBe('open')
  })

  it('recovers interrupted executing external-write-port group into ambiguous reconciliation freeze across process restart', async () => {
    const dir = await makeTempDir('clinmesh-w3-7-crash-')
    const dbPath = join(dir, 'crash.sqlite')
    const externalStarted = createDeferred<void>()
    const neverResolves = createDeferred<OutboundWriteSubmitResult>()

    const baseHangRef = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft', 'diagnostic-request-draft'],
    })
    const hangingPort: ExternalClinicalWritePort = {
      portKey: 'external-clinical-write',
      provider: 'external-adapter',
      getCapabilities: () => baseHangRef.getCapabilities(),
      async submitCommand() {
        externalStarted.resolve()
        return neverResolves.promise
      },
      async lookupReceipt(input) {
        return {
          status: 'pending',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          reconciliationState: 'reconciliation-frozen',
        }
      },
      handshake: input => baseHangRef.handshake(input),
      pollStatusUpdates: input => baseHangRef.pollStatusUpdates(input),
    }

    // 进程 1：签批 [病历(内部), 诊断(内部), 检验(外部), 处方(外部)]，在检验组处于 executing 时强制关闭数据库模拟进程崩溃
    const runtime1 = await createClinMeshRuntime({
      ...baseSliceOptions(dbPath, dir),
      assembly: {
        capabilityScope: 'specialist-lite',
        paymentGatePolicy: 'waived',
        enabledModules: SPECIALIST_LITE_MODULES,
        externalPorts: [{
          token: EXTERNAL_CLINICAL_WRITE_PORT,
          implementation: hangingPort,
          providerModuleId: 'external',
        }],
      },
    })
    const regCookie1 = await signIn(runtime1, 'registrar@demo.clinmesh.local')
    const docCookie1 = await signIn(runtime1, 'doctor@demo.clinmesh.local')
    const kase = await createDirectIntakeOutpatientCase(runtime1, regCookie1, docCookie1, 'CRASH')

    const editRes = await runtime1.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie1),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch', operations: defaultLaboratoryEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    const cs = editClinicalChangesetResponseSchema.parse(await editRes.json()).data.changeset
    const noteId = cs.groups.find(g => g.groupKind === 'clinical-note')!.groupId
    const dxId = cs.groups.find(g => g.groupKind === 'diagnosis-set')!.groupId
    const labId = cs.groups.find(g => g.groupKind === 'investigation-batch')!.groupId
    const rxId = cs.groups.find(g => g.groupKind === 'prescription-sheet')!.groupId

    const previewRes = await runtime1.app.request('/api/his/v1/clinical-changesets/actions/preview-sign', {
      method: 'POST',
      headers: previewHeaders(docCookie1),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase.caseId,
          expectedRev: cs.rev,
          selectedGroupIds: cs.groups.map(g => g.groupId),
        },
      }),
    })
    const preview = previewClinicalChangesetSignResponseSchema.parse(await previewRes.json())

    // 发起签批并在检验外部组进入 executing 后立刻中止进程 1
    const abortedSignPromise = Promise.resolve(runtime1.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: cmdHeaders(docCookie1),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase.caseId,
          expectedRev: preview.rev,
          selectedGroupIds: cs.groups.map(g => g.groupId),
          previewDigest: preview.payloadDigest,
        },
      }),
    })).catch(() => undefined)
    await externalStarted.promise
    await runtime1.close()
    // 解除悬挂 Promise 避免测试泄露未决句柄
    neverResolves.reject(new Error('process-terminated'))
    await abortedSignPromise

    // 进程 2：挂载同一 SQLite 文件重启，executing-changeset-recovery 自动将外部组置为 ambiguous + frozen，排队组退回 draft
    const refAdapter2 = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft', 'diagnostic-request-draft'],
    })
    const runtime2 = await createSpecialistLiteRuntime({
      databasePath: dbPath,
      dataRoot: dir,
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: refAdapter2,
        providerModuleId: 'external',
      }],
    })
    const docCookie2 = await signIn(runtime2, 'doctor@demo.clinmesh.local')

    const readRes = await runtime2.app.request(
      `/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${kase.caseId}`,
      { headers: { cookie: docCookie2 } },
    )
    expect(readRes.status).toBe(200)
    const recovered = readClinicalChangesetResponseSchema.parse(await readRes.json()).changeset!
    expect(recovered.status).toBe('attention-required')
    expect(recovered.attentionReason).toBe('outcome-ambiguous')
    expect(recovered.groups.find(g => g.groupId === noteId)?.status).toBe('committed')
    expect(recovered.groups.find(g => g.groupId === dxId)?.status).toBe('committed')
    const interruptedLab = recovered.groups.find(g => g.groupId === labId)!
    expect(interruptedLab.status).toBe('ambiguous')
    expect(interruptedLab.reconciliationState).toBe('frozen')
    expect(interruptedLab.error?.code).toBe('CHANGESET_PROCESS_INTERRUPTED')
    expect(recovered.groups.find(g => g.groupId === rxId)?.status).toBe('draft')
  })

  it('issues structured directive receipts, injects medication conclusion extension when pharmacy is disabled, enforces directive.acknowledge RBAC/concurrency, and gates encounter completion', async () => {
    // ── 1. 未接通外部写端口且关闭药房/检查检验的专科轻切面：structured-directive 全闭环 ──
    const runtime = await createSpecialistLiteRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local')
    const docCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const docSession = await fetchSessionContext(runtime, docCookie)
    const peerDoc = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      email: `peer-w37-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      displayName: '非责任门诊医生',
    })
    const grant = await issueDoctorAssistGrant(
      runtime,
      adminCookie,
      docSession.actor.practitionerRoleId!,
      ['clinical-changeset.read', 'clinical-changeset.propose'],
    )

    const kase1 = await createDirectIntakeOutpatientCase(runtime, regCookie, docCookie, 'DIR-RX')

    // 先仅签批病历与主诊断（内部命令），此时尚未签批外部处方或无需用药
    const editNoteDxRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
          ],
        },
      }),
    })
    const cs1a = editClinicalChangesetResponseSchema.parse(await editNoteDxRes.json()).data.changeset
    const { signRes: signNoteDxRes } = await previewAndSign(runtime, docCookie, {
      subjectId: kase1.caseId,
      expectedRev: cs1a.rev,
      selectedGroupIds: cs1a.groups.map(g => g.groupId),
    })
    expect(signNoteDxRes.status).toBe(200)
    const afterNoteDx = signClinicalChangesetResponseSchema.parse(await signNoteDxRes.json()).data.changeset

    // 关闭药房模块 + 启用 clinical-proposal：未签批外部用药结论前，medication-conclusion-recorded 阻断完诊
    const compBeforeMed = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${kase1.encounterId}/completion`,
      { headers: { cookie: docCookie } },
    )).json())
    expect(compBeforeMed.canComplete).toBe(false)
    expect(compBeforeMed.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('incomplete')

    const completeBeforeMedRes = await runtime.app.request(
      `/api/his/v1/encounters/${kase1.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: cmdHeaders(docCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${kase1.encounterId}`]: compBeforeMed.encounterVersion },
          input: {},
        }),
      },
    )
    expect(completeBeforeMedRes.status).toBe(409)
    expect(apiErrorSchema.parse(await completeBeforeMedRes.json()).error.code).toBe('ENCOUNTER_COMPLETION_BLOCKED')

    // 编辑并签批门诊处方与门诊检验 -> 自动走 structured-directive 并生成两张 clinical_directive_receipt
    const editOrdersRes = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          expectedRev: afterNoteDx.rev,
          edits: [
            { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch', operations: defaultLaboratoryEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    const cs1b = editClinicalChangesetResponseSchema.parse(await editOrdersRes.json()).data.changeset
    const draftOrderIds = cs1b.groups.filter(g => g.status === 'draft').map(g => g.groupId)

    const { signRes: signOrdersRes } = await previewAndSign(runtime, docCookie, {
      subjectId: kase1.caseId,
      expectedRev: cs1b.rev,
      selectedGroupIds: draftOrderIds,
    })
    expect(signOrdersRes.status, await signOrdersRes.clone().text()).toBe(200)
    const signOrders = signClinicalChangesetResponseSchema.parse(await signOrdersRes.json()).data
    expect(signOrders.outcome).toBe('committed')
    expect(signOrders.groups.every(g => g.executionBinding === 'structured-directive' && g.status === 'committed')).toBe(true)

    const labDirective = signOrders.groups.find(g => g.groupKind === 'investigation-batch')!.directiveReceipt!
    const rxDirective = signOrders.groups.find(g => g.groupKind === 'prescription-sheet')!.directiveReceipt!
    expect(labDirective.status).toBe('pending-copy-acknowledgement')
    expect(labDirective.copyAcknowledgedAt).toBeNull()
    expect(rxDirective.status).toBe('pending-copy-acknowledgement')
    expect(rxDirective.directiveKind).toBe('prescription-sheet')
    expect(Array.isArray(rxDirective.structuredSummary.items)).toBe(true)
    expect((rxDirective.structuredSummary.items as unknown[]).length).toBe(1)
    expect(rxDirective.structuredSummary.items).toEqual([expect.objectContaining({ display: '磷酸奥司他韦胶囊', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', courseDays: 5, quantity: 10 })])
    expect(labDirective.structuredSummary.items).toEqual([expect.objectContaining({ display: '血常规', indicationCode: 'fever' })])

    // 此时用药结论已被注入端口满足，但未确认录入的结构化指令按完诊条件阻断完诊并列出指令
    const compUnacked = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${kase1.encounterId}/completion`,
      { headers: { cookie: docCookie } },
    )).json())
    expect(compUnacked.canComplete).toBe(false)
    expect(compUnacked.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('complete')
    const unackedItem = compUnacked.items.find(item => item.code === 'structured-directives-acknowledged')!
    expect(unackedItem.status).toBe('incomplete')
    expect(unackedItem.statusText).toContain(labDirective.directiveId)
    expect(unackedItem.statusText).toContain(rxDirective.directiveId)

    const completeBlockedRes = await runtime.app.request(
      `/api/his/v1/encounters/${kase1.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: cmdHeaders(docCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${kase1.encounterId}`]: compUnacked.encounterVersion },
          input: {},
        }),
      },
    )
    expect(completeBlockedRes.status).toBe(409)
    const blockedBody = apiErrorSchema.parse(await completeBlockedRes.json())
    expect(blockedBody.error.code).toBe('ENCOUNTER_COMPLETION_BLOCKED')
    expect(blockedBody.error.message).toContain('structured-directives-acknowledged')
    expect(blockedBody.error.message).toContain(rxDirective.directiveId)

    // directive.acknowledge 鉴权与并发校验：
    // (a) Agent 调用拒绝（403）
    const agentAckRes = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${grant.token}`,
        'idempotency-key': randomUUID(),
        origin: ORIGIN,
      },
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          directiveId: rxDirective.directiveId,
          expectedStatus: 'pending-copy-acknowledgement',
        },
      }),
    })
    expect(agentAckRes.status).toBe(403)

    // (b) 非门诊医生岗位（分诊护士）拒绝（403 ROLE_NOT_ALLOWED）
    const nurseAckRes = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: cmdHeaders(triageCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          directiveId: rxDirective.directiveId,
          expectedStatus: 'pending-copy-acknowledgement',
        },
      }),
    })
    expect(nurseAckRes.status).toBe(403)
    expect(apiErrorSchema.parse(await nurseAckRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // (c) 非责任门诊医生拒绝（403 ROLE_NOT_ALLOWED）
    const peerAckRes = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: cmdHeaders(peerDoc.cookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          directiveId: rxDirective.directiveId,
          expectedStatus: 'pending-copy-acknowledgement',
        },
      }),
    })
    expect(peerAckRes.status).toBe(403)
    expect(apiErrorSchema.parse(await peerAckRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // (d) expectedStatus 不一致拒绝（409 CHANGESET_REV_CONFLICT）
    const wrongStatusAckRes = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          directiveId: rxDirective.directiveId,
          expectedStatus: 'acknowledged',
        },
      }),
    })
    expect(wrongStatusAckRes.status).toBe(409)
    expect(apiErrorSchema.parse(await wrongStatusAckRes.json()).error.code).toBe('CHANGESET_REV_CONFLICT')

    // (e) 主接诊医生本人确认处方指令已录入 + 幂等重放 + 新键重复确认返回 409
    const ackKey1 = randomUUID()
    const ack1Res = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: cmdHeaders(docCookie, ackKey1),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          directiveId: rxDirective.directiveId,
          expectedStatus: 'pending-copy-acknowledgement',
        },
      }),
    })
    expect(ack1Res.status, await ack1Res.clone().text()).toBe(200)
    const ack1Data = acknowledgeClinicalDirectiveResponseSchema.parse(await ack1Res.json()).data
    expect(ack1Data.directive.status).toBe('acknowledged')
    expect(ack1Data.directive.copyAcknowledgedAt).toBeTruthy()
    expect(ack1Data.directive.copyAcknowledgedByActorId).toBe(docSession.actor.actorId)

    const replayAck1Res = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: cmdHeaders(docCookie, ackKey1),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          directiveId: rxDirective.directiveId,
          expectedStatus: 'pending-copy-acknowledgement',
        },
      }),
    })
    expect(replayAck1Res.status).toBe(200)

    const duplicateAck1Res = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          directiveId: rxDirective.directiveId,
          expectedStatus: 'pending-copy-acknowledgement',
        },
      }),
    })
    expect(duplicateAck1Res.status).toBe(409)
    expect(apiErrorSchema.parse(await duplicateAck1Res.json()).error.code).toBe('CHANGESET_REV_CONFLICT')

    // 仅确认处方、检验指令尚未确认 -> 完诊仍阻断
    const compStillBlocked = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${kase1.encounterId}/completion`,
      { headers: { cookie: docCookie } },
    )).json())
    expect(compStillBlocked.canComplete).toBe(false)
    expect(compStillBlocked.items.find(item => item.code === 'structured-directives-acknowledged')?.status).toBe('incomplete')

    // 确认检验指令后 -> 全部结构化指令已确认 -> 完诊成功且关闭变更
    const ack2Res = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase1.caseId,
          directiveId: labDirective.directiveId,
          expectedStatus: 'pending-copy-acknowledgement',
        },
      }),
    })
    expect(ack2Res.status).toBe(200)

    const compReady = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${kase1.encounterId}/completion`,
      { headers: { cookie: docCookie } },
    )).json())
    expect(compReady.canComplete).toBe(true)
    expect(compReady.items.find(item => item.code === 'structured-directives-acknowledged')?.status).toBe('complete')

    const completeOkRes = await runtime.app.request(
      `/api/his/v1/encounters/${kase1.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: cmdHeaders(docCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${kase1.encounterId}`]: compReady.encounterVersion },
          input: {},
        }),
      },
    )
    expect(completeOkRes.status, await completeOkRes.clone().text()).toBe(200)
    encounterCompletionResponseSchema.parse(await completeOkRes.json())

    // ── 2. structured-directive 无需用药指令满足完诊用药条件 ──
    const kase2 = await createDirectIntakeOutpatientCase(runtime, regCookie, docCookie, 'DIR-NOMED')
    const edit2Res = await runtime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase2.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'medication-conclusion', action: 'patch', operations: defaultNoMedicationEditOperations() },
          ],
        },
      }),
    })
    const cs2 = editClinicalChangesetResponseSchema.parse(await edit2Res.json()).data.changeset
    const { signRes: sign2Res } = await previewAndSign(runtime, docCookie, {
      subjectId: kase2.caseId,
      expectedRev: cs2.rev,
      selectedGroupIds: cs2.groups.map(g => g.groupId),
    })
    expect(sign2Res.status).toBe(200)
    const sign2 = signClinicalChangesetResponseSchema.parse(await sign2Res.json()).data
    const noMedDirective = sign2.groups.find(g => g.groupKind === 'medication-conclusion')!.directiveReceipt!
    expect(noMedDirective.directiveKind).toBe('medication-conclusion')

    const ackNoMedRes = await runtime.app.request('/api/his/v1/clinical-changesets/directives/actions/acknowledge', {
      method: 'POST',
      headers: cmdHeaders(docCookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase2.caseId,
          directiveId: noMedDirective.directiveId,
          expectedStatus: 'pending-copy-acknowledgement',
        },
      }),
    })
    expect(ackNoMedRes.status).toBe(200)

    const comp2 = encounterCompletionPreviewSchema.parse(await (await runtime.app.request(
      `/api/his/v1/encounters/${kase2.encounterId}/completion`,
      { headers: { cookie: docCookie } },
    )).json())
    expect(comp2.canComplete).toBe(true)
    expect(comp2.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('complete')
    const complete2Res = await runtime.app.request(
      `/api/his/v1/encounters/${kase2.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: cmdHeaders(docCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${kase2.encounterId}`]: comp2.encounterVersion },
          input: {},
        }),
      },
    )
    expect(complete2Res.status).toBe(200)

    // ── 3. external-write-port 签批外部处方在关闭药房模块下直接满足完诊用药条件（无结构化指令回执，无需录入确认）──
    const extRuntime = await createSpecialistLiteRuntime({
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: createReferenceExternalClinicalWriteAdapter({
          supportedWriteKinds: ['medication-order-draft'],
        }),
        providerModuleId: 'external',
      }],
    })
    const extReg = await signIn(extRuntime, 'registrar@demo.clinmesh.local')
    const extDoc = await signIn(extRuntime, 'doctor@demo.clinmesh.local')
    const kase3 = await createDirectIntakeOutpatientCase(extRuntime, extReg, extDoc, 'EXT-COMP')
    const edit3Res = await extRuntime.app.request('/api/his/v1/clinical-changesets/actions/edit', {
      method: 'POST',
      headers: cmdHeaders(extDoc),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kase3.caseId,
          expectedRev: 0,
          edits: [
            { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
            { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
          ],
        },
      }),
    })
    const cs3 = editClinicalChangesetResponseSchema.parse(await edit3Res.json()).data.changeset
    const { signRes: sign3Res } = await previewAndSign(extRuntime, extDoc, {
      subjectId: kase3.caseId,
      expectedRev: cs3.rev,
      selectedGroupIds: cs3.groups.map(g => g.groupId),
    })
    expect(sign3Res.status).toBe(200)
    const sign3 = signClinicalChangesetResponseSchema.parse(await sign3Res.json()).data
    const extRx = sign3.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(extRx.executionBinding).toBe('external-write-port')
    expect(extRx.directiveReceipt).toBeNull()

    const comp3 = encounterCompletionPreviewSchema.parse(await (await extRuntime.app.request(
      `/api/his/v1/encounters/${kase3.encounterId}/completion`,
      { headers: { cookie: extDoc } },
    )).json())
    expect(comp3.canComplete).toBe(true)
    expect(comp3.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('complete')
    expect(comp3.items.find(item => item.code === 'structured-directives-acknowledged')).toBeUndefined()

    const complete3Res = await extRuntime.app.request(
      `/api/his/v1/encounters/${kase3.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: cmdHeaders(extDoc),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${kase3.encounterId}`]: comp3.encounterVersion },
          input: {},
        }),
      },
    )
    expect(complete3Res.status, await complete3Res.clone().text()).toBe(200)
  })

  it('validates expected versions before external-write-port and structured-directive execution and projects downstream returns from lookupReceipt', async () => {
    // ── 1. 预演后若已签署病历发生修订，external-write-port 与 structured-directive 签批均在产生副作用前返回 409 EXPECTED_VERSION_CONFLICT ──
    let externalSubmitCalls = 0
    const baseAdapter = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft'],
    })
    const spyAdapter: ExternalClinicalWritePort = {
      ...baseAdapter,
      async submitCommand(input) {
        externalSubmitCalls += 1
        return baseAdapter.submitCommand(input)
      },
    }
    const extRuntime = await createSpecialistLiteRuntime({
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: spyAdapter,
        providerModuleId: 'external',
      }],
    })
    const extReg = await signIn(extRuntime, 'registrar@demo.clinmesh.local')
    const extDoc = await signIn(extRuntime, 'doctor@demo.clinmesh.local')
    const kaseExt = await createDirectIntakeOutpatientCase(extRuntime, extReg, extDoc, 'EXT-VER')

    // 先签署病历与主诊断
    const initExtEdit = editClinicalChangesetResponseSchema.parse(await (await extRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        headers: cmdHeaders(extDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseExt.caseId,
            expectedRev: 0,
            edits: [
              { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
              { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            ],
          },
        }),
      },
    )).json()).data.changeset
    const { signRes: initSignRes } = await previewAndSign(extRuntime, extDoc, {
      subjectId: kaseExt.caseId,
      expectedRev: initExtEdit.rev,
      selectedGroupIds: initExtEdit.groups.map(g => g.groupId),
    })
    expect(initSignRes.status).toBe(200)
    const afterInitExt = signClinicalChangesetResponseSchema.parse(await initSignRes.json()).data.changeset

    // 起草外部处方并完成预演（锁定首版 Composition）
    const rxEdit = editClinicalChangesetResponseSchema.parse(await (await extRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        headers: cmdHeaders(extDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseExt.caseId,
            expectedRev: afterInitExt.rev,
            edits: [{ groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() }],
          },
        }),
      },
    )).json()).data.changeset
    const extRxGroup = rxEdit.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const extPreview = previewClinicalChangesetSignResponseSchema.parse(await (await extRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(extDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseExt.caseId,
            expectedRev: rxEdit.rev,
            selectedGroupIds: [extRxGroup.groupId],
          },
        }),
      },
    )).json())
    expect(extPreview.canSign).toBe(true)
    const [compRef, compVer] = Object.entries(extPreview.expectedVersions).find(([ref]) => ref.startsWith('Composition/'))!
    const compId = compRef.slice('Composition/'.length)
    const encRef = `Encounter/${kaseExt.encounterId}`
    const rxSelection = {
      subjectKind: 'outpatient', subjectId: kaseExt.caseId, expectedRev: rxEdit.rev,
      selectedGroupIds: [extRxGroup.groupId],
    }
    const partial = { [encRef]: extPreview.expectedVersions[encRef] }
    const partialPreview = previewClinicalChangesetSignResponseSchema.parse(await (await extRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign', {
        method: 'POST', headers: previewHeaders(extDoc),
        body: JSON.stringify({ input: { ...rxSelection, expectedVersions: partial } }),
      },
    )).json())
    expect(partialPreview.expectedVersions).toEqual(extPreview.expectedVersions)
    const assertUnexecuted = () => {
      expect(externalSubmitCalls).toBe(0)
      expect(extRuntime.database.driver.prepare(`
        SELECT c.status, c.rev, g.status AS group_status, g.run_id, g.frozen_expected_versions_json
        FROM clinical_changeset c JOIN clinical_changeset_group g ON c.changeset_id = g.changeset_id
        WHERE g.group_id = ?
      `).get(extRxGroup.groupId)).toEqual({
        status: 'open', rev: rxEdit.rev, group_status: 'draft', run_id: null, frozen_expected_versions_json: null,
      })
    }
    for (const expectedVersions of [
      partial, {}, { [compRef]: compVer },
      { ...extPreview.expectedVersions, 'Patient/extra': '1' },
      { ...extPreview.expectedVersions, [encRef]: '999' },
    ]) {
      const rejected = await extRuntime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
        method: 'POST', headers: cmdHeaders(extDoc),
        body: JSON.stringify({ input: { ...rxSelection, previewDigest: partialPreview.payloadDigest, expectedVersions } }),
      })
      expect(rejected.status).toBe(409)
      expect(apiErrorSchema.parse(await rejected.json()).error.code).toBe('CHANGESET_PREVIEW_STALE')
      assertUnexecuted()
    }

    // 另一标签页在预演与签批之间修订签署病历（不改 Encounter 版本）
    const reviseExtRes = await extRuntime.app.request(
      `/api/his/v1/clinical-documents/${compId}/actions/revise`,
      {
        method: 'POST',
        headers: cmdHeaders(extDoc),
        body: JSON.stringify({
          expectedVersions: {
            [compRef]: compVer,
            [`Encounter/${kaseExt.encounterId}`]: extPreview.expectedVersions[`Encounter/${kaseExt.encounterId}`],
          },
          input: {
            reason: '并发修订病历导致外部写基线陈旧',
            document: {
              chiefComplaint: '咽痛伴低热 2 天',
              historyOfPresentIllness: '并发修订：补充咽痛病史。',
              priorMedicalHistory: '否认高血压、糖尿病史。',
              allergyHistory: '否认药物过敏史。',
              physicalExamination: '咽部充血。',
              assessment: '急性上呼吸道感染。',
              disposition: '对症支持治疗。',
              followUp: '症状加重复诊。',
            },
          },
        }),
      },
    )
    expect(reviseExtRes.status, await reviseExtRes.clone().text()).toBe(200)

    const staleExtSignRes = await extRuntime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: cmdHeaders(extDoc),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kaseExt.caseId,
          expectedRev: rxEdit.rev,
          selectedGroupIds: [extRxGroup.groupId],
          previewDigest: extPreview.payloadDigest,
        },
      }),
    })
    expect(staleExtSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleExtSignRes.json()).error.code).toBe('EXPECTED_VERSION_CONFLICT')
    expect(externalSubmitCalls).toBe(0)
    assertUnexecuted()

    // 同样验证 structured-directive 路径在病历并发修订后拒绝签发指令且不写 clinical_directive_receipt
    const dirRuntime = await createSpecialistLiteRuntime()
    const dirReg = await signIn(dirRuntime, 'registrar@demo.clinmesh.local')
    const dirDoc = await signIn(dirRuntime, 'doctor@demo.clinmesh.local')
    const kaseDir = await createDirectIntakeOutpatientCase(dirRuntime, dirReg, dirDoc, 'DIR-VER')
    const initDirEdit = editClinicalChangesetResponseSchema.parse(await (await dirRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        headers: cmdHeaders(dirDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseDir.caseId,
            expectedRev: 0,
            edits: [
              { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
              { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
            ],
          },
        }),
      },
    )).json()).data.changeset
    const { signRes: initDirSign } = await previewAndSign(dirRuntime, dirDoc, {
      subjectId: kaseDir.caseId,
      expectedRev: initDirEdit.rev,
      selectedGroupIds: initDirEdit.groups.map(g => g.groupId),
    })
    expect(initDirSign.status).toBe(200)
    const afterInitDir = signClinicalChangesetResponseSchema.parse(await initDirSign.json()).data.changeset
    const dirEdit = editClinicalChangesetResponseSchema.parse(await (await dirRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        headers: cmdHeaders(dirDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseDir.caseId,
            expectedRev: afterInitDir.rev,
            edits: [{ groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() }],
          },
        }),
      },
    )).json()).data.changeset
    const dirRxGroup = dirEdit.groups.find(g => g.groupKind === 'prescription-sheet' && g.status === 'draft')!
    const dirPreview = previewClinicalChangesetSignResponseSchema.parse(await (await dirRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(dirDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseDir.caseId,
            expectedRev: dirEdit.rev,
            selectedGroupIds: [dirRxGroup.groupId],
          },
        }),
      },
    )).json())
    const [dirCompRef, dirCompVer] = Object.entries(dirPreview.expectedVersions).find(([ref]) => ref.startsWith('Composition/'))!
    const dirCompId = dirCompRef.slice('Composition/'.length)
    const reviseDirRes = await dirRuntime.app.request(
      `/api/his/v1/clinical-documents/${dirCompId}/actions/revise`,
      {
        method: 'POST',
        headers: cmdHeaders(dirDoc),
        body: JSON.stringify({
          expectedVersions: {
            [dirCompRef]: dirCompVer,
            [`Encounter/${kaseDir.encounterId}`]: dirPreview.expectedVersions[`Encounter/${kaseDir.encounterId}`],
          },
          input: {
            reason: '并发修订病历导致结构化指令基线陈旧',
            document: {
              chiefComplaint: '咽痛伴低热 2 天',
              historyOfPresentIllness: '并发修订：补充咽痛病史。',
              priorMedicalHistory: '否认高血压、糖尿病史。',
              allergyHistory: '否认药物过敏史。',
              physicalExamination: '咽部充血。',
              assessment: '急性上呼吸道感染。',
              disposition: '对症支持治疗。',
              followUp: '症状加重复诊。',
            },
          },
        }),
      },
    )
    expect(reviseDirRes.status).toBe(200)

    const staleDirSignRes = await dirRuntime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: cmdHeaders(dirDoc),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kaseDir.caseId,
          expectedRev: dirEdit.rev,
          selectedGroupIds: [dirRxGroup.groupId],
          previewDigest: dirPreview.payloadDigest,
        },
      }),
    })
    expect(staleDirSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await staleDirSignRes.json()).error.code).toBe('EXPECTED_VERSION_CONFLICT')
    expect(dirRuntime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM clinical_directive_receipt WHERE changeset_id = ?',
    ).get(dirEdit.changesetId)).toEqual({ cnt: 0 })

    // ── 2. lookupReceipt 返回 submitted + downstreamStatus=returned 时，持久化下游退回列、变更进 downstream-returned 且不满足完诊用药条件 ──
    const returnedAdapter: ExternalClinicalWritePort = {
      ...createReferenceExternalClinicalWriteAdapter({
        supportedWriteKinds: ['medication-order-draft'],
      }),
      async submitCommand(input) {
        return {
          status: 'unknown',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          errorCode: 'timeout',
          reason: '模拟外部提交超时以触发 lookupReceipt 对账',
          reconciliationState: 'reconciliation-frozen',
          mustLookupByOriginalKey: true,
        }
      },
      async lookupReceipt(input) {
        return {
          status: 'found',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          submitStatus: 'submitted',
          externalReceiptId: 'ext-rx-returned-001',
          recordedAt: '2026-12-09T10:00:00.000Z',
          reconciliationState: 'reconciled',
          downstreamStatus: {
            status: 'returned',
            stateSequence: 2,
            updatedAt: '2026-12-09T10:05:00.000Z',
            returnReason: '院外药房审方退回：剂量需复核',
            returnedBy: 'ext-pharmacist-01',
            returnedByKind: 'role',
            returnedAt: '2026-12-09T10:05:00.000Z',
          },
        }
      },
    }
    const retRuntime = await createSpecialistLiteRuntime({
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: returnedAdapter,
        providerModuleId: 'external',
      }],
    })
    const retReg = await signIn(retRuntime, 'registrar@demo.clinmesh.local')
    const retDoc = await signIn(retRuntime, 'doctor@demo.clinmesh.local')
    const kaseRet = await createDirectIntakeOutpatientCase(retRuntime, retReg, retDoc, 'EXT-RET')

    const retEdit = editClinicalChangesetResponseSchema.parse(await (await retRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        headers: cmdHeaders(retDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseRet.caseId,
            expectedRev: 0,
            edits: [
              { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
              { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
              { groupKind: 'prescription-sheet', action: 'patch', operations: defaultPrescriptionEditOperations() },
            ],
          },
        }),
      },
    )).json()).data.changeset
    const { signRes: retSignRes } = await previewAndSign(retRuntime, retDoc, {
      subjectId: kaseRet.caseId,
      expectedRev: retEdit.rev,
      selectedGroupIds: retEdit.groups.map(g => g.groupId),
    })
    expect(retSignRes.status, await retSignRes.clone().text()).toBe(200)
    const retSign = signClinicalChangesetResponseSchema.parse(await retSignRes.json()).data
    expect(retSign.changeset.status).toBe('attention-required')
    expect(retSign.changeset.attentionReason).toBe('downstream-returned')
    const retRxGroup = retSign.changeset.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(retRxGroup.status).toBe('committed')
    expect(retRxGroup.downstreamStatus).toBe('returned')
    expect(retRxGroup.downstreamSource).toBe('external-system')
    expect(retRxGroup.downstreamReason).toBe('院外药房审方退回：剂量需复核')

    // 被退回的外部处方不可满足门诊完诊用药结论门禁
    const retComp = encounterCompletionPreviewSchema.parse(await (await retRuntime.app.request(
      `/api/his/v1/encounters/${kaseRet.encounterId}/completion`,
      { headers: { cookie: retDoc } },
    )).json())
    expect(retComp.canComplete).toBe(false)
    expect(retComp.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('incomplete')
  })

  it('enforces medication allergy hard block on external-write-port and structured-directive prescriptions when pharmacy is disabled', async () => {
    // 1. external-write-port：预演前已有确认过敏 -> 预演 canSign=false 且含 MEDICATION_ALLERGY_CONFLICT；直接签批同样 409 且 0 次外部提交
    let extCalls = 0
    const baseExt = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft'],
    })
    const spyExt: ExternalClinicalWritePort = {
      ...baseExt,
      async submitCommand(input) {
        extCalls += 1
        return baseExt.submitCommand(input)
      },
    }
    const extRuntime = await createSpecialistLiteRuntime({
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: spyExt,
        providerModuleId: 'external',
      }],
    })
    const extReg = await signIn(extRuntime, 'registrar@demo.clinmesh.local')
    const extDoc = await signIn(extRuntime, 'doctor@demo.clinmesh.local')
    const kaseExt = await createDirectIntakeOutpatientCase(extRuntime, extReg, extDoc, 'EXT-ALLERGY')
    const acetaminophenPrescriptionOperations = [{
      kind: 'upsert-row' as const,
      fieldPath: 'prescription.items',
      rowId: 'rx-allergy-1',
      value: {
        catalogItemId: 'medication-acetaminophen',
        doseText: '0.5 g',
        frequencyCode: 'PRN',
        routeCode: 'PO',
        quantity: 6,
        courseDays: 3,
      },
    }]

    extRuntime.fhir.create({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, {
      resourceType: 'AllergyIntolerance',
      id: `allergy-${randomUUID()}`,
      clinicalStatus: {
        coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }],
      },
      verificationStatus: {
        coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }],
      },
      category: ['medication'],
      code: {
        coding: [{ code: 'ACETAMINOPHEN', display: '对乙酰氨基酚片过敏' }],
        text: '对乙酰氨基酚片过敏',
      },
      patient: { reference: `Patient/${kaseExt.patientId}` },
    })

    const extEdit = editClinicalChangesetResponseSchema.parse(await (await extRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        headers: cmdHeaders(extDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseExt.caseId,
            expectedRev: 0,
            edits: [
              { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
              { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
              { groupKind: 'prescription-sheet', action: 'patch', operations: acetaminophenPrescriptionOperations },
            ],
          },
        }),
      },
    )).json()).data.changeset
    const extPreview = previewClinicalChangesetSignResponseSchema.parse(await (await extRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(extDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseExt.caseId,
            expectedRev: extEdit.rev,
            selectedGroupIds: extEdit.groups.map(g => g.groupId),
          },
        }),
      },
    )).json())
    expect(extPreview.canSign).toBe(false)
    const extRxPreview = extPreview.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(extRxPreview.status).toBe('blocked')
    expect(extRxPreview.issues.some(i => i.code === 'MEDICATION_ALLERGY_CONFLICT' && !i.overridable)).toBe(true)

    const extSignRes = await extRuntime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: cmdHeaders(extDoc),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kaseExt.caseId,
          expectedRev: extEdit.rev,
          selectedGroupIds: extEdit.groups.map(g => g.groupId),
          previewDigest: extPreview.payloadDigest,
        },
      }),
    })
    expect(extSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await extSignRes.json()).error.code).toBe('MEDICATION_ALLERGY_CONFLICT')
    expect(extCalls).toBe(0)

    // 2. structured-directive：预演通过后患者新增确认过敏，签批执行前复检仍返回 409 MEDICATION_ALLERGY_CONFLICT 且不落库指令回执
    const dirRuntime = await createSpecialistLiteRuntime()
    const dirReg = await signIn(dirRuntime, 'registrar@demo.clinmesh.local')
    const dirDoc = await signIn(dirRuntime, 'doctor@demo.clinmesh.local')
    const kaseDir = await createDirectIntakeOutpatientCase(dirRuntime, dirReg, dirDoc, 'DIR-ALLERGY')
    const dirEdit = editClinicalChangesetResponseSchema.parse(await (await dirRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        headers: cmdHeaders(dirDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseDir.caseId,
            expectedRev: 0,
            edits: [
              { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
              { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
              { groupKind: 'prescription-sheet', action: 'patch', operations: acetaminophenPrescriptionOperations },
            ],
          },
        }),
      },
    )).json()).data.changeset
    const dirPreview = previewClinicalChangesetSignResponseSchema.parse(await (await dirRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/preview-sign',
      {
        method: 'POST',
        headers: previewHeaders(dirDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseDir.caseId,
            expectedRev: dirEdit.rev,
            selectedGroupIds: dirEdit.groups.map(g => g.groupId),
          },
        }),
      },
    )).json())
    expect(dirPreview.canSign).toBe(true)

    // 预演后登记确认过敏
    dirRuntime.fhir.create({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, {
      resourceType: 'AllergyIntolerance',
      id: `allergy-${randomUUID()}`,
      clinicalStatus: {
        coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }],
      },
      verificationStatus: {
        coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }],
      },
      category: ['medication'],
      code: {
        coding: [{ code: 'ACETAMINOPHEN', display: '对乙酰氨基酚片过敏' }],
        text: '对乙酰氨基酚片过敏',
      },
      patient: { reference: `Patient/${kaseDir.patientId}` },
    })

    const dirSignRes = await dirRuntime.app.request('/api/his/v1/clinical-changesets/actions/sign', {
      method: 'POST',
      headers: cmdHeaders(dirDoc),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kaseDir.caseId,
          expectedRev: dirEdit.rev,
          selectedGroupIds: dirEdit.groups.map(g => g.groupId),
          previewDigest: dirPreview.payloadDigest,
        },
      }),
    })
    expect(dirSignRes.status).toBe(409)
    expect(apiErrorSchema.parse(await dirSignRes.json()).error.code).toBe('MEDICATION_ALLERGY_CONFLICT')
    expect(dirRuntime.database.driver.prepare(
      'SELECT COUNT(*) AS cnt FROM clinical_directive_receipt WHERE changeset_id = ?',
    ).get(dirEdit.changesetId)).toEqual({ cnt: 0 })

    // 3. external-write-port 原键重试（retry-original-key）：首次失败确认未执行后患者新增确认过敏，重试前复检仍返回 409 MEDICATION_ALLERGY_CONFLICT 且不再调用外部提交
    let retryExtCalls = 0
    const retryBase = createReferenceExternalClinicalWriteAdapter({
      supportedWriteKinds: ['medication-order-draft'],
    })
    retryBase.faults.enqueueFault('submitCommand', { kind: 'timeout' })
    const retrySpy: ExternalClinicalWritePort = {
      ...retryBase,
      async submitCommand(input) {
        retryExtCalls += 1
        return retryBase.submitCommand(input)
      },
    }
    const retryRuntime = await createSpecialistLiteRuntime({
      externalPorts: [{
        token: EXTERNAL_CLINICAL_WRITE_PORT,
        implementation: retrySpy,
        providerModuleId: 'external',
      }],
    })
    const retryReg = await signIn(retryRuntime, 'registrar@demo.clinmesh.local')
    const retryDoc = await signIn(retryRuntime, 'doctor@demo.clinmesh.local')
    const kaseRetry = await createDirectIntakeOutpatientCase(retryRuntime, retryReg, retryDoc, 'EXT-RETRY-ALLERGY')
    const retryEdit = editClinicalChangesetResponseSchema.parse(await (await retryRuntime.app.request(
      '/api/his/v1/clinical-changesets/actions/edit',
      {
        method: 'POST',
        headers: cmdHeaders(retryDoc),
        body: JSON.stringify({
          input: {
            subjectKind: 'outpatient',
            subjectId: kaseRetry.caseId,
            expectedRev: 0,
            edits: [
              { groupKind: 'clinical-note', action: 'patch', operations: fullClinicalNoteEditOperations() },
              { groupKind: 'diagnosis-set', action: 'patch', operations: defaultDiagnosisEditOperations() },
              { groupKind: 'prescription-sheet', action: 'patch', operations: acetaminophenPrescriptionOperations },
            ],
          },
        }),
      },
    )).json()).data.changeset
    const { signRes: retryFirstSignRes } = await previewAndSign(retryRuntime, retryDoc, {
      subjectId: kaseRetry.caseId,
      expectedRev: retryEdit.rev,
      selectedGroupIds: retryEdit.groups.map(g => g.groupId),
    })
    expect(retryFirstSignRes.status).toBe(200)
    const retryFirstSign = signClinicalChangesetResponseSchema.parse(await retryFirstSignRes.json()).data
    const failedRxGroup = retryFirstSign.changeset.groups.find(g => g.groupKind === 'prescription-sheet')!
    expect(failedRxGroup.status).toBe('failed')
    expect(retryExtCalls).toBe(1)

    // 失败后在患者档案上新增对乙酰氨基酚确认过敏
    retryRuntime.fhir.create({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, {
      resourceType: 'AllergyIntolerance',
      id: `allergy-${randomUUID()}`,
      clinicalStatus: {
        coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }],
      },
      verificationStatus: {
        coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }],
      },
      category: ['medication'],
      code: {
        coding: [{ code: 'ACETAMINOPHEN', display: '对乙酰氨基酚片过敏' }],
        text: '对乙酰氨基酚片过敏',
      },
      patient: { reference: `Patient/${kaseRetry.patientId}` },
    })

    const unsafeRetryRes = await retryRuntime.app.request('/api/his/v1/clinical-changesets/actions/recover', {
      method: 'POST',
      headers: cmdHeaders(retryDoc),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: kaseRetry.caseId,
          groupId: failedRxGroup.groupId,
          action: 'retry-original-key',
          expectedGroupStatus: 'failed',
        },
      }),
    })
    expect(unsafeRetryRes.status).toBe(409)
    expect(apiErrorSchema.parse(await unsafeRetryRes.json()).error.code).toBe('MEDICATION_ALLERGY_CONFLICT')
    expect(retryExtCalls).toBe(1)
  })
})
