import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentCapabilityGrantSchema,
  agentClientSchema,
} from '@clinmesh/contracts/agent'
import {
  listCareTeamAssignmentsResponseSchema,
  transferCareTeamResponseSchema,
} from '@clinmesh/contracts/care-team'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { fhirBundleSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  PRACTITIONER_ROLE_HEADER,
  apiErrorSchema,
  billingQueueSchema,
  confirmNoMedicationResponseSchema,
  correctLaboratoryReportResponseSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  doctorCompletedCaseListSchema,
  doctorQueueSchema,
  directIntakeResponseSchema,
  encounterCompletionResponseSchema,
  patientSearchSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  prescriptionDraftResponseSchema,
  registrationQueueSchema,
  registrationResponseSchema,
  sessionContextSchema,
  startVisitResponseSchema,
  triageQueueSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  inpatientCommandResponseSchema,
  inpatientDetailSchema,
  inpatientListSchema,
  inpatientReferralListSchema,
} from '@clinmesh/contracts/inpatient'
import { inpatientTransferResponseSchema } from '@clinmesh/contracts/inpatient-transfer'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  FhirRepository,
  buildEncounterToOutpatientSubjectSqlPredicate,
  type ActorContext,
} from '../src/kernel/index.ts'
import { ACCESS_JUDGMENT_PORT } from '../src/modules/identity/index.ts'
import { DRG_CN_PORT } from '../src/modules/drg-cn/index.ts'
import { InpatientAdmissionRepository } from '../src/modules/inpatient/infra/inpatient-admission-repository.ts'
import { OutpatientCaseRepository } from '../src/modules/outpatient/infra/outpatient-case-repository.ts'
import { createFollowupNurseAccountFixture } from './fixtures/followup-nurse.ts'
import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  createCompletionReadyConsultation,
  createOutpatientWorkflowHarness,
  signIn,
  type TestRuntime,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createClinMeshRuntimeWithTestRoleClient } from './fixtures/request-role.ts'
import {
  FAST_TEST_PASSWORD_HASHER,
  createTestClinMeshRuntime as createClinMeshRuntime,
} from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const ALL_MODULES = [
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'diagnostics',
  'pharmacy',
  'billing',
  'drg-cn',
  'outpatient',
  'inpatient',
  'case-simulation',
  'agent-runtime',
  'voice',
  'fhir-interop',
] as const

const FULL_HOSPITAL_WITHOUT = (excluded: readonly string[]) =>
  ALL_MODULES.filter(moduleId => !excluded.includes(moduleId))

function addHoursIso(iso: string, hours: number): string {
  return new Date(Date.parse(iso) + hours * 60 * 60 * 1000).toISOString()
}

async function advanceVirtualTime(
  runtime: Pick<TestRuntime, 'app'>,
  adminCookie: string,
  targetVirtualTime: string,
): Promise<string> {
  const current = z.object({
    scenarioRunId: z.string(),
    virtualTime: z.string(),
  }).parse(
    await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: adminCookie },
    })).json(),
  )
  const response = await runtime.app.request(
    `/api/sim/v1/scenario-runs/${current.scenarioRunId}/actions/advance-time`,
    {
      method: 'POST',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({
        input: {
          expectedVirtualTime: current.virtualTime,
          targetVirtualTime,
        },
      }),
    },
  )
  expect(response.status, await response.clone().text()).toBe(200)
  return targetVirtualTime
}

async function ensureDepartmentOrganization(
  runtime: TestRuntime,
  departmentId: string,
  name: string,
): Promise<void> {
  const repoCtx = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
  if (!runtime.fhir.exists(repoCtx, 'Organization', departmentId)) {
    runtime.fhir.create(repoCtx, {
      resourceType: 'Organization',
      id: departmentId,
      active: true,
      name,
      partOf: { reference: 'Organization/organization-clinmesh' },
    })
  }
}

async function createActivatedOutpatientDoctor(input: {
  readonly runtime: TestRuntime
  readonly adminCookie: string
  readonly departmentId: string
  readonly displayName: string
  readonly email: string
  readonly password: string
}) {
  const createRes = await input.runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: commandHeaders(input.adminCookie),
    body: JSON.stringify({
      input: {
        displayName: input.displayName,
        email: input.email,
        roleAssignments: [{
          roleCode: 'outpatient-doctor',
          departmentId: input.departmentId,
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
      password: input.password,
    }),
  })
  expect(activateRes.status, await activateRes.clone().text()).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())

  const cookie = await signIn(input.runtime, input.email, input.password)
  const practitionerRoleId = created.roles[0]!.practitionerRoleId
  return {
    actorId: created.actorId,
    cookie,
    practitionerRoleId,
    userId: created.userId,
  }
}

async function registerAndTriagePatient(input: {
  readonly runtime: TestRuntime
  readonly registrarCookie: string
  readonly triageCookie: string
  readonly patientId: string
  readonly patientVersion: string
  readonly visitDate?: string | undefined
  readonly chiefComplaint?: string | undefined
}) {
  const regRes = await input.runtime.app.request('/api/his/v1/registrations/actions/register', {
    method: 'POST',
    headers: commandHeaders(input.registrarCookie),
    body: JSON.stringify({
      expectedVersions: { [`Patient/${input.patientId}`]: input.patientVersion },
      input: {
        departmentId: 'department-general-medicine',
        locationId: 'location-outpatient',
        patientId: input.patientId,
        visitDate: input.visitDate ?? '2026-08-24',
        visitTypeId: 'visit-general',
      },
    }),
  })
  expect(regRes.status, await regRes.clone().text()).toBe(200)
  const registration = registrationResponseSchema.parse(await regRes.json()).data

  const triageRes = await input.runtime.app.request(
    `/api/his/v1/encounters/${registration.encounterId}/actions/record-triage`,
    {
      method: 'POST',
      headers: commandHeaders(input.triageCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${registration.encounterId}`]: '1',
          [`Task/${registration.queueTaskId}`]: '1',
        },
        input: {
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 78, systolicMmHg: 120 },
          chiefComplaint: input.chiefComplaint ?? '间断咳嗽 2 天',
          oxygenSaturationPct: 98,
          pulseBpm: 82,
          respirationBpm: 18,
          temperatureC: 37.2,
        },
      }),
    },
  )
  expect(triageRes.status, await triageRes.clone().text()).toBe(200)
  const triage = triageResponseSchema.parse(await triageRes.json()).data
  const caseRow = z.object({ case_id: z.string() }).parse(
    input.runtime.database.driver.prepare(
      'SELECT case_id FROM outpatient_case WHERE encounter_id = ?',
    ).get(registration.encounterId),
  )
  return { caseId: caseRow.case_id, registration, triage }
}

async function createPatientWithAddress(input: {
  readonly runtime: TestRuntime
  readonly registrarCookie: string
  readonly name: string
  readonly identifier: string
  readonly address?: string | undefined
}) {
  const res = await input.runtime.app.request('/api/his/v1/patients', {
    method: 'POST',
    headers: commandHeaders(input.registrarCookie),
    body: JSON.stringify({
      expectedVersions: {},
      input: {
        ...(input.address === undefined ? {} : { address: input.address }),
        birthDate: '1986-05-12',
        gender: 'female',
        identifier: input.identifier,
        name: input.name,
      },
    }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  return createPatientResponseSchema.parse(await res.json()).data.patient
}

async function claimVisit(input: {
  readonly runtime: TestRuntime
  readonly doctorCookie: string
  readonly encounterId: string
  readonly encounterVersion: string
  readonly doctorTaskId: string
}) {
  const res = await input.runtime.app.request(
    `/api/his/v1/encounters/${input.encounterId}/actions/start-first-visit`,
    {
      method: 'POST',
      headers: commandHeaders(input.doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${input.encounterId}`]: input.encounterVersion,
          [`Task/${input.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    },
  )
  expect(res.status, await res.clone().text()).toBe(200)
  return startVisitResponseSchema.parse(await res.json()).data
}

async function completeOutpatientVisit(input: {
  readonly runtime: TestRuntime
  readonly doctorCookie: string
  readonly caseId: string
  readonly encounterId: string
  readonly encounterVersion: string
}) {
  input.runtime.database.driver.prepare(`
    INSERT OR IGNORE INTO consultation (workspace_id, epoch, case_id, version)
    VALUES ('workspace-demo', 'epoch-1', ?, 1)
  `).run(input.caseId)
  const prereq = await satisfyOutpatientOrderPrerequisites(
    input.runtime,
    input.doctorCookie,
    input.caseId,
  )
  const noMedRes = await input.runtime.app.request(
    `/api/his/v1/encounters/${input.encounterId}/medication-conclusion/actions/confirm-no-medication`,
    {
      method: 'POST',
      headers: commandHeaders(input.doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${input.encounterId}`]: prereq.encounterVersion },
        input: { expectedDraftVersion: 0 },
      }),
    },
  )
  expect(noMedRes.status, await noMedRes.clone().text()).toBe(200)
  confirmNoMedicationResponseSchema.parse(await noMedRes.json())

  const completeRes = await input.runtime.app.request(
    `/api/his/v1/encounters/${input.encounterId}/actions/complete`,
    {
      method: 'POST',
      headers: commandHeaders(input.doctorCookie),
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${input.encounterId}`]: prereq.encounterVersion },
        input: {},
      }),
    },
  )
  expect(completeRes.status, await completeRes.clone().text()).toBe(200)
  return {
    completion: encounterCompletionResponseSchema.parse(await completeRes.json()).data,
    compositionId: prereq.compositionId,
  }
}

describe('访问裁决端口、任务贡献槽、SQL 列表下推与 FHIR 同范围裁决', () => {
  const { cleanup, runtimes, temporaryDirectories } = createOutpatientWorkflowHarness()
  const extraCleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (extraCleanups.length > 0) {
      await extraCleanups.pop()!()
    }
    await cleanup()
  })

  async function setupRuntime(prefix: string) {
    const directory = await mkdtemp(join(tmpdir(), prefix))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: 'test-access-control-auth-secret-32-chars!',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-access-control-cursor-secret-32-chars!',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply',
      patientPersonaModel: 'fake-persona-model',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [ORIGIN],
    })
    runtimes.push(runtime)
    return { directory, password, runtime }
  }

  it('跨医生门诊隔离（队列／检索／已完诊总数与明细、业务 403、FHIR 404）及同患者两次不同医生门诊互不越权', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-cross-doctor-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科医学科')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-general-medicine',
      displayName: '李隔离门诊医生',
      email: 'doctor-b-isolation@test.clinmesh.local',
      password,
    })

    const patientA = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '隔离患者甲',
      identifier: `ISO-A-${randomUUID().slice(0, 8)}`,
      address: '北京市海淀区院内路 1 号',
    })
    const patientB = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '隔离患者乙',
      identifier: `ISO-B-${randomUUID().slice(0, 8)}`,
      address: '北京市海淀区院内路 2 号',
    })

    const visitA = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: patientA.id,
      patientVersion: patientA.versionId,
    })
    const visitB = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: patientB.id,
      patientVersion: patientB.versionId,
    })

    const claimedA = await claimVisit({
      runtime,
      doctorCookie: doctorACookie,
      encounterId: visitA.registration.encounterId,
      encounterVersion: visitA.triage.encounterVersion,
      doctorTaskId: visitA.triage.doctorTaskId,
    })
    const claimedB = await claimVisit({
      runtime,
      doctorCookie: doctorB.cookie,
      encounterId: visitB.registration.encounterId,
      encounterVersion: visitB.triage.encounterVersion,
      doctorTaskId: visitB.triage.doctorTaskId,
    })

    // 1. 候诊／接诊队列与患者检索：各自仅见本人病例，total 不包含他人已接诊患者
    const queueA = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
        headers: { cookie: doctorACookie },
      })).json(),
    )
    expect(queueA.total).toBe(1)
    expect(queueA.items.map(item => item.caseId)).toEqual([visitA.caseId])

    const queueB = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
        headers: { cookie: doctorB.cookie },
      })).json(),
    )
    expect(queueB.total).toBe(1)
    expect(queueB.items.map(item => item.caseId)).toEqual([visitB.caseId])

    const searchA = patientSearchSchema.parse(
      await (await runtime.app.request('/api/his/v1/patients?query=隔离&page=1&pageSize=20', {
        headers: { cookie: doctorACookie },
      })).json(),
    )
    expect(searchA.total).toBe(1)
    expect(searchA.items.map(item => item.id)).toEqual([patientA.id])

    const searchB = patientSearchSchema.parse(
      await (await runtime.app.request('/api/his/v1/patients?query=隔离&page=1&pageSize=20', {
        headers: { cookie: doctorB.cookie },
      })).json(),
    )
    expect(searchB.total).toBe(1)
    expect(searchB.items.map(item => item.id)).toEqual([patientB.id])

    // 2. FHIR Patient / Encounter 检索总数与明细均排除他人患者
    const fhirPatientsB = fhirBundleSchema.parse(
      await (await runtime.app.request('/fhir/R5/Patient?_total=accurate', {
        headers: { cookie: doctorB.cookie },
      })).json(),
    )
    expect(fhirPatientsB.total).toBe(1)
    expect(fhirPatientsB.entry?.map(e => e.resource.id)).toEqual([patientB.id])

    const fhirEncountersB = fhirBundleSchema.parse(
      await (await runtime.app.request('/fhir/R5/Encounter?_total=accurate', {
        headers: { cookie: doctorB.cookie },
      })).json(),
    )
    expect(fhirEncountersB.total).toBe(1)
    expect(fhirEncountersB.entry?.map(e => e.resource.id)).toEqual([visitB.registration.encounterId])

    // 3. 越权直接访问：业务接口统一 403 ROLE_NOT_ALLOWED，FHIR read / vread / _history 统一 404
    const forbiddenCaseRead = await runtime.app.request(
      `/api/his/v1/doctor/cases/${visitA.caseId}`,
      { headers: { cookie: doctorB.cookie } },
    )
    expect(forbiddenCaseRead.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenCaseRead.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    const forbiddenLedger = await runtime.app.request(
      `/api/his/v1/patients/${patientA.id}/clinical-fact-ledger`,
      { headers: { cookie: doctorB.cookie } },
    )
    expect(forbiddenLedger.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenLedger.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    const forbiddenCareTeam = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${visitA.caseId}`,
      { headers: { cookie: doctorB.cookie } },
    )
    expect(forbiddenCareTeam.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenCareTeam.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    const forbiddenWrite = await runtime.app.request(
      `/api/his/v1/encounters/${visitA.registration.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(doctorB.cookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${visitA.registration.encounterId}`]: claimedA.encounterVersion },
          input: {},
        }),
      },
    )
    expect(forbiddenWrite.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenWrite.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    for (const path of [
      `/fhir/R5/Patient/${patientA.id}`,
      `/fhir/R5/Patient/${patientA.id}/_history/1`,
      `/fhir/R5/Patient/${patientA.id}/_history`,
      `/fhir/R5/Encounter/${visitA.registration.encounterId}`,
      `/fhir/R5/Observation/${visitA.triage.observationId}`,
    ]) {
      const res = await runtime.app.request(path, { headers: { cookie: doctorB.cookie } })
      expect(res.status, `Expected 404 for ${path}`).toBe(404)
    }

    // 4. 医生 A 完诊患者 A 的第 1 次门诊；患者 A 第 2 次门诊由医生 B 接诊 -> 两次门诊读写与 FHIR 互不越权
    await completeOutpatientVisit({
      runtime,
      doctorCookie: doctorACookie,
      caseId: visitA.caseId,
      encounterId: visitA.registration.encounterId,
      encounterVersion: claimedA.encounterVersion,
    })

    const completedA = doctorCompletedCaseListSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/completed-cases?page=1&pageSize=20', {
        headers: { cookie: doctorACookie },
      })).json(),
    )
    expect(completedA.total).toBe(1)
    expect(completedA.items.map(item => item.caseId)).toEqual([visitA.caseId])

    const completedB = doctorCompletedCaseListSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/completed-cases?page=1&pageSize=20', {
        headers: { cookie: doctorB.cookie },
      })).json(),
    )
    expect(completedB.total).toBe(0)
    expect(completedB.items).toEqual([])

    const visitA2 = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: patientA.id,
      patientVersion: patientA.versionId,
      chiefComplaint: '复诊随访评估',
    })
    const claimedA2 = await claimVisit({
      runtime,
      doctorCookie: doctorB.cookie,
      encounterId: visitA2.registration.encounterId,
      encounterVersion: visitA2.triage.encounterVersion,
      doctorTaskId: visitA2.triage.doctorTaskId,
    })

    // 医生 A 不可读/写医生 B 负责的第 2 次门诊，FHIR 仅能读第 1 次 Encounter
    expect((await runtime.app.request(
      `/api/his/v1/doctor/cases/${visitA2.caseId}`,
      { headers: { cookie: doctorACookie } },
    )).status).toBe(403)
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${visitA2.registration.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(doctorACookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${visitA2.registration.encounterId}`]: claimedA2.encounterVersion },
          input: {},
        }),
      },
    )).status).toBe(403)
    expect((await runtime.app.request(
      `/fhir/R5/Encounter/${visitA.registration.encounterId}`,
      { headers: { cookie: doctorACookie } },
    )).status).toBe(200)
    expect((await runtime.app.request(
      `/fhir/R5/Encounter/${visitA2.registration.encounterId}`,
      { headers: { cookie: doctorACookie } },
    )).status).toBe(404)

    // 医生 B 可读/写第 2 次门诊，不可读/写第 1 次门诊，FHIR 仅能读第 2 次 Encounter（及本人病例 B）
    expect((await runtime.app.request(
      `/api/his/v1/doctor/cases/${visitA2.caseId}`,
      { headers: { cookie: doctorB.cookie } },
    )).status).toBe(200)
    expect((await runtime.app.request(
      `/api/his/v1/doctor/completed-cases/${visitA.caseId}`,
      { headers: { cookie: doctorB.cookie } },
    )).status).toBe(403)
    expect((await runtime.app.request(
      `/fhir/R5/Encounter/${visitA.registration.encounterId}`,
      { headers: { cookie: doctorB.cookie } },
    )).status).toBe(404)
    expect((await runtime.app.request(
      `/fhir/R5/Encounter/${visitA2.registration.encounterId}`,
      { headers: { cookie: doctorB.cookie } },
    )).status).toBe(200)
    // 医生 B 对自身病例 B 保持正常访问
    expect(claimedB.encounterVersion).toBeTruthy()
  })

  it('门诊转交与住院转科 72 小时业务时钟交班只读期（可读不可写、超时拒绝）及待接收转科目标病区放行', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-handoff-72h-')
    await addSecondaryInpatientWard(runtime)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)
    const wardNurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', password)

    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科医学科')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-general-medicine',
      displayName: '孙接力医生',
      email: 'doctor-b-handoff@test.clinmesh.local',
      password,
    })

    // A. 门诊转交 72 小时业务时钟只读窗口
    const opPatient = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '周交班门诊患者',
      identifier: `HO-OP-${randomUUID().slice(0, 8)}`,
    })
    const opVisit = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: opPatient.id,
      patientVersion: opPatient.versionId,
    })
    const claimed = await claimVisit({
      runtime,
      doctorCookie: doctorACookie,
      encounterId: opVisit.registration.encounterId,
      encounterVersion: opVisit.triage.encounterVersion,
      doctorTaskId: opVisit.triage.doctorTaskId,
    })
    const careTeamBefore = listCareTeamAssignmentsResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${opVisit.caseId}`,
        { headers: { cookie: doctorACookie } },
      )).json(),
    )
    const activeAttending = careTeamBefore.assignments.find(
      item => item.teamRole === 'outpatient-attending' && item.status === 'active',
    )!
    const transferRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorACookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: opVisit.caseId,
          expectedAssignmentId: activeAttending.assignmentId,
          targetPractitionerRoleId: doctorB.practitionerRoleId,
          reason: '交班给同科室接力医生',
        },
      }),
    })
    expect(transferRes.status).toBe(200)
    const transferred = transferCareTeamResponseSchema.parse(await transferRes.json()).data
    const opReadonlyUntil = transferred.previousAssignment.readonlyUntil!

    // B. 住院转科：待接收期间目标病区可读并接收，完成后原病区 72 小时只读
    const ipPatient = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '吴转科住院患者',
      identifier: `HO-IP-${randomUUID().slice(0, 8)}`,
    })
    const admRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        input: {
          admissionRoute: 'direct',
          depositFen: 100_000,
          expectedEpoch: 'epoch-1',
          patientId: ipPatient.id,
          patientVersion: ipPatient.versionId,
          wardId: 'ward-general',
        },
      }),
    })
    expect(admRes.status).toBe(200)
    const admission = inpatientCommandResponseSchema.parse(await admRes.json()).data.admission
    const admPath = `/api/his/v1/inpatient/admissions/${admission.id}`

    const admitRes = await runtime.app.request(`${admPath}/receive`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: { bedId: 'bed-general-1', encounterVersion: admission.versionId },
      }),
    })
    expect(admitRes.status).toBe(200)
    const admittedVersion = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission.versionId

    // 转科发起前，目标病区（ward-surgery）不可读该患者
    const surgeryNurseHeaders = {
      cookie: wardNurseCookie,
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-ward-nurse-surgery',
    }
    expect((await runtime.app.request(admPath, { headers: surgeryNurseHeaders })).status).toBe(403)

    const reqTransferRes = await runtime.app.request(`${admPath}/transfers/request`, {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: admittedVersion,
          reason: '需外科进一步治疗',
          targetWardId: 'ward-surgery',
        },
      }),
    })
    expect(reqTransferRes.status).toBe(200)
    const transferObj = inpatientTransferResponseSchema.parse(await reqTransferRes.json()).data.transfers[0]!

    const handoverRes = await runtime.app.request(`${admPath}/transfers/handover`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          encounterVersion: admittedVersion,
          expectedTransferVersion: transferObj.version,
          transferId: transferObj.id,
        },
      }),
    })
    expect(handoverRes.status).toBe(200)

    // 待接收状态：目标病区护士可读详情并在列表可见，且可执行接收
    const incomingRead = await runtime.app.request(admPath, { headers: surgeryNurseHeaders })
    expect(incomingRead.status).toBe(200)
    const incomingList = inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', {
        headers: surgeryNurseHeaders,
      })).json(),
    )
    expect(incomingList.items.map(item => item.id)).toContain(admission.id)

    const receiveRes = await runtime.app.request(`${admPath}/transfers/receive`, {
      method: 'POST',
      headers: {
        ...commandHeaders(wardNurseCookie),
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-ward-nurse-surgery',
      },
      body: JSON.stringify({
        input: {
          bedId: 'bed-surgery-1',
          encounterVersion: admittedVersion,
          expectedTransferVersion: transferObj.version + 1,
          transferId: transferObj.id,
        },
      }),
    })
    expect(receiveRes.status, await receiveRes.clone().text()).toBe(200)

    // 71 小时内（仍在 72 小时业务时钟交班只读期内）：原门诊医生与原病区医生均只读不可写
    await advanceVirtualTime(runtime, adminCookie, addHoursIso(opReadonlyUntil, -1))

    const opOldRead = await runtime.app.request(
      `/api/his/v1/doctor/cases/${opVisit.caseId}`,
      { headers: { cookie: doctorACookie } },
    )
    expect(opOldRead.status).toBe(200)
    expect(doctorCaseDetailSchema.parse(await opOldRead.json()).careTeamAccess).toEqual({
      canClaim: false,
      canWrite: false,
      handoffReadonly: true,
      readonlyUntil: opReadonlyUntil,
    })
    expect((await runtime.app.request(
      `/api/his/v1/encounters/${opVisit.registration.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(doctorACookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${opVisit.registration.encounterId}`]: claimed.encounterVersion },
          input: {},
        }),
      },
    )).status).toBe(403)
    // 门诊交班只读期内调用 recommendations/confirm（即便是过期 expectedVersions）也必须返回 403 ROLE_NOT_ALLOWED 而非 409
    const opHandoffConfirmRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${opVisit.caseId}/recommendations/diagnosis/actions/confirm`,
      {
        method: 'POST',
        headers: commandHeaders(doctorACookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${opVisit.registration.encounterId}`]: '999' },
          input: {
            expectedDraftVersion: 0,
            selections: [{
              catalogItemId: 'diag-j06',
              kind: 'diagnosis',
              role: 'primary',
              source: 'manual',
            }],
          },
        }),
      },
    )
    expect(opHandoffConfirmRes.status, await opHandoffConfirmRes.clone().text()).toBe(403)
    expect(apiErrorSchema.parse(await opHandoffConfirmRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    expect((await runtime.app.request(
      `/fhir/R5/Encounter/${opVisit.registration.encounterId}`,
      { headers: { cookie: doctorACookie } },
    )).status).toBe(200)

    const ipOldRead = await runtime.app.request(admPath, {
      headers: { cookie: inpatientDoctorCookie },
    })
    expect(ipOldRead.status).toBe(200)
    const ipOldDetail = inpatientDetailSchema.parse(await ipOldRead.json())
    expect(ipOldDetail.admission.careTeamAccess).toMatchObject({
      canWrite: false,
      handoffReadonly: true,
    })
    expect(ipOldDetail.admission.careTeamAccess?.readonlyUntil).toBeTruthy()
    expect((await runtime.app.request(`${admPath}/record/submit`, {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie),
      body: JSON.stringify({
        input: {
          expectedRevision: 0,
          expectedSourcesHash: '0'.repeat(64),
          mainProcedureExecutionId: null,
        },
      }),
    })).status).toBe(403)

    // 住院交班只读期内所有写命令（含过期版本号）均须被 authorize 拦截返回 403 ROLE_NOT_ALLOWED
    const handoffWriteAttempts: Array<[string, Record<string, unknown>]> = [
      [`${admPath}/discharge/issue`, { input: { encounterVersion: '999', reason: '交班只读越权开出院医嘱' } }],
      [`${admPath}/clinical-prompts/prompt-nonexistent/dismiss`, {
        input: { note: '交班只读期越权忽略临床提示卡', reasonCode: 'clinical-judgement' },
      }],
      [`${admPath}/drg/review/todos/act`, {
        input: {
          action: 'dismiss',
          expectedFingerprint: '0'.repeat(64),
          expectedTodoVersion: 1,
          note: '交班只读期越权关闭待办',
          todoId: 'todo-nonexistent',
        },
      }],
      [`${admPath}/drg/review/handoff`, { input: { expectedVersion: 0, note: '交班只读期越权交接核查' } }],
      [`${admPath}/material-reservations`, {
        input: {
          catalogVersion: 1,
          encounterVersion: '999',
          materialId: 'mat-nonexistent',
          quantity: 1,
          reason: '交班只读期越权创建耗材预留',
        },
      }],
      [`${admPath}/material-reservations/res-nonexistent/release`, {
        input: { encounterVersion: '999', reason: '交班只读期越权释放耗材预留' },
      }],
    ]
    for (const [path, body] of handoffWriteAttempts) {
      const res = await runtime.app.request(path, {
        method: 'POST',
        headers: commandHeaders(inpatientDoctorCookie),
        body: JSON.stringify(body),
      })
      expect(res.status, `Expected 403 for ${path}: ${await res.clone().text()}`).toBe(403)
      expect(apiErrorSchema.parse(await res.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }
    const inpatientDoctorActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: inpatientDoctorCookie }),
    )).actor
    const drgCnPort = runtime.moduleHost.ports.resolve(DRG_CN_PORT)
    expect(() => drgCnPort.startFollowup(inpatientDoctorActor, {
      admissionId: admission.id,
      encounterVersion: '999',
      expectedTaskVersion: 0,
    }, randomUUID())).toThrow(/无权修改|ROLE_NOT_ALLOWED/)
    expect(() => drgCnPort.stopFollowup(inpatientDoctorActor, {
      admissionId: admission.id,
      encounterVersion: '999',
      expectedTaskVersion: 1,
      reason: '交班只读期越权停止跟进',
    }, randomUUID())).toThrow(/无权修改|ROLE_NOT_ALLOWED/)
    expect((await runtime.app.request(`/fhir/R5/Encounter/${admission.id}`, {
      headers: { cookie: inpatientDoctorCookie },
    })).status).toBe(200)

    // 推进业务时钟超过 72 小时后：原医生与原病区彻底失去读权（业务 403、FHIR 404、列表移除）
    await advanceVirtualTime(runtime, adminCookie, addHoursIso(opReadonlyUntil, 2))

    expect((await runtime.app.request(
      `/api/his/v1/doctor/cases/${opVisit.caseId}`,
      { headers: { cookie: doctorACookie } },
    )).status).toBe(403)
    expect((await runtime.app.request(
      `/fhir/R5/Encounter/${opVisit.registration.encounterId}`,
      { headers: { cookie: doctorACookie } },
    )).status).toBe(404)
    expect(doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
        headers: { cookie: doctorACookie },
      })).json(),
    ).items).toEqual([])

    expect((await runtime.app.request(admPath, {
      headers: { cookie: inpatientDoctorCookie },
    })).status).toBe(403)
    expect((await runtime.app.request(`/fhir/R5/Encounter/${admission.id}`, {
      headers: { cookie: inpatientDoctorCookie },
    })).status).toBe(404)
    expect(inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', {
        headers: { cookie: inpatientDoctorCookie },
      })).json(),
    ).items).toEqual([])
  })

  it('随访护士（followup-nurse 测试夹具）按个人照护记录访问与 72 小时只读过期生效', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-followup-nurse-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)

    const followupNurse = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      suffix: 'access-scope',
    })

    const assignedPatient = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '随访对象甲',
      identifier: `FU-A-${randomUUID().slice(0, 8)}`,
    })
    const otherPatient = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '随访对象乙',
      identifier: `FU-B-${randomUUID().slice(0, 8)}`,
    })
    const visitA = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: assignedPatient.id,
      patientVersion: assignedPatient.versionId,
    })

    // 未分配照护团队前：检索为空、临床事实账本 403、FHIR 404
    expect(patientSearchSchema.parse(
      await (await runtime.app.request('/api/his/v1/patients?query=随访&page=1&pageSize=20', {
        headers: { cookie: followupNurse.cookie },
      })).json(),
    ).total).toBe(0)
    expect((await runtime.app.request(
      `/api/his/v1/patients/${assignedPatient.id}/clinical-fact-ledger`,
      { headers: { cookie: followupNurse.cookie } },
    )).status).toBe(403)
    expect((await runtime.app.request(
      `/fhir/R5/Patient/${assignedPatient.id}`,
      { headers: { cookie: followupNurse.cookie } },
    )).status).toBe(404)

    // 写入 active 随访护士照护团队分配记录
    const assignmentId = `cta-followup-${randomUUID()}`
    runtime.database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (
        'workspace-demo', 'epoch-1', ?, ?, 'patient', ?,
        'followup-nurse', ?, NULL, ?, 'active',
        NULL, 'discharge-handoff', ?, NULL,
        'actor-administrator', '2026-08-24T01:00:00.000Z', NULL
      )
    `).run(
      assignmentId,
      assignedPatient.id,
      assignedPatient.id,
      followupNurse.departmentId,
      followupNurse.practitionerRoleId,
      `Patient/${assignedPatient.id}`,
    )

    // 分配后：可检索并读取已分配患者、临床事实账本与 FHIR 资源，仍不可见无关患者
    const searchAfter = patientSearchSchema.parse(
      await (await runtime.app.request('/api/his/v1/patients?query=随访&page=1&pageSize=20', {
        headers: { cookie: followupNurse.cookie },
      })).json(),
    )
    expect(searchAfter.total).toBe(1)
    expect(searchAfter.items.map(item => item.id)).toEqual([assignedPatient.id])

    const ledgerRes = await runtime.app.request(
      `/api/his/v1/patients/${assignedPatient.id}/clinical-fact-ledger`,
      { headers: { cookie: followupNurse.cookie } },
    )
    expect(ledgerRes.status).toBe(200)
    expect(clinicalFactLedgerSchema.parse(await ledgerRes.json()).patientId).toBe(assignedPatient.id)

    expect((await runtime.app.request(
      `/fhir/R5/Patient/${assignedPatient.id}`,
      { headers: { cookie: followupNurse.cookie } },
    )).status).toBe(200)
    expect((await runtime.app.request(
      `/fhir/R5/Encounter/${visitA.registration.encounterId}`,
      { headers: { cookie: followupNurse.cookie } },
    )).status).toBe(200)
    expect((await runtime.app.request(
      `/fhir/R5/Patient/${otherPatient.id}`,
      { headers: { cookie: followupNurse.cookie } },
    )).status).toBe(404)

    // 切换为 handed-off-readonly（72 小时只读窗口），超时后拒绝访问
    const readonlyUntil = '2026-08-27T01:00:00.000Z'
    runtime.database.driver.prepare(`
      UPDATE care_team_assignment
      SET status = 'handed-off-readonly', readonly_until = ?, ended_at = '2026-08-24T01:00:00.000Z'
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND assignment_id = ?
    `).run(readonlyUntil, assignmentId)

    expect((await runtime.app.request(
      `/fhir/R5/Patient/${assignedPatient.id}`,
      { headers: { cookie: followupNurse.cookie } },
    )).status).toBe(200)

    await advanceVirtualTime(runtime, adminCookie, '2026-08-27T02:00:00.000Z')
    expect((await runtime.app.request(
      `/api/his/v1/patients/${assignedPatient.id}/clinical-fact-ledger`,
      { headers: { cookie: followupNurse.cookie } },
    )).status).toBe(403)
    expect((await runtime.app.request(
      `/fhir/R5/Patient/${assignedPatient.id}`,
      { headers: { cookie: followupNurse.cookie } },
    )).status).toBe(404)
  })

  it('挂号员全院检索裁剪住址且住院待办放行；分诊护士仅见待分诊与业务时钟当日已分诊病例', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-registrar-triage-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    const patient = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '冯挂号验证患者',
      identifier: `REG-${randomUUID().slice(0, 8)}`,
      address: '北京市西城区保密住址 99 号',
    })
    // 补充 telecom 与 contact 字段以验证 FHIR Patient 严格白名单脱敏
    const existingPatientResource = runtime.fhir.read(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      'Patient',
      patient.id,
    )
    const updatedPatientResource = runtime.fhir.update(
      { workspaceId: 'workspace-demo', epoch: 'epoch-1' },
      {
        ...existingPatientResource,
        telecom: [{ system: 'phone', value: '13800138000' }],
        contact: [{ name: { text: '紧急联系人甲' }, telecom: [{ system: 'phone', value: '13900139000' }] }],
      },
      patient.versionId,
    )
    const updatedPatientVersion = updatedPatientResource.meta?.versionId ?? patient.versionId

    // 1. 挂号员全院检索：不返回 address；FHIR Patient 读与检索严格白名单（裁剪 address、telecom、contact）
    const regSearch = patientSearchSchema.parse(
      await (await runtime.app.request('/api/his/v1/patients?query=冯挂号&page=1&pageSize=20', {
        headers: { cookie: registrarCookie },
      })).json(),
    )
    expect(regSearch.total).toBe(1)
    expect(regSearch.items[0]).toMatchObject({
      id: patient.id,
      versionId: updatedPatientVersion,
      name: '冯挂号验证患者',
      gender: 'female',
      birthDate: '1986-05-12',
      identifier: patient.identifier,
    })
    expect(regSearch.items[0]).not.toHaveProperty('address')

    const regFhirPatient = fhirResourceSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Patient/${patient.id}`, {
        headers: { cookie: registrarCookie },
      })).json(),
    )
    expect(regFhirPatient).not.toHaveProperty('address')
    expect(regFhirPatient).not.toHaveProperty('telecom')
    expect(regFhirPatient).not.toHaveProperty('contact')

    const regFhirSearch = fhirBundleSchema.parse(
      await (await runtime.app.request(`/fhir/R5/Patient?identifier=${encodeURIComponent(patient.identifier)}&_total=accurate`, {
        headers: { cookie: registrarCookie },
      })).json(),
    )
    expect(regFhirSearch.entry).toHaveLength(1)
    expect(regFhirSearch.entry![0]!.resource).not.toHaveProperty('address')
    expect(regFhirSearch.entry![0]!.resource).not.toHaveProperty('telecom')
    expect(regFhirSearch.entry![0]!.resource).not.toHaveProperty('contact')

    // 2. 挂号员经住院贡献槽查看全院住院证与住院列表；挂号队列接口同样裁剪住址，且 evaluatePatientAccess 默认拒绝挂号员
    const triaged = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: patient.id,
      patientVersion: updatedPatientVersion,
    })
    const regQueue = registrationQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/registrations?page=1&pageSize=20', {
        headers: { cookie: registrarCookie },
      })).json(),
    )
    const regQueueItem = regQueue.items.find(item => item.patient.id === patient.id)
    expect(regQueueItem).toBeDefined()
    expect(regQueueItem!.patient).not.toHaveProperty('address')

    const registrarActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: registrarCookie }),
    )).actor
    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)
    expect(accessJudgment.evaluatePatientAccess(registrarActor, patient.id)).toEqual({
      canRead: false,
      canWrite: false,
      source: 'denied',
    })
    expect(accessJudgment.evaluatePatientAccess(registrarActor, patient.id, {
      includeRegistrarHospitalWide: true,
    })).toEqual({
      canRead: true,
      canWrite: false,
      source: 'registrar-identity',
    })
    const claimed = await claimVisit({
      runtime,
      doctorCookie,
      encounterId: triaged.registration.encounterId,
      encounterVersion: triaged.triage.encounterVersion,
      doctorTaskId: triaged.triage.doctorTaskId,
    })
    expect((await runtime.app.request('/api/his/v1/inpatient/referrals', {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        input: {
          encounterId: triaged.registration.encounterId,
          encounterVersion: claimed.encounterVersion,
          reason: '需住院观察',
          wardId: 'ward-general',
        },
      }),
    })).status).toBe(200)
    const admRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        input: {
          admissionRoute: 'direct',
          depositFen: 50_000,
          expectedEpoch: 'epoch-1',
          patientId: patient.id,
          patientVersion: updatedPatientVersion,
          wardId: 'ward-general',
        },
      }),
    })
    expect(admRes.status).toBe(200)
    const admId = inpatientCommandResponseSchema.parse(await admRes.json()).data.admission.id

    expect(inpatientReferralListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/referrals', {
        headers: { cookie: registrarCookie },
      })).json(),
    ).items).toHaveLength(1)
    expect(inpatientListSchema.parse(
      await (await runtime.app.request('/api/his/v1/inpatient/admissions', {
        headers: { cookie: registrarCookie },
      })).json(),
    ).items.map(item => item.id)).toContain(admId)

    expect((await runtime.app.request(`/fhir/R5/Encounter/${triaged.registration.encounterId}`, {
      headers: { cookie: registrarCookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/fhir/R5/Encounter/${admId}`, {
      headers: { cookie: registrarCookie },
    })).status).toBe(404)

    // 3. 分诊护士：当日已分诊在队列与检索中可见；推进业务时钟至次日后不再可见，次日新待分诊病例仍可见
    expect(triageQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/triage/queue?status=completed&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    ).total).toBe(1)
    expect(patientSearchSchema.parse(
      await (await runtime.app.request('/api/his/v1/patients?query=冯挂号&page=1&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    ).total).toBe(1)

    await advanceVirtualTime(runtime, adminCookie, '2026-08-25T09:00:00+08:00')
    expect(triageQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/triage/queue?status=completed&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    ).total).toBe(0)
    expect(patientSearchSchema.parse(
      await (await runtime.app.request('/api/his/v1/patients?query=冯挂号&page=1&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    ).total).toBe(0)
    expect((await runtime.app.request(`/fhir/R5/Patient/${patient.id}`, {
      headers: { cookie: triageCookie },
    })).status).toBe(404)

    const nextDayPatient = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '陈次日待分诊患者',
      identifier: `TRG-D2-${randomUUID().slice(0, 8)}`,
    })
    expect((await runtime.app.request('/api/his/v1/registrations/actions/register', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: { [`Patient/${nextDayPatient.id}`]: nextDayPatient.versionId },
        input: {
          departmentId: 'department-general-medicine',
          locationId: 'location-outpatient',
          patientId: nextDayPatient.id,
          visitDate: '2026-08-25',
          visitTypeId: 'visit-general',
        },
      }),
    })).status).toBe(200)
    expect(triageQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/triage/queue?status=pending&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    ).items.map(item => item.patient.id)).toEqual([nextDayPatient.id])
  })

  it('收费、药房、病案与医保仅见任务关联患者，关闭对应模块后任务关联贡献自动失效', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-access-task-linked-'))
    extraCleanups.push(() => rm(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'task-linked.sqlite')
    const password = `Test-${randomUUID()}-Aa1!`

    const baseOpts = {
      authBaseUrl: ORIGIN,
      authSecret: 'test-task-linked-auth-secret-32-characters',
      chatCompletionsProvider: new QueuePersonaProvider(),
      consultationModel: 'fake-consultation-model',
      cursorSecret: 'test-task-linked-cursor-secret-32-characters',
      databasePath: dbPath,
      databaseSynchronous: 'OFF' as const,
      demoPassword: password,
      investigationModel: 'fake-investigation-model',
      migrationMode: 'apply' as const,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      patientPersonaModel: 'fake-persona-model',
      skipStartupExamVerification: true,
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [ORIGIN],
    }

    const fullRuntime = await createClinMeshRuntime(baseOpts)
    let closedFull = false
    extraCleanups.push(async () => {
      if (!closedFull) await fullRuntime.close()
    })

    const registrarCookie = await signIn(fullRuntime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(fullRuntime, 'triage@demo.clinmesh.local', password)
    const doctorCookie = await signIn(fullRuntime, 'doctor@demo.clinmesh.local', password)
    const cashierCookie = await signIn(fullRuntime, 'cashier@demo.clinmesh.local', password)
    const pharmacistCookie = await signIn(fullRuntime, 'pharmacist@demo.clinmesh.local', password)
    const wardNurseCookie = await signIn(fullRuntime, 'ward-nurse@demo.clinmesh.local', password)
    const inpatientDoctorCookie = await signIn(fullRuntime, 'inpatient-doctor@demo.clinmesh.local', password)
    const medicalRecordsCookie = await signIn(fullRuntime, 'medical-records@demo.clinmesh.local', password)
    const insuranceCookie = await signIn(fullRuntime, 'medical-insurance@demo.clinmesh.local', password)

    // 1. 创建无关患者（无任何收费／药房／住院病案／医保任务）
    const unrelatedPatient = await createPatientWithAddress({
      runtime: fullRuntime,
      registrarCookie,
      name: '任务测试患者丙',
      identifier: `UNREL-${randomUUID().slice(0, 8)}`,
    })

    // 2. 创建含检验收费 + 处方药房任务的门诊患者
    const opTaskPatient = await createPatientWithAddress({
      runtime: fullRuntime,
      registrarCookie,
      name: '任务测试患者甲',
      identifier: `TASK-OP-${randomUUID().slice(0, 8)}`,
    })
    const opVisit = await registerAndTriagePatient({
      runtime: fullRuntime,
      registrarCookie,
      triageCookie,
      patientId: opTaskPatient.id,
      patientVersion: opTaskPatient.versionId,
    })
    await claimVisit({
      runtime: fullRuntime,
      doctorCookie,
      encounterId: opVisit.registration.encounterId,
      encounterVersion: opVisit.triage.encounterVersion,
      doctorTaskId: opVisit.triage.doctorTaskId,
    })
    fullRuntime.database.driver.prepare(`
      INSERT OR IGNORE INTO consultation (workspace_id, epoch, case_id, version)
      VALUES ('workspace-demo', 'epoch-1', ?, 1)
    `).run(opVisit.caseId)
    const prereq = await satisfyOutpatientOrderPrerequisites(
      fullRuntime,
      doctorCookie,
      opVisit.caseId,
    )
    const rxDraftRes = await fullRuntime.app.request(
      `/api/his/v1/encounters/${opVisit.registration.encounterId}/prescription/draft`,
      {
        method: 'PUT',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${opVisit.registration.encounterId}`]: prereq.encounterVersion },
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
      },
    )
    expect(rxDraftRes.status, await rxDraftRes.clone().text()).toBe(200)
    const rxDraft = prescriptionDraftResponseSchema.parse(await rxDraftRes.json()).data
    const rxIssueRes = await fullRuntime.app.request(
      `/api/his/v1/encounters/${opVisit.registration.encounterId}/prescription/actions/issue`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${opVisit.registration.encounterId}`]: prereq.encounterVersion },
          input: { expectedDraftVersion: rxDraft.draftVersion },
        }),
      },
    )
    expect(rxIssueRes.status, await rxIssueRes.clone().text()).toBe(200)
    const completeForPayRes = await fullRuntime.app.request(
      `/api/his/v1/encounters/${opVisit.registration.encounterId}/actions/complete`,
      {
        method: 'POST',
        headers: commandHeaders(doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${opVisit.registration.encounterId}`]: prereq.encounterVersion },
          input: {},
        }),
      },
    )
    expect(completeForPayRes.status, await completeForPayRes.clone().text()).toBe(200)

    // 收费员可见 opTaskPatient（待缴处方费），不可见 unrelatedPatient
    expect(patientSearchSchema.parse(
      await (await fullRuntime.app.request('/api/his/v1/patients?query=任务测试&page=1&pageSize=20', {
        headers: { cookie: cashierCookie },
      })).json(),
    ).items.map(item => item.id)).toEqual([opTaskPatient.id])
    expect((await fullRuntime.app.request(`/fhir/R5/Patient/${opTaskPatient.id}`, {
      headers: { cookie: cashierCookie },
    })).status).toBe(200)
    expect((await fullRuntime.app.request(`/fhir/R5/Patient/${unrelatedPatient.id}`, {
      headers: { cookie: cashierCookie },
    })).status).toBe(404)

    // 缴费后，药师通过 pharmacy 贡献槽可见 opTaskPatient，不可见 unrelatedPatient
    const billingQueue = billingQueueSchema.parse(
      await (await fullRuntime.app.request(
        '/api/his/v1/billing/queue?category=medication&status=pending&pageSize=20',
        { headers: { cookie: cashierCookie } },
      )).json(),
    )
    const billableCharge = billingQueue.items.find(item => item.caseId === opVisit.caseId)!
    expect(billableCharge).toBeDefined()
    const previewRes = await fullRuntime.app.request('/api/his/v1/payments/actions/preview', {
      method: 'POST',
      headers: commandHeaders(cashierCookie),
      body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${billableCharge.chargeItemId}`]: String(billableCharge.chargeVersion) },
        input: {
          caseId: opVisit.caseId,
          category: 'medication',
          simulatorRule: 'success',
        },
      }),
    })
    expect(previewRes.status, await previewRes.clone().text()).toBe(200)
    const preview = paymentPreviewResponseSchema.parse(await previewRes.json()).data
    const payRes = await fullRuntime.app.request(`/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
      method: 'POST',
      headers: commandHeaders(cashierCookie),
      body: JSON.stringify({
        expectedVersions: { [`ChargeItem/${preview.chargeItemId}`]: String(preview.chargeVersion) },
        input: { commitToken: preview.commitToken },
      }),
    })
    expect(payRes.status, await payRes.clone().text()).toBe(200)
    paymentResponseSchema.parse(await payRes.json())

    expect(patientSearchSchema.parse(
      await (await fullRuntime.app.request('/api/his/v1/patients?query=任务测试&page=1&pageSize=20', {
        headers: { cookie: pharmacistCookie },
      })).json(),
    ).items.map(item => item.id)).toEqual([opTaskPatient.id])
    expect((await fullRuntime.app.request(`/fhir/R5/Patient/${opTaskPatient.id}`, {
      headers: { cookie: pharmacistCookie },
    })).status).toBe(200)
    expect((await fullRuntime.app.request(`/fhir/R5/Patient/${unrelatedPatient.id}`, {
      headers: { cookie: pharmacistCookie },
    })).status).toBe(404)

    // 3. 住院患者提交病案首页修订：病案员与医保审核员仅见该住院患者，不可见无关患者
    const ipTaskPatient = await createPatientWithAddress({
      runtime: fullRuntime,
      registrarCookie,
      name: '任务测试患者乙',
      identifier: `TASK-IP-${randomUUID().slice(0, 8)}`,
    })
    const admRes = await fullRuntime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        input: {
          admissionRoute: 'direct',
          depositFen: 100_000,
          expectedEpoch: 'epoch-1',
          patientId: ipTaskPatient.id,
          patientVersion: ipTaskPatient.versionId,
          wardId: 'ward-general',
        },
      }),
    })
    expect(admRes.status).toBe(200)
    const admission = inpatientCommandResponseSchema.parse(await admRes.json()).data.admission
    const admPath = `/api/his/v1/inpatient/admissions/${admission.id}`
    const receiveIpRes = await fullRuntime.app.request(`${admPath}/receive`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({ input: { bedId: 'bed-general-1', encounterVersion: admission.versionId } }),
    })
    expect(receiveIpRes.status).toBe(200)
    const admittedIpVersion = inpatientCommandResponseSchema.parse(await receiveIpRes.json()).data.admission.versionId

    const issueDischargeRes = await fullRuntime.app.request(`${admPath}/discharge/issue`, {
      method: 'POST',
      headers: commandHeaders(inpatientDoctorCookie),
      body: JSON.stringify({
        input: { encounterVersion: admittedIpVersion, reason: '病情稳定准予出院' },
      }),
    })
    expect(issueDischargeRes.status, await issueDischargeRes.clone().text()).toBe(200)
    const issuedIpVersion = inpatientCommandResponseSchema.parse(await issueDischargeRes.json()).data.admission.versionId

    const departRes = await fullRuntime.app.request(`${admPath}/discharge/depart`, {
      method: 'POST',
      headers: commandHeaders(wardNurseCookie),
      body: JSON.stringify({
        input: {
          departureMethod: 'home',
          encounterVersion: issuedIpVersion,
          reason: '核对出院离区',
        },
      }),
    })
    expect(departRes.status, await departRes.clone().text()).toBe(200)

    for (const roleCookie of [medicalRecordsCookie, insuranceCookie]) {
      expect(patientSearchSchema.parse(
        await (await fullRuntime.app.request('/api/his/v1/patients?query=任务测试&page=1&pageSize=20', {
          headers: { cookie: roleCookie },
        })).json(),
      ).items.map(item => item.id)).toEqual([ipTaskPatient.id])
      expect((await fullRuntime.app.request(`/fhir/R5/Patient/${ipTaskPatient.id}`, {
        headers: { cookie: roleCookie },
      })).status).toBe(200)
      expect((await fullRuntime.app.request(`/fhir/R5/Patient/${unrelatedPatient.id}`, {
        headers: { cookie: roleCookie },
      })).status).toBe(404)
    }

    // 4. 关闭 pharmacy 模块后重开同库：pharmacy 任务贡献槽自动失效，药师不再可见 opTaskPatient
    await fullRuntime.close()
    closedFull = true

    const noPharmacySlice = await createClinMeshRuntimeWithTestRoleClient({
      ...baseOpts,
      assembly: {
        capabilityScope: 'full-hospital',
        enabledModules: FULL_HOSPITAL_WITHOUT(['pharmacy', 'inpatient', 'drg-cn']),
      },
    })
    extraCleanups.push(() => noPharmacySlice.close())

    const slicePharmacistCookie = await signIn(
      noPharmacySlice as unknown as TestRuntime,
      'pharmacist@demo.clinmesh.local',
      password,
    )
    expect(patientSearchSchema.parse(
      await (await noPharmacySlice.app.request('/api/his/v1/patients?query=任务测试&page=1&pageSize=20', {
        headers: { cookie: slicePharmacistCookie },
      })).json(),
    ).total).toBe(0)
    expect((await noPharmacySlice.app.request(`/fhir/R5/Patient/${opTaskPatient.id}`, {
      headers: { cookie: slicePharmacistCookie },
    })).status).toBe(404)
  })

  it('管理员禁止检索／浏览患者临床数据与 FHIR 患者资源，仅开放非患者清单与 AuditEvent，且报告更正按编号放行', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-admin-scope-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const candidate = await createCompletionReadyConsultation(runtime, password, {
      laboratory: 'acknowledged',
      medication: false,
    })
    const activeDetail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${candidate.started.caseId}`, {
        headers: { cookie: candidate.doctorCookie },
      })).json(),
    )
    const patientId = activeDetail.patient.id
    const encounterId = activeDetail.encounter.id
    const reportedLab = activeDetail.laboratoryRequests!.requests[0]!
    expect(reportedLab.report).toBeDefined()

    // 1. 管理员禁止患者检索、临床事实账本与发现关联列表（统一 403 ROLE_NOT_ALLOWED）
    for (const path of [
      '/api/his/v1/patients?query=合成&page=1&pageSize=20',
      `/api/his/v1/patients/${patientId}/clinical-fact-ledger`,
      `/api/his/v1/patients/${patientId}/finding-links`,
    ]) {
      const res = await runtime.app.request(path, { headers: { cookie: adminCookie } })
      expect(res.status, `Expected 403 for ${path}`).toBe(403)
      expect(apiErrorSchema.parse(await res.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }

    // 2. FHIR 读接口：管理员对所有患者临床资源一律返回空 Bundle / 404
    for (const resourceType of ['Patient', 'Encounter', 'Condition', 'Observation', 'DiagnosticReport', 'Task', 'Bundle', 'Provenance']) {
      const bundle = fhirBundleSchema.parse(
        await (await runtime.app.request(`/fhir/R5/${resourceType}?_total=accurate`, {
          headers: { cookie: adminCookie },
        })).json(),
      )
      expect(bundle.total, `Expected 0 ${resourceType} for administrator`).toBe(0)
      expect(bundle.entry ?? []).toHaveLength(0)
    }
    expect((await runtime.app.request(`/fhir/R5/Patient/${patientId}`, {
      headers: { cookie: adminCookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/fhir/R5/Encounter/${encounterId}`, {
      headers: { cookie: adminCookie },
    })).status).toBe(404)

    // 3. 非患者资源封闭清单与 AuditEvent 对管理员全量开放
    for (const allowType of [
      'Organization',
      'Location',
      'Practitioner',
      'PractitionerRole',
      'Medication',
      'InventoryItem',
    ]) {
      const res = await runtime.app.request(`/fhir/R5/${allowType}?_total=accurate`, {
        headers: { cookie: adminCookie },
      })
      expect(res.status, `Expected 200 for allowlisted ${allowType}`).toBe(200)
      const bundle = fhirBundleSchema.parse(await res.json())
      expect(bundle.total ?? 0).toBeGreaterThan(0)
    }
    const adminAudits = fhirBundleSchema.parse(
      await (await runtime.app.request('/fhir/R5/AuditEvent?_total=accurate', {
        headers: { cookie: adminCookie },
      })).json(),
    )
    expect(adminAudits.total ?? 0).toBeGreaterThan(0)

    // 4. 具体管理任务：按报告编号执行检验报告更正（200 放行）
    const correctRes = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${reportedLab.id}/reports/${reportedLab.report!.diagnosticReportId}/actions/correct`,
      {
        method: 'POST',
        headers: commandHeaders(adminCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${reportedLab.report!.diagnosticReportId}`]: reportedLab.report!.diagnosticReportVersion,
          },
          input: {
            conclusion: '复核仪器质控后更正白细胞计数。',
            expectedRequestVersion: reportedLab.version,
            reason: '质控复核更正报告数值',
            results: reportedLab.report!.results.map(item => ({
              code: item.code,
              value: item.code === '6690-2' ? 9.4 : item.value,
            })),
          },
        }),
      },
    )
    expect(correctRes.status, await correctRes.clone().text()).toBe(200)
    correctLaboratoryReportResponseSchema.parse(await correctRes.json())

    // 5. 报告更正必须严格校验 requestId + diagnosticReportId + requestKind，非法编号与跨类别编号一律 403
    const invalidLabCorrect = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${reportedLab.id}/reports/report-nonexistent/actions/correct`,
      {
        method: 'POST',
        headers: commandHeaders(adminCookie),
        body: JSON.stringify({
          expectedVersions: { 'DiagnosticReport/report-nonexistent': '1' },
          input: {
            conclusion: '非法报告编号测试',
            expectedRequestVersion: reportedLab.version + 1,
            reason: '非法报告编号测试',
            results: [{ code: '6690-2', value: 8.5 }],
          },
        }),
      },
    )
    expect(invalidLabCorrect.status).toBe(403)
    expect(apiErrorSchema.parse(await invalidLabCorrect.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 跨类别越权：拿检验申请编号调放射或病理报告更正接口必须被 requestKind 校验 403 拒绝
    const crossKindImaging = await runtime.app.request(
      `/api/his/v1/imaging-requests/${reportedLab.id}/reports/${reportedLab.report!.diagnosticReportId}/actions/correct`,
      {
        method: 'POST',
        headers: commandHeaders(adminCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${reportedLab.report!.diagnosticReportId}`]: reportedLab.report!.diagnosticReportVersion,
          },
          input: {
            expectedRequestVersion: reportedLab.version + 1,
            reason: '跨类别放射更正测试',
            reportRevision: 2,
          },
        }),
      },
    )
    expect(crossKindImaging.status).toBe(403)
    expect(apiErrorSchema.parse(await crossKindImaging.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    const crossKindPathology = await runtime.app.request(
      `/api/his/v1/pathology-requests/${reportedLab.id}/reports/${reportedLab.report!.diagnosticReportId}/actions/correct`,
      {
        method: 'POST',
        headers: commandHeaders(adminCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`DiagnosticReport/${reportedLab.report!.diagnosticReportId}`]: reportedLab.report!.diagnosticReportVersion,
          },
          input: {
            expectedRequestVersion: reportedLab.version + 1,
            reason: '跨类别病理更正测试',
            reportRevision: 2,
          },
        }),
      },
    )
    expect(crossKindPathology.status).toBe(403)
    expect(apiErrorSchema.parse(await crossKindPathology.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 验证 AccessJudgmentPort 对 imaging / pathology requestKind 精准放行与跨类拒绝
    const adminActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: adminCookie }),
    )).actor
    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)
    for (const kind of ['imaging', 'pathology'] as const) {
      const reqId = `req-${kind}-${randomUUID().slice(0, 8)}`
      const repId = `rep-${kind}-${randomUUID().slice(0, 8)}`
      runtime.database.driver.prepare(`
        INSERT INTO laboratory_request (
          workspace_id, epoch, request_id, case_id, request_kind,
          catalog_item_id, indication_code, service_request_id, execution_task_id,
          diagnostic_report_id, status, version, authored_by, authored_at
        ) VALUES (
          'workspace-demo', 'epoch-1', ?, ?, ?,
          ?, 'IND-TEST', ?, ?,
          ?, 'reported', 1, 'actor-doctor', '2026-08-24T09:00:00+08:00'
        )
      `).run(reqId, candidate.started.caseId, kind, `cat-${kind}`, `sr-${reqId}`, `task-${reqId}`, repId)
      expect(() => accessJudgment.assertAdminTaskAllowed(adminActor, {
        kind: 'report-correction',
        requestKind: kind,
        requestId: reqId,
        diagnosticReportId: repId,
      })).not.toThrow()
      expect(() => accessJudgment.assertAdminTaskAllowed(adminActor, {
        kind: 'report-correction',
        requestKind: kind === 'imaging' ? 'pathology' : 'imaging',
        requestId: reqId,
        diagnosticReportId: repId,
      })).toThrow()
      expect(() => accessJudgment.assertAdminTaskAllowed(adminActor, {
        kind: 'report-correction',
        requestKind: kind,
        requestId: reqId,
        diagnosticReportId: 'report-wrong-id',
      })).toThrow()
    }
  })

  it('FHIR 读接口同范围裁决：AuditEvent 本人/管理员隔离、Task.focus、文档 Bundle 与多目标 Provenance 全目标校验', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-fhir-deep-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科医学科')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-general-medicine',
      displayName: '杨FHIR隔离医生',
      email: 'doctor-b-fhir@test.clinmesh.local',
      password,
    })

    const patientA = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '朱FHIR患者甲',
      identifier: `FHIR-A-${randomUUID().slice(0, 8)}`,
    })
    const patientB = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '秦FHIR患者乙',
      identifier: `FHIR-B-${randomUUID().slice(0, 8)}`,
    })
    const visitA = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: patientA.id,
      patientVersion: patientA.versionId,
    })
    const visitB = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: patientB.id,
      patientVersion: patientB.versionId,
    })
    await claimVisit({
      runtime,
      doctorCookie: doctorACookie,
      encounterId: visitA.registration.encounterId,
      encounterVersion: visitA.triage.encounterVersion,
      doctorTaskId: visitA.triage.doctorTaskId,
    })
    const claimedB = await claimVisit({
      runtime,
      doctorCookie: doctorB.cookie,
      encounterId: visitB.registration.encounterId,
      encounterVersion: visitB.triage.encounterVersion,
      doctorTaskId: visitB.triage.doctorTaskId,
    })

    // 签署临床病历以产生文档 Bundle（内含 Composition 引用 Encounter）与 Provenance
    const prereqA = await satisfyOutpatientOrderPrerequisites(
      runtime,
      doctorACookie,
      visitA.caseId,
    )

    const detailA = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${visitA.caseId}`, {
        headers: { cookie: doctorACookie },
      })).json(),
    )
    const docBundleIdA = detailA.clinicalDocument!.signed[0]!.bundleId

    // 1. 非患者资源清单：医生 B 不受患者范围约束
    expect((await runtime.app.request('/fhir/R5/Organization?_total=accurate', {
      headers: { cookie: doctorB.cookie },
    })).status).toBe(200)

    // 2. Task.focus 归属就诊：医生 A 的接诊 Task 对医生 A 200，对医生 B 404
    expect((await runtime.app.request(`/fhir/R5/Task/${visitA.triage.doctorTaskId}`, {
      headers: { cookie: doctorACookie },
    })).status).toBe(200)
    expect((await runtime.app.request(`/fhir/R5/Task/${visitA.triage.doctorTaskId}`, {
      headers: { cookie: doctorB.cookie },
    })).status).toBe(404)

    // 3. 文档 Bundle 内 Composition 就诊归属：医生 A 200，医生 B 404 且检索为空
    expect((await runtime.app.request(`/fhir/R5/Bundle/${docBundleIdA}`, {
      headers: { cookie: doctorACookie },
    })).status).toBe(200)
    expect((await runtime.app.request(`/fhir/R5/Bundle/${docBundleIdA}`, {
      headers: { cookie: doctorB.cookie },
    })).status).toBe(404)
    expect(fhirBundleSchema.parse(
      await (await runtime.app.request('/fhir/R5/Bundle?_total=accurate', {
        headers: { cookie: doctorB.cookie },
      })).json(),
    ).total).toBe(0)

    // 4. 多目标 Provenance：指向医生 A 与医生 B 两边资源的 Provenance 双方都不得读取（404）
    const repoCtx = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
    const mixedProvId = `prov-mixed-${randomUUID()}`
    const soloProvAId = `prov-solo-a-${randomUUID()}`
    runtime.fhir.createImmutable(repoCtx, {
      resourceType: 'Provenance',
      id: mixedProvId,
      recorded: '2026-08-24T09:30:00+08:00',
      target: [
        { reference: `Encounter/${visitA.registration.encounterId}` },
        { reference: `Encounter/${visitB.registration.encounterId}` },
      ],
      agent: [{ who: { reference: 'Practitioner/practitioner-outpatient-doctor' } }],
    })
    runtime.fhir.createImmutable(repoCtx, {
      resourceType: 'Provenance',
      id: soloProvAId,
      recorded: '2026-08-24T09:31:00+08:00',
      target: [{ reference: `Encounter/${visitA.registration.encounterId}` }],
      agent: [{ who: { reference: 'Practitioner/practitioner-outpatient-doctor' } }],
    })

    expect((await runtime.app.request(`/fhir/R5/Provenance/${soloProvAId}`, {
      headers: { cookie: doctorACookie },
    })).status).toBe(200)
    expect((await runtime.app.request(`/fhir/R5/Provenance/${soloProvAId}`, {
      headers: { cookie: doctorB.cookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/fhir/R5/Provenance/${mixedProvId}`, {
      headers: { cookie: doctorACookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/fhir/R5/Provenance/${mixedProvId}`, {
      headers: { cookie: doctorB.cookie },
    })).status).toBe(404)

    // 5. AuditEvent 隔离：执行者仅读自己，管理员读全部，他人 404
    const auditA = fhirBundleSchema.parse(
      await (await runtime.app.request('/fhir/R5/AuditEvent?_total=accurate', {
        headers: { cookie: doctorACookie },
      })).json(),
    )
    const auditB = fhirBundleSchema.parse(
      await (await runtime.app.request('/fhir/R5/AuditEvent?_total=accurate', {
        headers: { cookie: doctorB.cookie },
      })).json(),
    )
    const auditAdmin = fhirBundleSchema.parse(
      await (await runtime.app.request('/fhir/R5/AuditEvent?_total=accurate', {
        headers: { cookie: adminCookie },
      })).json(),
    )
    const auditAIds = new Set(auditA.entry?.map(e => e.resource.id) ?? [])
    const auditBIds = new Set(auditB.entry?.map(e => e.resource.id) ?? [])
    expect(auditAIds.size).toBeGreaterThan(0)
    expect(auditBIds.size).toBeGreaterThan(0)
    const sampleAuditA = [...auditAIds][0]!
    const sampleAuditB = [...auditBIds][0]!
    expect(auditBIds.has(sampleAuditA)).toBe(false)
    expect(auditAIds.has(sampleAuditB)).toBe(false)
    expect((await runtime.app.request(`/fhir/R5/AuditEvent/${sampleAuditA}`, {
      headers: { cookie: doctorB.cookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/fhir/R5/AuditEvent/${sampleAuditB}`, {
      headers: { cookie: doctorACookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/fhir/R5/AuditEvent/${sampleAuditA}`, {
      headers: { cookie: adminCookie },
    })).status).toBe(200)
    expect((await runtime.app.request(`/fhir/R5/AuditEvent/${sampleAuditB}`, {
      headers: { cookie: adminCookie },
    })).status).toBe(200)
    expect(auditAdmin.total ?? 0).toBeGreaterThanOrEqual(auditAIds.size + auditBIds.size)

    expect(prereqA.compositionId).toBeTruthy()
    expect(claimedB.encounterVersion).toBeTruthy()
  })

  it('外部智能体与评测智能体严格按授权绑定的执业岗位裁决业务与 FHIR 访问范围', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-agent-grant-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科医学科')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-general-medicine',
      displayName: '尤智能体对照医生',
      email: 'doctor-b-agent@test.clinmesh.local',
      password,
    })

    const patientA = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '智能体患者甲',
      identifier: `AGT-A-${randomUUID().slice(0, 8)}`,
    })
    const patientB = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '智能体患者乙',
      identifier: `AGT-B-${randomUUID().slice(0, 8)}`,
    })
    const visitA = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: patientA.id,
      patientVersion: patientA.versionId,
    })
    const visitB = await registerAndTriagePatient({
      runtime,
      registrarCookie,
      triageCookie,
      patientId: patientB.id,
      patientVersion: patientB.versionId,
    })
    await claimVisit({
      runtime,
      doctorCookie: doctorACookie,
      encounterId: visitA.registration.encounterId,
      encounterVersion: visitA.triage.encounterVersion,
      doctorTaskId: visitA.triage.doctorTaskId,
    })
    await claimVisit({
      runtime,
      doctorCookie: doctorB.cookie,
      encounterId: visitB.registration.encounterId,
      encounterVersion: visitB.triage.encounterVersion,
      doctorTaskId: visitB.triage.doctorTaskId,
    })

    const client = agentClientSchema.parse(
      await (await runtime.app.request('/api/agent/v1/clients', {
        method: 'POST',
        headers: {
          ...commandHeaders(adminCookie),
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        body: JSON.stringify({ name: '外部医生访问边界测试智能体' }),
      })).json(),
    )

    for (const purpose of ['assist', 'evaluation'] as const) {
      const grantRes = await runtime.app.request('/api/agent/v1/grants', {
        method: 'POST',
        headers: {
          ...commandHeaders(adminCookie),
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        body: JSON.stringify({
          agentClientId: client.agentClientId,
          operationIds: [
            'doctor.queue.list',
            'doctor.case.get',
            'patient.search',
            'fhir.resource.read',
            'fhir.resource.search',
          ],
          practitionerRoleId: 'practitioner-role-outpatient-doctor',
          purpose,
          ttlSeconds: 3_600,
        }),
      })
      expect(grantRes.status, await grantRes.clone().text()).toBe(200)
      const grant = agentCapabilityGrantSchema.parse(await grantRes.json())
      const bearerHeaders = { authorization: `Bearer ${grant.token}` }

      const queue = doctorQueueSchema.parse(
        await (await runtime.app.request('/api/his/v1/doctor/queue?pageSize=20', {
          headers: bearerHeaders,
        })).json(),
      )
      expect(queue.total).toBe(1)
      expect(queue.items.map(item => item.caseId)).toEqual([visitA.caseId])

      const search = patientSearchSchema.parse(
        await (await runtime.app.request('/api/his/v1/patients?query=智能体&page=1&pageSize=20', {
          headers: bearerHeaders,
        })).json(),
      )
      expect(search.total).toBe(1)
      expect(search.items.map(item => item.id)).toEqual([patientA.id])

      expect((await runtime.app.request(
        `/api/his/v1/doctor/cases/${visitA.caseId}`,
        { headers: bearerHeaders },
      )).status).toBe(200)
      expect((await runtime.app.request(
        `/api/his/v1/doctor/cases/${visitB.caseId}`,
        { headers: bearerHeaders },
      )).status).toBe(403)
      expect((await runtime.app.request(
        `/fhir/R5/Patient/${patientA.id}`,
        { headers: bearerHeaders },
      )).status).toBe(200)
      expect((await runtime.app.request(
        `/fhir/R5/Patient/${patientB.id}`,
        { headers: bearerHeaders },
      )).status).toBe(404)
      expect((await runtime.app.request(
        `/fhir/R5/Encounter/${visitB.registration.encounterId}`,
        { headers: bearerHeaders },
      )).status).toBe(404)
    }
  })

  it('全部 SQL 下推列表查询（患者检索、门诊队列、已完诊、住院／住院证与 FHIR 检索）命中照护团队索引且无全表扫描', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-query-plans-')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password)

    const doctorActor = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: doctorCookie } })).json(),
    ).actor as ActorContext
    const inpatientDoctorActor = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: inpatientDoctorCookie } })).json(),
    ).actor as ActorContext

    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)
    const caseRepo = new OutpatientCaseRepository(runtime.database)
    const admissionRepo = new InpatientAdmissionRepository(runtime.database)
    const fhirRepo = new FhirRepository(runtime.database)
    const scope = { workspaceId: doctorActor.workspaceId, epoch: doctorActor.epoch }

    // 1. 门诊候诊与接诊队列
    const opQueuePred = accessJudgment.buildOutpatientQueueAccessPredicate(doctorActor, {
      workspaceIdExpr: 'outpatient_case.workspace_id',
      epochExpr: 'outpatient_case.epoch',
      caseIdExpr: 'outpatient_case.case_id',
      patientIdExpr: 'outpatient_case.patient_id',
      statusExpr: 'outpatient_case.status',
    })
    const opQueuePlan = caseRepo.explainDoctorQueuePagePlan(scope, {
      statuses: ['awaiting-doctor', 'first-visit'],
      accessPredicate: opQueuePred,
      page: 1,
      pageSize: 20,
    })
    expect(opQueuePlan.some(line => line.includes('care_team_'))).toBe(true)
    expect(opQueuePlan.some(line => line.includes('SCAN care_team_assignment'))).toBe(false)

    // 2. 门诊已完诊病例（含日期与诊断过滤下推）
    const { predicate: opCompletedPred, completedAtExpr } = accessJudgment.buildOutpatientCompletedAccessPredicate(
      doctorActor,
      {
        workspaceIdExpr: 'outpatient_case.workspace_id',
        epochExpr: 'outpatient_case.epoch',
        caseIdExpr: 'outpatient_case.case_id',
        patientIdExpr: 'outpatient_case.patient_id',
      },
      { completedFrom: '2026-08-01', completedTo: '2026-08-31' },
    )
    const opCompletedPlan = caseRepo.explainDoctorCompletedCasesPagePlan(scope, {
      accessPredicate: opCompletedPred,
      completedAtExpr,
      page: 1,
      pageSize: 20,
    })
    expect(opCompletedPlan.some(line => line.includes('care_team_'))).toBe(true)
    expect(opCompletedPlan.some(line => line.includes('SCAN care_team_assignment'))).toBe(false)

    // 3. 患者检索（命中 care_team 索引并按 patient_id 定位）
    const patientSearchPlan = fhirRepo.explainSearchPatientsMatchingPlan(scope, {
      normalizedPrefix: '测',
      extraPatientIds: [],
      page: 1,
      pageSize: 20,
      accessFilter: { actor: doctorActor, predicatePort: accessJudgment },
    })
    expect(patientSearchPlan.some(line => line.includes('care_team_member_access_idx'))).toBe(true)
    expect(patientSearchPlan.some(line => line.includes('patient_id'))).toBe(true)
    expect(patientSearchPlan.some(line => line.includes('SCAN care_team_assignment'))).toBe(false)

    // 4. 住院列表与住院证列表
    const ipAdmPred = accessJudgment.buildSubjectAccessPredicate(
      inpatientDoctorActor,
      {
        workspaceIdExpr: 'inpatient_admission.workspace_id',
        epochExpr: 'inpatient_admission.epoch',
        subjectIdExpr: 'inpatient_admission.admission_id',
        patientIdExpr: 'inpatient_admission.patient_id',
      },
      { subjectKind: 'inpatient', mode: 'read' },
    )
    const ipAdmPlan = admissionRepo.explainListAdmissionIdsPlan(scope, ipAdmPred)
    expect(ipAdmPlan.some(line => line.includes('care_team_'))).toBe(true)
    expect(ipAdmPlan.some(line => line.includes('SCAN care_team_assignment'))).toBe(false)

    const ipRefPred = buildEncounterToOutpatientSubjectSqlPredicate(
      {
        workspaceIdExpr: 'inpatient_referral.workspace_id',
        epochExpr: 'inpatient_referral.epoch',
        encounterIdExpr: 'inpatient_referral.encounter_id',
      },
      subjectRefs => accessJudgment.buildSubjectAccessPredicate(doctorActor, subjectRefs, {
        subjectKind: 'outpatient',
        mode: 'read',
      }),
    )
    const ipRefPlan = admissionRepo.explainListReferralsPlan(scope, ipRefPred)
    expect(ipRefPlan.some(line => line.includes('care_team_'))).toBe(true)
    expect(ipRefPlan.some(line => line.includes('SCAN care_team_assignment'))).toBe(false)

    // 5. FHIR Patient / Encounter / Observation 检索
    for (const resourceType of ['Patient', 'Encounter', 'Observation']) {
      const fhirPlan = fhirRepo.explainSearchPlan(
        scope,
        resourceType,
        new URLSearchParams({ _count: '20' }),
        { accessFilter: { actor: doctorActor, predicatePort: accessJudgment } },
      )
      expect(
        fhirPlan.some(line => line.includes('care_team_')),
        `Expected care_team index in FHIR ${resourceType} search plan: ${fhirPlan.join(' | ')}`,
      ).toBe(true)
      expect(
        fhirPlan.some(line => line.includes('SCAN care_team_assignment')),
        `Unexpected SCAN care_team_assignment in FHIR ${resourceType} search plan`,
      ).toBe(false)
    }
  })

  it('直入候诊（direct-intake）无脑裂、转回完诊永久可读且非本人预期转交返回 403', async () => {
    const { password, runtime } = await setupRuntime('clinmesh-access-direct-intake-transfer-back-')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科医学科')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      password,
      displayName: '同科门诊医生乙',
      email: `direct-doc-b-${randomUUID().slice(0, 6)}@demo.clinmesh.local`,
      departmentId: 'department-general-medicine',
    })
    const doctorAActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: doctorACookie }),
    )).actor
    const doctorBActor = (await runtime.identity.resolveSessionContext(
      new Headers({ cookie: doctorB.cookie }),
    )).actor

    const patient = await createPatientWithAddress({
      runtime,
      registrarCookie,
      name: '直入候诊同科认领患者',
      identifier: `DIR-${randomUUID().slice(0, 8)}`,
    })

    // 1. 医生甲发起 direct-intake(initialStatus='awaiting-doctor') 且未指定 targetPractitionerRoleId：
    //    两表一致：outpatient_case_responsibility 无行，care_team_assignment 仅有一条 active unit-pool
    const intakeRes = await runtime.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
      method: 'POST',
      headers: commandHeaders(doctorACookie),
      body: JSON.stringify({
        expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
        input: {
          departmentId: 'department-general-medicine',
          initialStatus: 'awaiting-doctor',
          locationId: 'location-outpatient',
          patientId: patient.id,
        },
      }),
    })
    expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
    const intake = directIntakeResponseSchema.parse(await intakeRes.json()).data

    expect(runtime.database.driver.prepare(
      'SELECT practitioner_role_id FROM outpatient_case_responsibility WHERE workspace_id = ? AND epoch = ? AND case_id = ?',
    ).get('workspace-demo', 'epoch-1', intake.caseId)).toBeUndefined()

    // 医生乙在同科待诊池可见且 careTeamAccess={ canClaim: true, canWrite: false, handoffReadonly: false }，可无脑裂直接认领首诊
    const detailB = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${intake.caseId}`, {
        headers: { cookie: doctorB.cookie },
      })).json(),
    )
    expect(detailB.careTeamAccess).toEqual({
      canClaim: true,
      canWrite: false,
      handoffReadonly: false,
    })
    const claimedB = await claimVisit({
      runtime,
      doctorCookie: doctorB.cookie,
      encounterId: intake.encounterId,
      encounterVersion: intake.encounterVersion,
      doctorTaskId: intake.doctorTaskId,
    })
    expect(claimedB.status).toBe('first-visit')

    // 2. 转出（乙 -> 甲）后再转回（甲 -> 乙），乙完诊；推进业务时钟超过 72h 后乙仍永久可读且 handoffReadonly=false
    const list1 = listCareTeamAssignmentsResponseSchema.parse(
      await (await runtime.app.request(
        `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${intake.caseId}`,
        { headers: { cookie: doctorB.cookie } },
      )).json(),
    )
    const assignB1 = list1.assignments.find(a => a.teamRole === 'outpatient-attending' && a.status === 'active')!
    const transferBtoA = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorB.cookie),
      body: JSON.stringify({
        input: {
          expectedAssignmentId: assignB1.assignmentId,
          reason: '暂转医生甲处理',
          subjectId: intake.caseId,
          subjectKind: 'outpatient',
          targetPractitionerRoleId: doctorAActor.practitionerRoleId!,
        },
      }),
    })
    expect(transferBtoA.status, await transferBtoA.clone().text()).toBe(200)
    const assignA = transferCareTeamResponseSchema.parse(await transferBtoA.json()).data.activeAssignment

    const transferAtoB = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorACookie),
      body: JSON.stringify({
        input: {
          expectedAssignmentId: assignA.assignmentId,
          reason: '转回医生乙继续完诊',
          subjectId: intake.caseId,
          subjectKind: 'outpatient',
          targetPractitionerRoleId: doctorBActor.practitionerRoleId!,
        },
      }),
    })
    expect(transferAtoB.status, await transferAtoB.clone().text()).toBe(200)
    const assignB2 = transferCareTeamResponseSchema.parse(await transferAtoB.json()).data.activeAssignment

    await completeOutpatientVisit({
      runtime,
      doctorCookie: doctorB.cookie,
      caseId: intake.caseId,
      encounterId: intake.encounterId,
      encounterVersion: claimedB.encounterVersion,
    })

    // 完诊后医生乙历史记录既有 handed-off-readonly 也有 completed，必须判定为永久可读（handoffReadonly=false）
    const accessJudgment = runtime.moduleHost.ports.resolve(ACCESS_JUDGMENT_PORT)
    const decisionB = accessJudgment.evaluateSubjectAccess(doctorBActor, {
      subjectKind: 'outpatient',
      subjectId: intake.caseId,
      patientId: patient.id,
    })
    expect(decisionB).toEqual({
      canClaim: false,
      canRead: true,
      canWrite: false,
      handoffReadonly: false,
      source: 'personal-responsibility',
    })
    const completedReadB = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${intake.caseId}`, {
        headers: { cookie: doctorB.cookie },
      })).json(),
    )
    expect(completedReadB.careTeamAccess).toEqual({
      canClaim: false,
      canWrite: false,
      handoffReadonly: false,
    })

    // 3. 医生甲拿医生乙已完诊的 expectedAssignmentId 发起转交必须返回 403 ROLE_NOT_ALLOWED（而非 409 CARE_TEAM_ASSIGNMENT_CONFLICT）
    const hijackCompletedTransfer = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorACookie),
      body: JSON.stringify({
        input: {
          expectedAssignmentId: assignB2.assignmentId,
          reason: '非本人拿已完诊记录号探针',
          subjectId: intake.caseId,
          subjectKind: 'outpatient',
          targetPractitionerRoleId: doctorBActor.practitionerRoleId!,
        },
      }),
    })
    expect(hijackCompletedTransfer.status, await hijackCompletedTransfer.clone().text()).toBe(403)
    expect(apiErrorSchema.parse(await hijackCompletedTransfer.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  })
})
