import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  directIntakeResponseSchema,
  registrationCatalogSchema,
  startVisitResponseSchema,
  triageResponseSchema,
  sessionContextSchema,
  type RoleCode,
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
import { CASE_SIMULATION_PORT } from '../../src/modules/case-simulation/ports.ts'
import { IDENTITY_PORT } from '../../src/modules/identity/ports.ts'
import { pciDataPackage } from '../../src/modules/inpatient/index.ts'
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
  readonly now?: () => Date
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
      ...(options.now === undefined ? {} : { now: options.now }),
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

export async function presetSmokeLogin(runtime: PresetSmokeRuntime, email: string, roleCode?: RoleCode) {
  const response = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PRESET_SMOKE_ORIGIN },
    body: JSON.stringify({ email, password: PRESET_SMOKE_PASSWORD }),
  })
  assert.equal(response.status, 200, await response.clone().text())
  const cookie = response.headers.get('set-cookie')!.split(';', 1)[0]!
  const contextResponse = await runtime.app.request('/api/auth/context', { headers: { cookie } })
  assert.equal(contextResponse.status, 200)
  let context = sessionContextSchema.parse(await contextResponse.json())
  if (roleCode !== undefined) {
    const role = context.availableRoles.find(candidate => candidate.code === roleCode)
    assert.ok(role, `合成账号缺少 ${roleCode} 岗位`)
    const selected = await runtime.app.request('/api/auth/context', {
      headers: { cookie, 'x-clinmesh-practitioner-role': role.id },
    })
    assert.equal(selected.status, 200, await selected.clone().text())
    context = sessionContextSchema.parse(await selected.json())
    assert.equal(context.actor.roleCode, roleCode)
  }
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

export async function presetSmokeDoctor(runtime: PresetSmokeRuntime, admin: PresetSmokeLogin, withAdministratorRole = false, seedCatalog = true) {
  if (runtime.worldMode === 'sandbox') return presetSmokeLogin(runtime, 'doctor@demo.clinmesh.local', 'outpatient-doctor')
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
  const doctor = await presetSmokeLogin(runtime, email, 'outpatient-doctor')
  const { workspaceId, epoch } = doctor.context.actor
  if (seedCatalog) runtime.resolvePort(HOSPITAL_CATALOG_REPOSITORY_PORT).seedEpochDiagnosisCatalog(workspaceId, epoch, [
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

function presetSmokeTypicalLoadEdits(): EditGroupInput[] {
  return presetSmokeEdits('prescription-sheet').map(edit => {
    if (edit.groupKind === 'diagnosis-set') return {
      ...edit, operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1',
        value: { catalogItemId: 'diagnosis-coronary-heart-disease', role: 'primary' } }],
    }
    if (edit.groupKind === 'investigation-batch') return {
      ...edit, operations: ['hospital-lab-pci-wbc', 'hospital-lab-pci-hemoglobin', 'hospital-lab-pci-creatinine'].map((catalogItemId, index) => ({
        kind: 'upsert-row', fieldPath: 'investigation.items', rowId: `lab-${index + 1}`,
        value: { catalogItemId, indicationCode: 'clinical-assessment' },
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

export async function presetSmokeTypicalDraft(runtime: PresetSmokeRuntime, admin: PresetSmokeLogin, doctor: PresetSmokeLogin) {
  const simulation = runtime.resolvePort(CASE_SIMULATION_PORT)
  const identity = runtime.resolvePort(IDENTITY_PORT)
  const adminContext = (await identity.resolveSessionContext(new Headers(admin.headers))).actor
  const source = simulation.preparePciCaseSource(adminContext, { expectedEpoch: adminContext.epoch }, randomUUID()).data.case
  const registrar = await presetSmokeLogin(runtime, 'registrar@demo.clinmesh.local')
  const registrarContext = (await identity.resolveSessionContext(new Headers(registrar.headers))).actor
  const catalogResponse = await runtime.app.request('/api/his/v1/catalogs/registration', { headers: registrar.headers })
  assert.equal(catalogResponse.status, 200, await catalogResponse.clone().text())
  const catalog = registrationCatalogSchema.parse(await catalogResponse.json())
  const generalDepartment = catalog.departments.find(item => item.id === 'department-general-medicine')
  const generalLocation = catalog.locations.find(item => item.id === 'location-outpatient')
  assert.ok(generalDepartment, 'Expected department-general-medicine in registration catalog')
  assert.ok(generalLocation, 'Expected location-outpatient in registration catalog')
  const started = simulation.startOutpatientVisit({
    caseId: source.caseId, context: registrarContext, idempotencyKey: randomUUID(),
    request: { activeBriefRevision: source.activeBriefRevision!, expectedCaseRevision: source.revision,
      departmentId: generalDepartment.id, locationId: generalLocation.id,
      visitDate: catalog.virtualDate, visitTypeId: catalog.visitTypes[0]!.id },
  }).data
  const nurse = await presetSmokeLogin(runtime, 'triage@demo.clinmesh.local')
  const triage = await nurse.post(`/api/his/v1/encounters/${started.encounterId}/actions/record-triage`, {
    expectedVersions: { [`Encounter/${started.encounterId}`]: '1', [`Task/${started.queueTaskId}`]: '1' },
    input: { acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 82, systolicMmHg: 138 },
      chiefComplaint: '活动后胸闷三个月', oxygenSaturationPct: 98, pulseBpm: 84, respirationBpm: 18, temperatureC: 36.6 },
  })
  assert.equal(triage.status, 200, await triage.clone().text())
  const triaged = triageResponseSchema.parse(await triage.json()).data
  const claim = await doctor.post(`/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`, {
    expectedVersions: { [`Encounter/${started.encounterId}`]: triaged.encounterVersion, [`Task/${triaged.doctorTaskId}`]: '1' }, input: {},
  })
  assert.equal(claim.status, 200, await claim.clone().text())
  startVisitResponseSchema.parse(await claim.json())
  const { workspaceId, epoch } = doctor.context.actor
  const laboratoryIds = new Set(['hospital-lab-pci-wbc', 'hospital-lab-pci-hemoglobin', 'hospital-lab-pci-creatinine'])
  runtime.resolvePort(HOSPITAL_CATALOG_REPOSITORY_PORT).seedEpochOutpatientCatalog(workspaceId, epoch,
    pciDataPackage.laboratories.filter(service => laboratoryIds.has(service.id)).map(service => [
      service.id, 'laboratory', service.referenceConcept.code, service.nameZh, service.nameZh, service.priceFen,
      JSON.stringify({ allowedIndicationCodes: service.allowedIndicationCodes, contraindicatedAllergyCodes: [],
        referenceConcept: { ...service.referenceConcept, laboratory: {
          category: 'chemistry', resultType: 'quantity', specimen: 'blood',
          unit: service.reportDefinition.results[0]!.unit,
          referenceRange: service.reportDefinition.results[0]!.referenceRange,
        } }, insuranceCoverage: { included: true, priorSelfPayBps: 1000 } }),
    ] as const),
  )
  return presetSmokeEdit(doctor, started.outpatientCaseId, 0, presetSmokeTypicalLoadEdits())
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
