import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import {
  LLM_RUNTIME_HEADERS,
  agentSessionDetailSchema,
  agentSessionSummarySchema,
  sideChatResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import {
  artifactMutationResponseSchema,
  getArtifactDetailResponseSchema,
  getArtifactVersionResponseSchema,
  listArtifactVersionsResponseSchema,
  listArtifactsResponseSchema,
} from '@clinmesh/contracts/artifacts'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  listCareTeamAssignmentsResponseSchema,
  transferCareTeamResponseSchema,
} from '@clinmesh/contracts/care-team'
import {
  PRACTITIONER_ROLE_HEADER,
  apiErrorSchema,
  createPatientResponseSchema,
  doctorQueueSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { authoredCasePackSummarySchema } from '@clinmesh/contracts/inpatient-pci-data'
import {
  startSyntheticCaseResultSchema,
  syntheticCaseInstanceSchema,
  syntheticSourceHistoryGroupListSchema,
  syntheticSourceResourceDetailSchema,
} from '@clinmesh/contracts/scenario'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'
import {
  QueuePersonaProvider,
  StubSyntheaProvider,
  commandHeaders,
  signIn,
  type TestRuntime,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import {
  FAST_TEST_PASSWORD_HASHER,
  createTestClinMeshRuntime as createClinMeshRuntime,
} from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const DEMO_PASSWORD = 'Synthetic-Demo-Password-2026!'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function createManagedRuntime(options: {
  readonly extraModules?: readonly string[]
  readonly mockResponder?: CustomMockResponder
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w3-29-'))
  const databasePath = join(dir, 'his.sqlite')
  const runtimeAssemblyPath = join(dir, 'runtime-assembly.json')
  const enabledModules = [
    ...new Set([
      ...DEFAULT_ENABLED_MODULE_IDS,
      'clinical-proposal',
      'longitudinal-care',
      ...(options.extraModules ?? []),
    ]),
  ] as NonNullable<Parameters<typeof createClinMeshRuntime>[0]['enabledModules']>

  const runtime = await createClinMeshRuntime({
    authBaseUrl: ORIGIN,
    authSecret: 'synthetic-w3-29-auth-secret-32-bytes-minimum',
    chatCompletionsProvider: new QueuePersonaProvider([]),
    cursorSecret: 'synthetic-w3-29-cursor-secret-32-bytes-minimum',
    dataGovernance: { runtimeAssemblyPath },
    databasePath,
    demoPassword: DEMO_PASSWORD,
    enabledModules,
    migrationMode: 'apply',
    ...(options.mockResponder === undefined ? {} : { mockResponder: options.mockResponder }),
    mockTokensPerSecond: 10_000,
    outboxRetryDelayMs: 0,
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [ORIGIN],
  })
  cleanups.push(async () => {
    await runtime.close()
    await rm(dir, { recursive: true, force: true })
  })
  return runtime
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
  return { actorId: created.actorId, cookie, practitionerRoleId }
}

async function createPatientAndStartOutpatientVisit(input: {
  readonly runtime: TestRuntime
  readonly registrarCookie: string
  readonly triageCookie: string
  readonly doctorCookie: string
  readonly name: string
  readonly mrn: string
}) {
  const patientRes = await input.runtime.app.request('/api/his/v1/patients', {
    method: 'POST',
    headers: commandHeaders(input.registrarCookie),
    body: JSON.stringify({
      expectedVersions: {},
      input: {
        birthDate: '1980-05-12',
        gender: 'male',
        identifier: input.mrn,
        name: input.name,
      },
    }),
  })
  expect(patientRes.status, await patientRes.clone().text()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

  const regRes = await input.runtime.app.request('/api/his/v1/registrations/actions/register', {
    method: 'POST',
    headers: commandHeaders(input.registrarCookie),
    body: JSON.stringify({
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
      input: {
        departmentId: 'department-general-medicine',
        locationId: 'location-outpatient',
        patientId: patient.id,
        visitDate: '2026-08-24',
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
          bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
          chiefComplaint: '间断头晕 3 天',
          oxygenSaturationPct: 98,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 36.6,
        },
      }),
    },
  )
  expect(triageRes.status, await triageRes.clone().text()).toBe(200)
  const triage = triageResponseSchema.parse(await triageRes.json()).data

  const startRes = await input.runtime.app.request(
    `/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`,
    {
      method: 'POST',
      headers: commandHeaders(input.doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${registration.encounterId}`]: triage.encounterVersion,
          [`Task/${triage.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    },
  )
  expect(startRes.status, await startRes.clone().text()).toBe(200)
  startVisitResponseSchema.parse(await startRes.json())
  const queueRes = await input.runtime.app.request('/api/his/v1/doctor/queue', {
    headers: { cookie: input.doctorCookie },
  })
  expect(queueRes.status).toBe(200)
  const queueItem = doctorQueueSchema.parse(await queueRes.json()).items.find(
    item => item.encounterId === registration.encounterId,
  )
  expect(queueItem).toBeDefined()
  return {
    caseId: queueItem!.caseId,
    encounterId: registration.encounterId,
    patientId: patient.id,
  }
}

async function advanceVirtualTimeHours(runtime: TestRuntime, adminCookie: string, hours: number) {
  const current = z.object({
    scenarioRunId: z.string(),
    virtualTime: z.string(),
  }).parse(
    await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: adminCookie },
    })).json(),
  )
  const targetVirtualTime = new Date(Date.parse(current.virtualTime) + hours * 60 * 60 * 1000).toISOString()
  const res = await runtime.app.request(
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
  expect(res.status, await res.clone().text()).toBe(200)
  return targetVirtualTime
}

describe('W3-29 (#999) 外围临床数据面照护团队访问裁决收口', () => {
  it('P0-3: /api/artifacts* 按照护团队访问裁决过滤列表与分页，并区分读权限（详情/导出/版本）与写权限（更新/恢复/from-widget）', async () => {
    const runtime = await createManagedRuntime({
      mockResponder: (context) => {
        const last = context.messages[context.messages.length - 1]
        if (last?.role === 'user') {
          return fauxAssistantMessage([
            fauxToolCall('load_ui_guidelines', { modules: ['chart'] }, { id: 'call-w3-29-guide-1' }),
          ], { stopReason: 'toolUse' })
        }
        if (last?.role === 'toolResult' && last.toolCallId === 'call-w3-29-guide-1') {
          return fauxAssistantMessage([
            fauxToolCall('show_widget', {
              title: '患者甲交班前检验趋势小组件',
              html: '<article><h1>患者甲趋势</h1><p>血钾 4.1 mmol/L</p></article>',
              sources: [{ kind: 'lab', label: '血钾 4.1 mmol/L' }],
            }, { id: 'call-w3-29-widget-1' }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已生成患者甲检验趋势小组件。')])
      },
    })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', DEMO_PASSWORD)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科门诊')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-general-medicine',
      displayName: '李二医生',
      email: 'doctor-b-art@demo.clinmesh.local',
      password: 'Doctor-B-Password-2026!',
    })

    const visitA = await createPatientAndStartOutpatientVisit({
      runtime,
      registrarCookie,
      triageCookie,
      doctorCookie: doctorACookie,
      name: '合成患者甲',
      mrn: 'MRN-ART-A-001',
    })
    const visitB = await createPatientAndStartOutpatientVisit({
      runtime,
      registrarCookie,
      triageCookie,
      doctorCookie: doctorB.cookie,
      name: '合成患者乙',
      mrn: 'MRN-ART-B-002',
    })

    const ctxA = await runtime.identity.resolveSessionContext(new Headers({ cookie: doctorACookie }))
    const ctxB = await runtime.identity.resolveSessionContext(new Headers({ cookie: doctorB.cookie }))

    // Doctor A creates 2 bound artifacts on Visit A (artifact A1 has 2 revisions)
    const artA1 = runtime.artifacts.createArtifact({
      actor: ctxA.actor,
      scope: { encounterId: visitA.encounterId, caseId: visitA.caseId, patientId: visitA.patientId },
      originatingSessionId: 'asess-a-1',
      originatingCallId: 'call-a-1',
      kind: 'markdown',
      title: '患者甲病情汇总',
      content: '# 患者甲 v1',
      idempotencyScope: 'w3-29-art',
      idempotencyKey: 'art-a1-v1',
    })
    const artA1v2 = runtime.artifacts.updateArtifact({
      actor: ctxA.actor,
      sourceSessionId: 'asess-a-1',
      artifactId: artA1.artifact.artifactId,
      expectedVersionId: artA1.version.versionId,
      content: '# 患者甲 v2',
      idempotencyScope: 'w3-29-art',
      idempotencyKey: 'art-a1-v2',
    })
    runtime.artifacts.createArtifact({
      actor: ctxA.actor,
      scope: { encounterId: visitA.encounterId, caseId: visitA.caseId, patientId: visitA.patientId },
      originatingSessionId: 'asess-a-2',
      originatingCallId: 'call-a-2',
      kind: 'markdown',
      title: '患者甲检验趋势',
      content: '# 患者甲趋势',
      idempotencyScope: 'w3-29-art',
      idempotencyKey: 'art-a2-v1',
    })

    // Doctor B creates 2 bound artifacts on Visit B
    const artB1 = runtime.artifacts.createArtifact({
      actor: ctxB.actor,
      scope: { encounterId: visitB.encounterId, caseId: visitB.caseId, patientId: visitB.patientId },
      originatingSessionId: 'asess-b-1',
      originatingCallId: 'call-b-1',
      kind: 'markdown',
      title: '患者乙病情汇总',
      content: '# 患者乙 v1',
      idempotencyScope: 'w3-29-art',
      idempotencyKey: 'art-b1-v1',
    })
    const artB2 = runtime.artifacts.createArtifact({
      actor: ctxB.actor,
      scope: { encounterId: visitB.encounterId, caseId: visitB.caseId, patientId: visitB.patientId },
      originatingSessionId: 'asess-b-2',
      originatingCallId: 'call-b-2',
      kind: 'markdown',
      title: '患者乙处方核对',
      content: '# 患者乙处方',
      idempotencyScope: 'w3-29-art',
      idempotencyKey: 'art-b2-v1',
    })

    // 1. Doctor B list pagination: ONLY sees Visit B's 2 artifacts, total=2, cursor paginates cleanly
    const bPage1Res = await runtime.app.request('/api/artifacts?limit=1', {
      headers: { cookie: doctorB.cookie },
    })
    expect(bPage1Res.status).toBe(200)
    const bPage1 = listArtifactsResponseSchema.parse(await bPage1Res.json())
    expect(bPage1.total).toBe(2)
    expect(bPage1.items).toHaveLength(1)
    expect(bPage1.nextCursor).toBe('1')

    const bPage2Res = await runtime.app.request(`/api/artifacts?limit=1&cursor=${bPage1.nextCursor}`, {
      headers: { cookie: doctorB.cookie },
    })
    expect(bPage2Res.status).toBe(200)
    const bPage2 = listArtifactsResponseSchema.parse(await bPage2Res.json())
    expect(bPage2.total).toBe(2)
    expect(bPage2.items).toHaveLength(1)
    expect(bPage2.nextCursor).toBeNull()
    expect(new Set([bPage1.items[0]!.artifactId, bPage2.items[0]!.artifactId])).toEqual(
      new Set([artB1.artifact.artifactId, artB2.artifact.artifactId]),
    )

    // Doctor B querying Visit A explicitly sees 0 artifacts
    const bFilterARes = await runtime.app.request(`/api/artifacts?caseId=${encodeURIComponent(visitA.caseId)}`, {
      headers: { cookie: doctorB.cookie },
    })
    expect(bFilterARes.status).toBe(200)
    expect(listArtifactsResponseSchema.parse(await bFilterARes.json())).toEqual({
      items: [],
      total: 0,
      nextCursor: null,
    })

    // 2. Doctor B direct read / export / versions / version detail / restore on Doctor A's artifact -> all 403 ROLE_NOT_ALLOWED
    for (const url of [
      `/api/artifacts/${artA1.artifact.artifactId}`,
      `/api/artifacts/${artA1.artifact.artifactId}/export`,
      `/api/artifacts/${artA1.artifact.artifactId}/versions`,
      `/api/artifacts/${artA1.artifact.artifactId}/versions/${artA1.version.versionId}`,
    ]) {
      const denied = await runtime.app.request(url, { headers: { cookie: doctorB.cookie } })
      expect(denied.status, url).toBe(403)
      expect(apiErrorSchema.parse(await denied.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }
    const bRestoreDenied = await runtime.app.request(
      `/api/artifacts/${artA1.artifact.artifactId}/versions/${artA1.version.versionId}/restore`,
      {
        method: 'POST',
        headers: commandHeaders(doctorB.cookie),
        body: JSON.stringify({ expectedVersionId: artA1v2.version.versionId }),
      },
    )
    expect(bRestoreDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await bRestoreDenied.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // Doctor A generates a completed widget in a bound session on Visit A (used to verify from-widget write guard)
    const widgetSessRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorACookie, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        caseId: visitA.caseId,
        encounterId: visitA.encounterId,
        presentationEnabled: true,
        title: '患者甲小组件会话',
      }),
    })
    expect(widgetSessRes.status, await widgetSessRes.clone().text()).toBe(201)
    const widgetSessionId = agentSessionDetailSchema.parse(await widgetSessRes.json()).session.sessionId
    const widgetMsgRes = await runtime.app.request(`/api/agents/sessions/${widgetSessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorACookie,
        origin: ORIGIN,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '生成患者甲趋势小组件' }),
    })
    expect(widgetMsgRes.status, await widgetMsgRes.clone().text()).toBe(202)
    let widgetReady = false
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const detailRes = await runtime.app.request(`/api/agents/sessions/${widgetSessionId}`, {
        headers: { cookie: doctorACookie },
      })
      expect(detailRes.status).toBe(200)
      const detail = agentSessionDetailSchema.parse(await detailRes.json())
      if (
        detail.session.status === 'idle'
        && detail.messages.some(m => m.blocks.some(b => b.type === 'widget' && b.callId === 'call-w3-29-widget-1' && b.status === 'ready'))
      ) {
        widgetReady = true
        break
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(widgetReady).toBe(true)

    const bPromoteDenied = await runtime.app.request('/api/artifacts/from-widget', {
      method: 'POST',
      headers: { cookie: doctorB.cookie, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: widgetSessionId,
        callId: 'call-w3-29-widget-1',
        title: '无权医生尝试晋升他人小组件',
      }),
    })
    expect(bPromoteDenied.status).toBe(403)

    // 3. Transfer Visit A from Doctor A -> Doctor B
    const ctListRes = await runtime.app.request(
      `/api/his/v1/care-team/assignments?subjectKind=outpatient&subjectId=${encodeURIComponent(visitA.caseId)}`,
      { headers: { cookie: doctorACookie } },
    )
    expect(ctListRes.status, await ctListRes.clone().text()).toBe(200)
    const ctAssignments = listCareTeamAssignmentsResponseSchema.parse(await ctListRes.json()).assignments
    const activeAttending = ctAssignments.find(item => item.teamRole === 'outpatient-attending' && item.status === 'active')!
    const transferRes = await runtime.app.request('/api/his/v1/care-team/actions/transfer', {
      method: 'POST',
      headers: commandHeaders(doctorACookie),
      body: JSON.stringify({
        input: {
          subjectKind: 'outpatient',
          subjectId: visitA.caseId,
          expectedAssignmentId: activeAttending.assignmentId,
          targetPractitionerRoleId: doctorB.practitionerRoleId,
          reason: '交班给李二医生继续诊治',
        },
      }),
    })
    expect(transferRes.status, await transferRes.clone().text()).toBe(200)
    transferCareTeamResponseSchema.parse(await transferRes.json())

    // Doctor B (new attending) can read, export, list versions, and restore Visit A's artifact
    expect((await runtime.app.request(`/api/artifacts/${artA1.artifact.artifactId}`, {
      headers: { cookie: doctorB.cookie },
    })).status).toBe(200)
    expect((await runtime.app.request(`/api/artifacts/${artA1.artifact.artifactId}/export`, {
      headers: { cookie: doctorB.cookie },
    })).status).toBe(200)
    const bRestoredRes = await runtime.app.request(
      `/api/artifacts/${artA1.artifact.artifactId}/versions/${artA1.version.versionId}/restore`,
      {
        method: 'POST',
        headers: commandHeaders(doctorB.cookie),
        body: JSON.stringify({ expectedVersionId: artA1v2.version.versionId }),
      },
    )
    expect(bRestoredRes.status, await bRestoredRes.clone().text()).toBe(201)
    const bRestored = artifactMutationResponseSchema.parse(await bRestoredRes.json())

    // Doctor A (within 72h handoff-readonly window) can read/export/versions, CANNOT restore (write)
    expect(getArtifactDetailResponseSchema.parse(await (await runtime.app.request(
      `/api/artifacts/${artA1.artifact.artifactId}`,
      { headers: { cookie: doctorACookie } },
    )).json()).artifact.currentRevision).toBe(3)
    expect((await runtime.app.request(`/api/artifacts/${artA1.artifact.artifactId}/export`, {
      headers: { cookie: doctorACookie },
    })).status).toBe(200)
    expect(listArtifactVersionsResponseSchema.parse(await (await runtime.app.request(
      `/api/artifacts/${artA1.artifact.artifactId}/versions`,
      { headers: { cookie: doctorACookie } },
    )).json()).total).toBe(3)
    expect(getArtifactVersionResponseSchema.parse(await (await runtime.app.request(
      `/api/artifacts/${artA1.artifact.artifactId}/versions/${artA1.version.versionId}`,
      { headers: { cookie: doctorACookie } },
    )).json()).version.revision).toBe(1)

    const aHandoffRestoreDenied = await runtime.app.request(
      `/api/artifacts/${artA1.artifact.artifactId}/versions/${artA1.version.versionId}/restore`,
      {
        method: 'POST',
        headers: commandHeaders(doctorACookie),
        body: JSON.stringify({ expectedVersionId: bRestored.version.versionId }),
      },
    )
    expect(aHandoffRestoreDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await aHandoffRestoreDenied.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // Doctor A (within 72h handoff-readonly window) CANNOT promote own session's bound widget into an artifact (write)
    const aHandoffPromoteDenied = await runtime.app.request('/api/artifacts/from-widget', {
      method: 'POST',
      headers: { cookie: doctorACookie, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: widgetSessionId,
        callId: 'call-w3-29-widget-1',
        title: '交班只读期尝试晋升小组件',
      }),
    })
    expect(aHandoffPromoteDenied.status, await aHandoffPromoteDenied.clone().text()).toBe(403)
    expect(apiErrorSchema.parse(await aHandoffPromoteDenied.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const visitAArtifactsAfterDeniedPromote = listArtifactsResponseSchema.parse(await (await runtime.app.request(
      `/api/artifacts?caseId=${encodeURIComponent(visitA.caseId)}`,
      { headers: { cookie: doctorB.cookie } },
    )).json())
    expect(visitAArtifactsAfterDeniedPromote.total).toBe(2)

    // After 73h (past handoff-readonly window), Doctor A can no longer list or read Visit A's artifact
    await advanceVirtualTimeHours(runtime, adminCookie, 73)
    const aExpiredList = listArtifactsResponseSchema.parse(await (await runtime.app.request('/api/artifacts', {
      headers: { cookie: doctorACookie },
    })).json())
    expect(aExpiredList.total).toBe(0)
    expect(aExpiredList.items).toEqual([])
    const aExpiredRead = await runtime.app.request(`/api/artifacts/${artA1.artifact.artifactId}`, {
      headers: { cookie: doctorACookie },
    })
    expect(aExpiredRead.status).toBe(403)
    expect(apiErrorSchema.parse(await aExpiredRead.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // 4. Cross-ward inpatient artifact isolation
    await addSecondaryInpatientWard(runtime)
    const ward1DoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', DEMO_PASSWORD)
    const inpPatientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1972-03-15', gender: 'female', identifier: 'MRN-INP-ART-1', name: '合成住院患者丙' },
      }),
    })
    expect(inpPatientRes.status).toBe(200)
    const inpPatient = createPatientResponseSchema.parse(await inpPatientRes.json()).data.patient

    const admitRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        input: {
          admissionRoute: 'direct',
          depositFen: 100_000,
          expectedEpoch: 'epoch-1',
          patientId: inpPatient.id,
          patientVersion: inpPatient.versionId,
          wardId: 'ward-general',
        },
      }),
    })
    expect(admitRes.status, await admitRes.clone().text()).toBe(200)
    const admission = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission
    const ward1Ctx = await runtime.identity.resolveSessionContext(new Headers({ cookie: ward1DoctorCookie }))
    const ward1Art = runtime.artifacts.createArtifact({
      actor: ward1Ctx.actor,
      scope: { encounterId: admission.id, caseId: admission.id, patientId: inpPatient.id },
      originatingSessionId: 'asess-ward1-1',
      originatingCallId: 'call-ward1-1',
      kind: 'markdown',
      title: '一病区查房纪要',
      content: '# 一病区查房',
      idempotencyScope: 'w3-29-art',
      idempotencyKey: 'art-ward1-v1',
    })

    // Ward 2 doctor (surgery ward) sees 0 artifacts and gets 403 ROLE_NOT_ALLOWED on direct access
    const surgeryDoctorHeaders = {
      cookie: ward1DoctorCookie,
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-inpatient-doctor-surgery',
    }
    const ward2List = listArtifactsResponseSchema.parse(await (await runtime.app.request('/api/artifacts', {
      headers: surgeryDoctorHeaders,
    })).json())
    expect(ward2List.total).toBe(0)
    const ward2Read = await runtime.app.request(`/api/artifacts/${ward1Art.artifact.artifactId}`, {
      headers: surgeryDoctorHeaders,
    })
    expect(ward2Read.status).toBe(403)
    expect(apiErrorSchema.parse(await ward2Read.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  })

  it('P0-4: /api/sim/v1/synthetic-cases/:caseId* 移除挂号员并对非管理员接入 AccessJudgmentPort', async () => {
    const runtime = await createManagedRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', DEMO_PASSWORD)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科门诊')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-general-medicine',
      displayName: '王三医生',
      email: 'doctor-b-sim@demo.clinmesh.local',
      password: 'Doctor-B-Sim-2026!',
    })

    // Prepare authored case pack and pick a case with visible history
    const prepareRes = await runtime.app.request('/api/sim/v1/synthetic-cases/authored-pack/prepare', {
      method: 'POST',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({ input: { expectedEpoch: 'epoch-1' } }),
    })
    expect(prepareRes.status, await prepareRes.clone().text()).toBe(200)
    const packRes = await runtime.app.request('/api/sim/v1/synthetic-cases/authored-pack', {
      headers: { cookie: adminCookie },
    })
    expect(packRes.status).toBe(200)
    const pack = authoredCasePackSummarySchema.parse(await packRes.json())
    const targetCase = pack.cases.find(entry => entry.case !== null && entry.case.visibleHistoryCount > 0)?.case
    expect(targetCase).toBeDefined()
    const syntheticCaseId = targetCase!.caseId

    // Materialize outpatient visit via registrar, triage, then Doctor A claims
    const startVisitRes = await runtime.app.request(
      `/api/his/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}/actions/start-outpatient-visit`,
      {
        method: 'POST',
        headers: commandHeaders(registrarCookie),
        body: JSON.stringify({
          activeBriefRevision: targetCase!.activeBriefRevision!,
          departmentId: 'department-general-medicine',
          expectedCaseRevision: targetCase!.revision,
          locationId: 'location-outpatient',
          visitDate: '2026-08-24',
          visitTypeId: 'visit-general',
        }),
      },
    )
    expect(startVisitRes.status, await startVisitRes.clone().text()).toBe(200)
    const startedVisit = z.object({ data: startSyntheticCaseResultSchema }).parse(await startVisitRes.json()).data

    const triageRes = await runtime.app.request(
      `/api/his/v1/encounters/${startedVisit.encounterId}/actions/record-triage`,
      {
        method: 'POST',
        headers: commandHeaders(triageCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${startedVisit.encounterId}`]: '1',
            [`Task/${startedVisit.queueTaskId}`]: '1',
          },
          input: {
            acuityCode: 'level-3',
            bloodPressure: { diastolicMmHg: 82, systolicMmHg: 130 },
            chiefComplaint: '胸闷不适',
            oxygenSaturationPct: 98,
            pulseBpm: 78,
            respirationBpm: 18,
            temperatureC: 36.5,
          },
        }),
      },
    )
    expect(triageRes.status, await triageRes.clone().text()).toBe(200)
    const triage = triageResponseSchema.parse(await triageRes.json()).data

    const claimRes = await runtime.app.request(
      `/api/his/v1/encounters/${startedVisit.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: commandHeaders(doctorACookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${startedVisit.encounterId}`]: triage.encounterVersion,
            [`Task/${triage.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(claimRes.status, await claimRes.clone().text()).toBe(200)

    // Admin can read all 3 endpoints
    const adminCaseRes = await runtime.app.request(`/api/sim/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}`, {
      headers: { cookie: adminCookie },
    })
    expect(adminCaseRes.status).toBe(200)
    syntheticCaseInstanceSchema.parse(await adminCaseRes.json())

    const adminHistoryRes = await runtime.app.request(
      `/api/sim/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}/history?page=1&pageSize=20`,
      { headers: { cookie: adminCookie } },
    )
    expect(adminHistoryRes.status).toBe(200)
    const history = syntheticSourceHistoryGroupListSchema.parse(await adminHistoryRes.json())
    const firstSourceRef = history.items[0]!.items[0]!.sourceReference

    const adminDetailRes = await runtime.app.request(
      `/api/sim/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}/history/detail?sourceReference=${encodeURIComponent(firstSourceRef)}`,
      { headers: { cookie: adminCookie } },
    )
    expect(adminDetailRes.status).toBe(200)
    syntheticSourceResourceDetailSchema.parse(await adminDetailRes.json())

    const allPaths = [
      `/api/sim/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}`,
      `/api/sim/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}/history?page=1&pageSize=20`,
      `/api/sim/v1/synthetic-cases/${encodeURIComponent(syntheticCaseId)}/history/detail?sourceReference=${encodeURIComponent(firstSourceRef)}`,
    ]

    // Responsible Doctor A can read all 3 endpoints
    for (const path of allPaths) {
      const res = await runtime.app.request(path, { headers: { cookie: doctorACookie } })
      expect(res.status, `doctorA ${path}`).toBe(200)
    }

    // Registrar is ALWAYS rejected (403 ROLE_NOT_ALLOWED)
    for (const path of allPaths) {
      const res = await runtime.app.request(path, { headers: { cookie: registrarCookie } })
      expect(res.status, `registrar ${path}`).toBe(403)
      expect(apiErrorSchema.parse(await res.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }

    // Unrelated Doctor B is rejected (403 ROLE_NOT_ALLOWED)
    for (const path of allPaths) {
      const res = await runtime.app.request(path, { headers: { cookie: doctorB.cookie } })
      expect(res.status, `doctorB ${path}`).toBe(403)
      expect(apiErrorSchema.parse(await res.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }

    // Triage nurse on same triage day can read; after advancing to next day (>36h) is rejected (403 ROLE_NOT_ALLOWED)
    for (const path of allPaths) {
      const res = await runtime.app.request(path, { headers: { cookie: triageCookie } })
      expect(res.status, `triage same-day ${path}`).toBe(200)
    }
    await advanceVirtualTimeHours(runtime, adminCookie, 36)
    for (const path of allPaths) {
      const res = await runtime.app.request(path, { headers: { cookie: triageCookie } })
      expect(res.status, `triage next-day ${path}`).toBe(403)
      expect(apiErrorSchema.parse(await res.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }
  })

  it('P1-4a + 同类 side-question: POST /api/agents/sessions 与 POST /api/agents/side-question 绑定临床主体前校验读权限，无权 403 且不返回映射或落库', async () => {
    const runtime = await createManagedRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', DEMO_PASSWORD)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科门诊')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-general-medicine',
      displayName: '赵四医生',
      email: 'doctor-b-sess@demo.clinmesh.local',
      password: 'Doctor-B-Sess-2026!',
    })

    const visitA = await createPatientAndStartOutpatientVisit({
      runtime,
      registrarCookie,
      triageCookie,
      doctorCookie: doctorACookie,
      name: '合成患者丁',
      mrn: 'MRN-SESS-A-001',
    })

    const postSession = (cookie: string, body: Record<string, unknown>) =>
      runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    // 1. Authorized Doctor A can create bound session, and conflicting payloads return 400 without leaking resolved IDs
    const okRes = await postSession(doctorACookie, { caseId: visitA.caseId })
    expect(okRes.status, await okRes.clone().text()).toBe(201)
    const okDetail = agentSessionDetailSchema.parse(await okRes.json())
    expect(okDetail.session.scope.patientId).toBe(visitA.patientId)
    expect(okDetail.session.scope.encounterId).toBe(visitA.encounterId)
    expect(okDetail.session.scope.caseId).toBe(visitA.caseId)

    for (const conflictPayload of [
      { caseId: visitA.caseId, patientId: 'probe' },
      { caseId: visitA.caseId, encounterId: 'probe' },
      { encounterId: visitA.encounterId, patientId: 'probe' },
    ]) {
      const conflictRes = await postSession(doctorACookie, conflictPayload)
      const conflictText = await conflictRes.clone().text()
      expect(conflictRes.status, `doctorA conflict ${JSON.stringify(conflictPayload)} => ${conflictText}`).toBe(400)
      expect(apiErrorSchema.parse(await conflictRes.json()).error.code).toBe('AGENT_SESSION_INVALID')
      expect(conflictText).not.toContain(visitA.patientId)
      expect(conflictText).not.toContain(visitA.encounterId)
    }

    // 2. Unauthorized Doctor B trying direct, probe-conflict, or nonexistent payloads -> all 403 ROLE_NOT_ALLOWED,
    // no leaked patientId/encounterId, indistinguishable between existing-unauthorized and nonexistent, nothing persisted
    const nonexistentProbeRes = await postSession(doctorB.cookie, { caseId: 'case-nonexistent-w3-29', patientId: 'probe' })
    expect(nonexistentProbeRes.status).toBe(403)
    const nonexistentProbeError = apiErrorSchema.parse(await nonexistentProbeRes.json()).error
    expect(nonexistentProbeError.code).toBe('ROLE_NOT_ALLOWED')

    for (const payload of [
      { caseId: visitA.caseId },
      { encounterId: visitA.encounterId },
      { patientId: visitA.patientId },
      { caseId: visitA.caseId, patientId: 'probe' },
      { caseId: visitA.caseId, encounterId: 'probe' },
      { encounterId: visitA.encounterId, patientId: 'probe' },
      { caseId: 'case-nonexistent-w3-29' },
      { encounterId: 'enc-nonexistent-w3-29' },
      { patientId: 'pat-nonexistent-w3-29' },
    ]) {
      const deniedRes = await postSession(doctorB.cookie, payload)
      const deniedText = await deniedRes.clone().text()
      expect(deniedRes.status, `${JSON.stringify(payload)} => ${deniedText}`).toBe(403)
      const parsedError = apiErrorSchema.parse(await deniedRes.json()).error
      expect({ code: parsedError.code, message: parsedError.message }).toEqual({
        code: nonexistentProbeError.code,
        message: nonexistentProbeError.message,
      })
      expect(deniedText).not.toContain(visitA.patientId)
      expect(deniedText).not.toContain(visitA.encounterId)
    }

    const doctorBSessions = z.object({ sessions: z.array(agentSessionSummarySchema) }).parse(
      await (await runtime.app.request('/api/agents/sessions', { headers: { cookie: doctorB.cookie } })).json(),
    )
    expect(doctorBSessions.sessions).toEqual([])

    // 3. Admin and Registrar cannot create bound clinical session (including conflict probes), but Admin can create unbound session
    for (const [label, cookie] of [['admin', adminCookie], ['registrar', registrarCookie]] as const) {
      for (const payload of [
        { caseId: visitA.caseId },
        { patientId: visitA.patientId },
        { caseId: visitA.caseId, patientId: 'probe' },
        { caseId: visitA.caseId, encounterId: 'probe' },
        { encounterId: visitA.encounterId, patientId: 'probe' },
      ]) {
        const deniedRes = await postSession(cookie, payload)
        const deniedText = await deniedRes.clone().text()
        expect(deniedRes.status, `${label} ${JSON.stringify(payload)} => ${deniedText}`).toBe(403)
        expect(apiErrorSchema.parse(await deniedRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')
        expect(deniedText).not.toContain(visitA.patientId)
        expect(deniedText).not.toContain(visitA.encounterId)
      }
    }

    const adminUnboundOk = await postSession(adminCookie, { title: '管理员通用会话' })
    expect(adminUnboundOk.status).toBe(201)

    // 4. Standalone side-question enforces the same bound-scope read check before conflict validation
    const sideQuestion = (cookie: string, body: Record<string, unknown>) =>
      runtime.app.request('/api/agents/side-question', {
        method: 'POST',
        headers: {
          cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify(body),
      })

    const ownerSideRes = await sideQuestion(doctorACookie, {
      caseId: visitA.caseId,
      question: '需要重点关注哪些临床指标？',
    })
    expect(ownerSideRes.status, await ownerSideRes.clone().text()).toBe(200)
    sideChatResponseSchema.parse(await ownerSideRes.json())

    const ownerSideConflictRes = await sideQuestion(doctorACookie, {
      caseId: visitA.caseId,
      encounterId: 'probe',
      question: '需要重点关注哪些临床指标？',
    })
    const ownerSideConflictText = await ownerSideConflictRes.clone().text()
    expect(ownerSideConflictRes.status, ownerSideConflictText).toBe(400)
    expect(apiErrorSchema.parse(await ownerSideConflictRes.json()).error.code).toBe('AGENT_SESSION_INVALID')
    expect(ownerSideConflictText).not.toContain(visitA.patientId)
    expect(ownerSideConflictText).not.toContain(visitA.encounterId)

    const nonexistentSideRes = await sideQuestion(doctorB.cookie, {
      caseId: 'case-nonexistent-w3-29',
      encounterId: 'probe',
      question: '需要重点关注哪些临床指标？',
    })
    expect(nonexistentSideRes.status).toBe(403)
    const nonexistentSideError = apiErrorSchema.parse(await nonexistentSideRes.json()).error
    expect(nonexistentSideError.code).toBe('ROLE_NOT_ALLOWED')

    for (const [label, cookie] of [
      ['doctorB', doctorB.cookie],
      ['admin', adminCookie],
      ['registrar', registrarCookie],
    ] as const) {
      for (const payload of [
        { caseId: visitA.caseId, question: '需要重点关注哪些临床指标？' },
        { encounterId: visitA.encounterId, question: '需要重点关注哪些临床指标？' },
        { caseId: visitA.caseId, encounterId: 'probe', question: '需要重点关注哪些临床指标？' },
        { caseId: 'case-nonexistent-w3-29', question: '需要重点关注哪些临床指标？' },
      ]) {
        const deniedSideRes = await sideQuestion(cookie, payload)
        const deniedSideText = await deniedSideRes.clone().text()
        expect(deniedSideRes.status, `${label} side ${JSON.stringify(payload)} => ${deniedSideText}`).toBe(403)
        const parsedError = apiErrorSchema.parse(await deniedSideRes.json()).error
        expect({ code: parsedError.code, message: parsedError.message }).toEqual({
          code: nonexistentSideError.code,
          message: nonexistentSideError.message,
        })
        expect(deniedSideText).not.toContain(visitA.patientId)
        expect(deniedSideText).not.toContain(visitA.encounterId)
      }
    }

    const otherUnboundSideOk = await sideQuestion(doctorB.cookie, {
      question: '高血压一线用药有哪些？',
    })
    expect(otherUnboundSideOk.status).toBe(200)
  })

  it('P1-4b: readPatientLedger 对非患者 subjectKind/subjectId 强制校验主体绑定（422）与主体读权限（403）', async () => {
    const runtime = await createManagedRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', DEMO_PASSWORD)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)

    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科门诊')
    await ensureDepartmentOrganization(runtime, 'dept-cardiology-w3-29', '心内科门诊')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'dept-cardiology-w3-29',
      displayName: '孙五医生',
      email: 'doctor-b-ledger@demo.clinmesh.local',
      password: 'Doctor-B-Ledger-2026!',
    })

    // Patient P has Visit A owned by Doctor A (Doctor A can read Patient P)
    const visitA = await createPatientAndStartOutpatientVisit({
      runtime,
      registrarCookie,
      triageCookie,
      doctorCookie: doctorACookie,
      name: '合成患者戊',
      mrn: 'MRN-LEDGER-P-001',
    })
    // Patient Q (used to verify cross-patient subjectId mismatch)
    const patientQRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1978-08-15', gender: 'female', identifier: 'MRN-LEDGER-Q-002', name: '合成患者己' },
      }),
    })
    expect(patientQRes.status, await patientQRes.clone().text()).toBe(200)
    const patientQId = createPatientResponseSchema.parse(await patientQRes.json()).data.patient.id

    // Seed real diagnostic_closure & care_plan for Patient P owned ONLY by Doctor B (in dept-cardiology-w3-29)
    // and one diagnostic_closure for Patient Q owned by Doctor B.
    const closurePId = 'dc-w3-29-p'
    const planPId = 'cp-w3-29-p'
    const closureQId = 'dc-w3-29-q'
    runtime.database.driver.prepare(`
      INSERT INTO diagnostic_closure (
        workspace_id, epoch, closure_id, task_id, patient_id, origin_encounter_id,
        organization_id, owner_role_id, kind, status, contact, release_events_json,
        revision, created_at, updated_at
      ) VALUES
        ('workspace-demo', 'epoch-1', ?, ?, ?, NULL, 'dept-cardiology-w3-29', ?, 'external-order-tracking', 'pending-review', 'not-required', '[]', 1, '2026-08-24T01:00:00.000Z', '2026-08-24T01:00:00.000Z'),
        ('workspace-demo', 'epoch-1', ?, ?, ?, NULL, 'dept-cardiology-w3-29', ?, 'external-order-tracking', 'pending-review', 'not-required', '[]', 1, '2026-08-24T01:00:00.000Z', '2026-08-24T01:00:00.000Z')
    `).run(
      closurePId, `task-${closurePId}`, visitA.patientId, doctorB.practitionerRoleId,
      closureQId, `task-${closureQId}`, patientQId, doctorB.practitionerRoleId,
    )
    const carePlanGoals = ['控制血压达标']
    runtime.database.driver.transaction(() => {
      runtime.database.driver.prepare(`
        INSERT INTO care_plan (
          workspace_id, epoch, plan_id, fhir_id, patient_id, origin_encounter_id,
          author_role_id, organization_id, status, current_version, effective_at,
          pack_id, pack_version, protocol_id, protocol_version, goals_json
        ) VALUES (
          'workspace-demo', 'epoch-1', ?, ?, ?, NULL,
          ?, 'dept-cardiology-w3-29', 'active', 1, '2026-08-24T01:00:00.000Z',
          'pack-cardiology', '1.0.0', 'proto-htn', '1.0.0', ?
        )
      `).run(planPId, planPId, visitA.patientId, doctorB.practitionerRoleId, JSON.stringify(carePlanGoals))
      runtime.database.driver.prepare(`
        INSERT INTO care_plan_revision (
          workspace_id, epoch, plan_id, version, snapshot_json, author_role_id, revision_reason, created_at
        ) VALUES (
          'workspace-demo', 'epoch-1', ?, 1, ?, ?, '初始激活随访计划', '2026-08-24T01:00:00.000Z'
        )
      `).run(
        planPId,
        JSON.stringify({
          planId: planPId,
          version: 1,
          kind: 'activate',
          status: 'active',
          effectiveAt: '2026-08-24T01:00:00.000Z',
          reason: '初始激活随访计划',
          patientId: visitA.patientId,
          originEncounterId: null,
          subjectKind: 'patient',
          subjectId: visitA.patientId,
          organizationId: 'dept-cardiology-w3-29',
          authorRoleId: doctorB.practitionerRoleId,
          attendingRoleId: doctorB.practitionerRoleId,
          decisionId: 'dec-w3-29-p',
          bindingRevision: 1,
          packId: 'pack-cardiology',
          packVersion: '1.0.0',
          goals: carePlanGoals,
          contentHash: 'a'.repeat(64),
          protocol: {
            id: 'proto-htn',
            version: '1.0.0',
            titleZh: '高血压随访方案',
            applicableStageIds: ['stage-1'],
            candidateTimepoints: [{ id: 'tp-1' }],
            abnormalityRules: [{ id: 'abn-1' }],
            escalationThresholds: [{ id: 'esc-1' }],
            exitConditions: [{ id: 'exit-1' }],
            referralConditions: [{ id: 'ref-1' }],
            derivedInputs: [],
            educationNodes: [],
            mandatoryInPersonTimepointIds: [],
          },
        }),
        doctorB.practitionerRoleId,
      )
    })()

    runtime.database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES
        ('workspace-demo', 'epoch-1', 'cta-dc-p', ?, 'diagnostic-closure', ?, 'outpatient-attending', 'dept-cardiology-w3-29', NULL, ?, 'active', NULL, 'diagnostic-closure-open', ?, NULL, ?, '2026-08-24T01:00:00.000Z', NULL),
        ('workspace-demo', 'epoch-1', 'cta-cp-p', ?, 'care-plan', ?, 'outpatient-attending', 'dept-cardiology-w3-29', NULL, ?, 'active', NULL, 'care-plan-activation', ?, NULL, ?, '2026-08-24T01:00:00.000Z', NULL),
        ('workspace-demo', 'epoch-1', 'cta-dc-q', ?, 'diagnostic-closure', ?, 'outpatient-attending', 'dept-cardiology-w3-29', NULL, ?, 'active', NULL, 'diagnostic-closure-open', ?, NULL, ?, '2026-08-24T01:00:00.000Z', NULL)
    `).run(
      visitA.patientId, closurePId, doctorB.practitionerRoleId, `Task/task-${closurePId}`, doctorB.actorId,
      visitA.patientId, planPId, doctorB.practitionerRoleId, `CarePlan/${planPId}`, doctorB.actorId,
      patientQId, closureQId, doctorB.practitionerRoleId, `Task/task-${closureQId}`, doctorB.actorId,
    )

    // 1. Doctor A can read Patient P's patient-level ledger
    const aPatientOk = await runtime.app.request(
      `/api/his/v1/patients/${visitA.patientId}/clinical-fact-ledger?subjectKind=patient`,
      { headers: { cookie: doctorACookie } },
    )
    expect(aPatientOk.status).toBe(200)

    // 2. Mismatched or forged subjectId -> 422 CLINICAL_FACT_SUBJECT_MISMATCH
    for (const qs of [
      `subjectKind=patient&subjectId=${patientQId}`,
      'subjectKind=diagnostic-closure&subjectId=dc-nonexistent',
      'subjectKind=care-plan&subjectId=cp-nonexistent',
      `subjectKind=diagnostic-closure&subjectId=${closureQId}`,
    ]) {
      const mismatchRes = await runtime.app.request(
        `/api/his/v1/patients/${visitA.patientId}/clinical-fact-ledger?${qs}`,
        { headers: { cookie: doctorACookie } },
      )
      expect(mismatchRes.status, qs).toBe(422)
      expect(apiErrorSchema.parse(await mismatchRes.json()).error.code).toBe('CLINICAL_FACT_SUBJECT_MISMATCH')
    }

    // 3. Doctor A has patient read on Patient P, but NO access to Doctor B's closure / care-plan -> 403 ROLE_NOT_ALLOWED
    for (const qs of [
      `subjectKind=diagnostic-closure&subjectId=${closurePId}`,
      `subjectKind=care-plan&subjectId=${planPId}`,
    ]) {
      const forbiddenRes = await runtime.app.request(
        `/api/his/v1/patients/${visitA.patientId}/clinical-fact-ledger?${qs}`,
        { headers: { cookie: doctorACookie } },
      )
      expect(forbiddenRes.status, `doctorA ${qs}`).toBe(403)
      expect(apiErrorSchema.parse(await forbiddenRes.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    }

    // 4. Doctor B (authorized on dc-w3-29-p and cp-w3-29-p) -> 200 OK
    const bClosureRes = await runtime.app.request(
      `/api/his/v1/patients/${visitA.patientId}/clinical-fact-ledger?subjectKind=diagnostic-closure&subjectId=${closurePId}`,
      { headers: { cookie: doctorB.cookie } },
    )
    expect(bClosureRes.status, await bClosureRes.clone().text()).toBe(200)
    const bClosureLedger = clinicalFactLedgerSchema.parse(await bClosureRes.json())
    expect(bClosureLedger.subjectKind).toBe('diagnostic-closure')
    expect(bClosureLedger.subjectId).toBe(closurePId)

    const bPlanRes = await runtime.app.request(
      `/api/his/v1/patients/${visitA.patientId}/clinical-fact-ledger?subjectKind=care-plan&subjectId=${planPId}`,
      { headers: { cookie: doctorB.cookie } },
    )
    expect(bPlanRes.status, await bPlanRes.clone().text()).toBe(200)
    const bPlanLedger = clinicalFactLedgerSchema.parse(await bPlanRes.json())
    expect(bPlanLedger.subjectKind).toBe('care-plan')
    expect(bPlanLedger.subjectId).toBe(planPId)
  })

  it('P1-5: makeVisibleClinicalTool 在配置委托会话校验而 delegatedSessionId 为空时 fail-closed 返回 401 AGENT_AUTH_CONTEXT_EXPIRED', async () => {
    const runtime = await createManagedRuntime({
      mockResponder: (context) => {
        const last = context.messages[context.messages.length - 1]
        if (last?.role === 'user') {
          return fauxAssistantMessage([
            fauxToolCall('read_visible_case_summary', {}, { id: `call-visible-${context.messages.length}` }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([fauxText('已完成临床只读检查。')])
      },
    })
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', DEMO_PASSWORD)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)

    const visitA = await createPatientAndStartOutpatientVisit({
      runtime,
      registrarCookie,
      triageCookie,
      doctorCookie: doctorACookie,
      name: '合成委托患者庚',
      mrn: 'MRN-DELEG-001',
    })

    const waitForIdle = async (cookie: string, sessionId: string) => {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
          headers: { cookie },
        })
        expect(res.status).toBe(200)
        const detail = agentSessionDetailSchema.parse(await res.json())
        if (
          detail.session.status === 'idle'
          && detail.messages.some(m => m.role === 'assistant' && m.blocks.some(b => b.type === 'tool-call' && b.name === 'read_visible_case_summary'))
        ) {
          return detail
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`Timed out waiting for session ${sessionId} to become idle`)
    }

    // 1. Normal HTTP-created session (has delegatedSessionId) succeeds
    const normalCreateRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorACookie, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ caseId: visitA.caseId, encounterId: visitA.encounterId }),
    })
    expect(normalCreateRes.status).toBe(201)
    const normalSession = agentSessionDetailSchema.parse(await normalCreateRes.json())
    const normalSendRes = await runtime.app.request(`/api/agents/sessions/${normalSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorACookie,
        origin: ORIGIN,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '读取当前病例可见摘要' }),
    })
    expect(normalSendRes.status).toBe(202)
    const normalIdle = await waitForIdle(doctorACookie, normalSession.session.sessionId)
    const normalTool = normalIdle.messages
      .flatMap(m => m.blocks)
      .find(b => b.type === 'tool-call' && b.name === 'read_visible_case_summary')
    expect(normalTool?.type).toBe('tool-call')
    if (normalTool?.type === 'tool-call') {
      expect(normalTool.status).toBe('done')
      expect(normalTool.output).toContain('合成委托患者庚')
    }

    // 2. Legacy / unbackfilled session with delegatedSessionId === null -> MUST fail-closed with 401 AGENT_AUTH_CONTEXT_EXPIRED
    const ctxA = await runtime.identity.resolveSessionContext(new Headers({ cookie: doctorACookie }))
    const legacySession = await runtime.agentSessions.createClinicianSession(ctxA.actor, {
      caseId: visitA.caseId,
      encounterId: visitA.encounterId,
      title: '缺少委托会话的历史对话',
    })
    await runtime.agentSessions.sendClinicianMessage(
      ctxA.actor,
      legacySession.session.sessionId,
      { content: '读取当前病例可见摘要' },
      new Headers({ origin: ORIGIN, [LLM_RUNTIME_HEADERS.mode]: 'mock' }),
    )
    const legacyIdle = await waitForIdle(doctorACookie, legacySession.session.sessionId)
    const legacyTool = legacyIdle.messages
      .flatMap(m => m.blocks)
      .find(b => b.type === 'tool-call' && b.name === 'read_visible_case_summary')
    expect(legacyTool?.type).toBe('tool-call')
    if (legacyTool?.type === 'tool-call') {
      expect(legacyTool.status).toBe('error')
      expect(legacyTool.output).not.toContain('合成委托患者庚')
      const parsedErr = z.object({
        status: z.literal(401),
        error: z.object({ code: z.literal('AGENT_AUTH_CONTEXT_EXPIRED') }),
      }).parse(JSON.parse(legacyTool.output ?? '{}'))
      expect(parsedErr.status).toBe(401)
    }
  })

  it('同类排查 (lakehouse): POST /api/data/v1/lakehouse/research/export.csv 服务端查询患者严格按 AccessJudgmentPort 过滤', async () => {
    const runtime = await createManagedRuntime({ extraModules: ['lakehouse'] })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', DEMO_PASSWORD)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', DEMO_PASSWORD)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', DEMO_PASSWORD)
    const doctorACookie = await signIn(runtime, 'doctor@demo.clinmesh.local', DEMO_PASSWORD)
    await ensureDepartmentOrganization(runtime, 'department-general-medicine', '全科门诊')
    const doctorB = await createActivatedOutpatientDoctor({
      runtime,
      adminCookie,
      departmentId: 'department-general-medicine',
      displayName: '周六医生',
      email: 'doctor-b-lh@demo.clinmesh.local',
      password: 'Doctor-B-Lh-2026!',
    })

    const visitA = await createPatientAndStartOutpatientVisit({
      runtime,
      registrarCookie,
      triageCookie,
      doctorCookie: doctorACookie,
      name: '科研患者甲',
      mrn: 'MRN-LH-A-001',
    })
    const visitB = await createPatientAndStartOutpatientVisit({
      runtime,
      registrarCookie,
      triageCookie,
      doctorCookie: doctorB.cookie,
      name: '科研患者乙',
      mrn: 'MRN-LH-B-002',
    })

    const exportCsv = async (cookie: string, body: Record<string, unknown>) => {
      const res = await runtime.app.request('/api/data/v1/lakehouse/research/export.csv', {
        method: 'POST',
        headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(res.status, await res.clone().text()).toBe(200)
      return res.text()
    }

    // Doctor B sees ONLY Patient B, never Patient A
    const docBCsv = await exportCsv(doctorB.cookie, {})
    expect(docBCsv).toContain(visitB.patientId)
    expect(docBCsv).not.toContain(visitA.patientId)
    expect(docBCsv).not.toContain('科研患者甲')

    // Doctor B explicitly requesting Patient A's ID gets 0 patient rows
    const docBSelectedACsv = await exportCsv(doctorB.cookie, { selectedIds: [visitA.patientId] })
    expect(docBSelectedACsv).not.toContain(visitA.patientId)

    // Doctor A sees ONLY Patient A, never Patient B
    const docACsv = await exportCsv(doctorACookie, {})
    expect(docACsv).toContain(visitA.patientId)
    expect(docACsv).not.toContain(visitB.patientId)
    expect(docACsv).not.toContain('科研患者乙')

    // Admin and Registrar get 0 clinical patients when exporting from FHIR
    const adminCsv = await exportCsv(adminCookie, {})
    expect(adminCsv).not.toContain(visitA.patientId)
    expect(adminCsv).not.toContain(visitB.patientId)

    const registrarCsv = await exportCsv(registrarCookie, {})
    expect(registrarCsv).not.toContain(visitA.patientId)
    expect(registrarCsv).not.toContain(visitB.patientId)
  })
})
