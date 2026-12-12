import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  directIntakeResponseSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import {
  editClinicalChangesetResponseSchema,
  previewClinicalChangesetSignResponseSchema,
  signClinicalChangesetResponseSchema,
  type ClinicalChangesetView,
  type EditGroupInput,
} from '@clinmesh/contracts/clinical-proposal'
import { createStaffAccountResponseSchema, staffActivationCompleteResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { getAssemblyPresetDefinition, type AssemblyPresetId } from '@clinmesh/contracts/runtime-assembly'
import { getPresetDefaultEnabledModuleIds } from '../../src/kernel/index.ts'
import { HOSPITAL_CATALOG_REPOSITORY_PORT } from '../../src/modules/hospital-catalog/index.ts'
import { initializeLiveWorld } from '../../src/live-init.ts'
import { createClinMeshRuntime, type ExternalAdapterBinding } from '../../src/runtime.ts'
import type { SqlitePerformanceObserver } from '../../src/infrastructure/sqlite/performance-observer.ts'
import { FAST_TEST_PASSWORD_HASHER } from './test-runtime.ts'
import { structuredClinicalDocument } from './outpatient-workflow-http-helpers.ts'

export const PRESET_SMOKE_ORIGIN = 'http://localhost'
export const PRESET_SMOKE_PASSWORD = 'ClinMesh-W3-13-Synthetic-Password-Aa1!'

export async function createPresetSmokeRuntime(preset: AssemblyPresetId, options: {
  readonly includeOutpatient?: boolean
  readonly disableClinicalProposal?: boolean
  readonly externalPorts?: readonly ExternalAdapterBinding[]
  readonly performanceObserver?: SqlitePerformanceObserver
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-w3-13-'))
  const databasePath = join(directory, 'his.sqlite')
  const definition = getAssemblyPresetDefinition(preset)
  const adminEmail = definition.worldMode === 'live' ? 'admin@w313.example' : 'admin@demo.clinmesh.local'
  try {
    if (definition.worldMode === 'live') {
      await initializeLiveWorld({
        databasePath,
        adminEmail,
        adminDisplayName: '预设冒烟管理员',
        adminPassword: PRESET_SMOKE_PASSWORD,
        hospitalOrganizationId: 'org-w313',
        hospitalName: '合成专科医院',
        departments: [{ id: 'dept-w313', name: '全科门诊' }],
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
      })
    }
    const runtime = await createClinMeshRuntime({
      authBaseUrl: PRESET_SMOKE_ORIGIN,
      authSecret: 'w3-13-auth-secret-at-least-thirty-two-characters',
      cursorSecret: 'w3-13-cursor-secret-at-least-thirty-two-characters',
      databasePath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: directory, syncOnBoot: false },
      ...(definition.worldMode === 'sandbox' ? { demoPassword: PRESET_SMOKE_PASSWORD } : {}),
      migrationMode: definition.worldMode === 'live' ? 'verify' : 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [PRESET_SMOKE_ORIGIN],
      ...(options.performanceObserver === undefined ? {} : { performanceObserver: options.performanceObserver }),
      assembly: {
        preset,
        worldMode: definition.worldMode,
        capabilityScope: definition.capabilityScope,
        enabledModules: getPresetDefaultEnabledModuleIds({ preset, includeOutpatient: options.includeOutpatient })
          .filter(id => !options.disableClinicalProposal || id !== 'clinical-proposal'),
        ...(options.externalPorts === undefined ? {} : { externalPorts: options.externalPorts }),
      },
    })
    return {
      runtime,
      adminEmail,
      async close() {
        await runtime.close()
        await rm(directory, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

export type PresetSmokeRuntime = Awaited<ReturnType<typeof createPresetSmokeRuntime>>['runtime']

export async function presetSmokeLogin(runtime: PresetSmokeRuntime, email: string) {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PRESET_SMOKE_ORIGIN },
    body: JSON.stringify({ email, password: PRESET_SMOKE_PASSWORD }),
  })
  assert.equal(response.status, 200, await response.clone().text())
  const cookie = response.headers.get('set-cookie')!.split(';', 1)[0]!
  const contextResponse = await runtime.app.request('/api/auth/context', { headers: { cookie } })
  assert.equal(contextResponse.status, 200)
  const context = sessionContextSchema.parse(await contextResponse.json())
  const headers = {
    cookie,
    origin: PRESET_SMOKE_ORIGIN,
    'content-type': 'application/json',
    'x-clinmesh-practitioner-role': context.actor.practitionerRoleId!,
  }
  return {
    cookie,
    context,
    headers,
    post: (path: string, body: unknown) => runtime.app.request(path, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify(body),
    }),
  }
}

export type PresetSmokeLogin = Awaited<ReturnType<typeof presetSmokeLogin>>

export async function presetSmokeDoctor(runtime: PresetSmokeRuntime, admin: PresetSmokeLogin, withAdministratorRole = false) {
  if (runtime.worldMode === 'sandbox') return presetSmokeLogin(runtime, 'doctor@demo.clinmesh.local')
  const email = `doctor-${randomUUID()}@w313.example`
  const response = await admin.post('/api/his/v1/identity/staff-accounts', { input: {
    email,
    displayName: '合成门诊医生',
    roleAssignments: [
      { roleCode: 'outpatient-doctor', departmentId: 'dept-w313' },
      ...(withAdministratorRole ? [{ roleCode: 'administrator', departmentId: 'org-w313' }] : []),
    ],
  } })
  assert.equal(response.status, 200, await response.clone().text())
  const created = createStaffAccountResponseSchema.parse(await response.json()).data
  const activation = await runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PRESET_SMOKE_ORIGIN },
    body: JSON.stringify({ activationCode: created.activationCode, password: PRESET_SMOKE_PASSWORD }),
  })
  assert.equal(activation.status, 200, await activation.clone().text())
  staffActivationCompleteResponseSchema.parse(await activation.json())
  const doctor = await presetSmokeLogin(runtime, email)
  const { workspaceId, epoch } = doctor.context.actor
  runtime.resolvePort(HOSPITAL_CATALOG_REPOSITORY_PORT).seedEpochDiagnosisCatalog(workspaceId, epoch, [
    ['diagnosis-influenza', 'http://hl7.org/fhir/sid/icd-10', 'J10.1', '流感伴呼吸道表现', 'Influenza'],
  ])
  return doctor
}

export async function presetSmokeCase(runtime: PresetSmokeRuntime, doctor: PresetSmokeLogin) {
  const patient = runtime.fhir.forModule('outpatient').create(doctor.context.actor, {
    resourceType: 'Patient',
    id: randomUUID(),
    active: true,
    name: [{ text: '预设冒烟合成患者' }],
    gender: 'male',
    birthDate: '1988-06-15',
  })
  const response = await doctor.post('/api/his/v1/outpatient/cases/actions/direct-intake', {
    expectedVersions: { [`Patient/${patient.id}`]: patient.meta!.versionId! },
    input: {
      patientId: patient.id,
      departmentId: runtime.worldMode === 'live' ? 'dept-w313' : 'department-general-medicine',
      locationId: doctor.context.actor.locationId!,
      initialStatus: 'first-visit',
    },
  })
  assert.equal(response.status, 200, await response.clone().text())
  return directIntakeResponseSchema.parse(await response.json()).data
}

export function presetSmokeEdits(medication: 'prescription-sheet' | 'medication-conclusion'): EditGroupInput[] {
  const fields = {
    chiefComplaint: structuredClinicalDocument.chiefComplaint,
    presentIllness: structuredClinicalDocument.historyOfPresentIllness,
    pastHistory: '既往体健。',
    allergyHistory: '否认药物过敏史。',
    familyHistory: '否认家族遗传病史。',
    physicalExamination: structuredClinicalDocument.physicalExamination,
    assessment: structuredClinicalDocument.assessment,
    disposition: structuredClinicalDocument.disposition,
    followUp: structuredClinicalDocument.followUp,
  }
  return [
    { groupKind: 'clinical-note', action: 'patch', operations: Object.entries(fields).map(([key, value]) => ({
      kind: 'set', fieldPath: `clinicalNote.${key}`, value,
    })) },
    { groupKind: 'diagnosis-set', action: 'patch', operations: [{
      kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1',
      value: { catalogItemId: 'diagnosis-influenza', role: 'primary' },
    }] },
    { groupKind: 'investigation-batch', investigationKind: 'laboratory', action: 'patch', operations: [{
      kind: 'upsert-row', fieldPath: 'investigation.items', rowId: 'lab-1',
      value: { catalogItemId: 'lab-cbc', indicationCode: 'fever' },
    }] },
    medication === 'prescription-sheet'
      ? { groupKind: medication, action: 'patch', operations: [{
          kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1',
          value: { catalogItemId: 'medication-acetaminophen', doseText: '0.5 g', frequencyCode: 'PRN', routeCode: 'PO', quantity: 6, courseDays: 3 },
        }] }
      : { groupKind: medication, action: 'patch', operations: [
          { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
          { kind: 'set', fieldPath: 'medicationConclusion.reason', value: '症状轻微，观察随访' },
        ] },
  ]
}

export function presetSmokeTypicalLoadEdits(): EditGroupInput[] {
  return presetSmokeEdits('prescription-sheet').map(edit => {
    if (edit.groupKind === 'diagnosis-set') return {
      ...edit, operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1',
        value: { catalogItemId: 'diagnosis-coronary-heart-disease', role: 'primary' } }],
    }
    if (edit.groupKind === 'investigation-batch') return {
      ...edit, operations: ['lab-cbc', 'lab-crp', 'lab-creatinine'].map((catalogItemId, index) => ({
        kind: 'upsert-row', fieldPath: 'investigation.items', rowId: `lab-${index + 1}`,
        value: { catalogItemId, indicationCode: catalogItemId === 'lab-creatinine' ? 'clinical-assessment' : 'fever' },
      })),
    }
    if (edit.groupKind === 'prescription-sheet') return {
      ...edit, operations: [
        { catalogItemId: 'medication-pci-aspirin', doseText: '100 mg', frequencyCode: 'QD', quantity: 30 },
        { catalogItemId: 'medication-pci-clopidogrel', doseText: '75 mg', frequencyCode: 'QD', quantity: 30 },
        { catalogItemId: 'medication-pci-atorvastatin', doseText: '20 mg', frequencyCode: 'QN', quantity: 60 },
      ].map((item, index) => ({ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: `rx-${index + 1}`,
        value: { ...item, routeCode: 'PO', courseDays: 30 } })),
    }
    return edit
  })
}

export async function presetSmokeEdit(doctor: PresetSmokeLogin, subjectId: string, expectedRev: number, edits: EditGroupInput[]) {
  const response = await doctor.post('/api/his/v1/clinical-changesets/actions/edit', { input: {
    subjectKind: 'outpatient', subjectId, expectedRev, edits,
  } })
  assert.equal(response.status, 200, await response.clone().text())
  return editClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
}

export async function presetSmokePreview(doctor: PresetSmokeLogin, changeset: ClinicalChangesetView) {
  const input = {
    subjectKind: 'outpatient', subjectId: changeset.subjectId, expectedRev: changeset.rev,
    selectedGroupIds: changeset.groups.filter(group => group.status === 'draft').map(group => group.groupId),
  }
  const response = await doctor.post('/api/his/v1/clinical-changesets/actions/preview-sign', { input })
  assert.equal(response.status, 200, await response.clone().text())
  return previewClinicalChangesetSignResponseSchema.parse(await response.json())
}

export async function presetSmokeSign(doctor: PresetSmokeLogin, changeset: ClinicalChangesetView) {
  const preview = await presetSmokePreview(doctor, changeset)
  assert.equal(preview.canSign, true, JSON.stringify(preview.groups))
  const response = await doctor.post('/api/his/v1/clinical-changesets/actions/sign', { input: {
    subjectKind: 'outpatient', subjectId: changeset.subjectId, expectedRev: preview.rev,
    selectedGroupIds: preview.selectedGroupIds, previewDigest: preview.payloadDigest,
  } })
  assert.equal(response.status, 200, await response.clone().text())
  return signClinicalChangesetResponseSchema.parse(await response.json()).data
}
