import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apiErrorSchema, billingQueueSchema, doctorCaseDetailSchema, doctorQueueSchema, sessionContextResponseSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import {
  authoredCasePackPrepareResponseSchema,
  coronaryActiveRunSchema,
  coronaryVersion,
  type CoronarySelection,
} from '@clinmesh/contracts/inpatient-pci-data'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { describe, expect, it } from 'vitest'
import { signIn } from './fixtures/imaging-scenario.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

function createHelpers(runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>) {
  const getJson = async (path: string, cookie: string) => {
    const response = await runtime.app.request(path, { headers: { cookie } })
    return { response, json: await response.json() }
  }
  const request = (path: string, cookie: string, body: unknown, method = 'POST', key: string = randomUUID()) =>
    runtime.app.request(path, {
      method,
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://localhost',
        'idempotency-key': key,
      },
    })
  return { getJson, request }
}

describe('T06 黄金案例继续上次与重新开始（DR-11）', () => {
  it('DR-11 同一医生同例只保留一个进行中体验，支持继续上次、无未完成事项直接重开归档且旧记录可查不删、不产生同名重复患者', async (context) => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-t06-resume-'))
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
      databasePath: join(root, 'test.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const admin = await signIn(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { getJson, request } = createHelpers(runtime)
    const scenario = scenarioStateSchema.parse((await getJson('/api/sim/v1/scenario-runs/current', admin)).json)

    const selection1: CoronarySelection = {
      draftId: 'chest-b',
      version: coronaryVersion,
      runId: randomUUID(),
      previsitMode: 'ai',
      participation: 'ai',
      handoff: 'automatic',
    }
    const prep1Res = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: selection1 },
    })
    expect(prep1Res.status, await prep1Res.clone().text()).toBe(200)
    const prep1 = authoredCasePackPrepareResponseSchema.parse(await prep1Res.json()).data
    const firstCaseId = prep1.handoff!.outpatientCaseId!

    // 查询进行中体验：林婉清仅 1 条，无未完成事项
    const active1 = await getJson('/api/sim/v1/synthetic-cases/golden-pack/active', doctor)
    expect(active1.response.status).toBe(200)
    const activeRuns1 = coronaryActiveRunSchema.array().parse(active1.json)
    expect(activeRuns1).toHaveLength(1)
    expect(activeRuns1[0]).toMatchObject({
      draftId: 'chest-b',
      patientName: '林婉清',
      outpatientCaseId: firstCaseId,
      encounterStatus: 'awaiting-doctor',
      reportedCount: 0,
      pendingItems: [],
    })

    // 同一医生再次选择同一病例但不传 restart：拒绝重复创建（继续上次语义），队列无同名重复患者
    const duplicateSelection: CoronarySelection = { ...selection1, runId: randomUUID() }
    const dupRes = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: duplicateSelection },
    })
    expect(dupRes.status).toBe(409)
    const dupErr = apiErrorSchema.parse(await dupRes.json())
    expect(dupErr.error.code).toBe('GOLDEN_CASE_ALREADY_ACTIVE')
    expect(dupErr.error.details).toMatchObject({
      activeRun: {
        draftId: 'chest-b',
        outpatientCaseId: firstCaseId,
      },
    })

    // 继续上次：读取原 selection 或直接访问原门诊病例仍完整可用
    const resumedDetail = await getJson(`/api/his/v1/doctor/cases/${firstCaseId}`, doctor)
    expect(resumedDetail.response.status).toBe(200)
    const queueBeforeRestart = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue', doctor)).json)
    expect(queueBeforeRestart.items.filter(item => item.patient.name === '林婉清')).toHaveLength(1)

    // 无未完成事项时显式重新开始：结束并归档旧体验，创建新体验
    const selection2: CoronarySelection = { ...selection1, runId: randomUUID() }
    const restartRes = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: selection2, restart: true },
    })
    expect(restartRes.status, await restartRes.clone().text()).toBe(200)
    const prep2 = authoredCasePackPrepareResponseSchema.parse(await restartRes.json()).data
    const secondCaseId = prep2.handoff!.outpatientCaseId!
    expect(secondCaseId).not.toBe(firstCaseId)

    // 活动队列仅剩新体验，不再产生同名重复患者
    const queueAfterRestart = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue', doctor)).json)
    expect(queueAfterRestart.items.filter(item => item.patient.name === '林婉清')).toHaveLength(1)
    expect(queueAfterRestart.items.some(item => item.caseId === secondCaseId)).toBe(true)
    expect(queueAfterRestart.items.some(item => item.caseId === firstCaseId)).toBe(false)

    // 进行中列表只保留新的 1 条
    const active2 = coronaryActiveRunSchema.array().parse((await getJson('/api/sim/v1/synthetic-cases/golden-pack/active', doctor)).json)
    expect(active2).toHaveLength(1)
    expect(active2[0]!.outpatientCaseId).toBe(secondCaseId)

    // 旧记录归档可查、不删除
    const archived = coronaryActiveRunSchema.array().parse((await getJson('/api/sim/v1/synthetic-cases/golden-pack/archived', doctor)).json)
    expect(archived).toContainEqual(expect.objectContaining({
      draftId: 'chest-b',
      outpatientCaseId: firstCaseId,
      stage: 'ended',
    }))
    const oldCaseStillReadable = await getJson(`/api/his/v1/doctor/cases/${firstCaseId}`, doctor)
    expect(oldCaseStillReadable.response.status).toBe(200)
  }, 60_000)

  it('DR-11 重新开始存在待签署病历或在途检查时先列出未完成事项并要求确认，确认后才归档重开', async (context) => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-t06-pending-'))
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
      databasePath: join(root, 'test.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const admin = await signIn(runtime)
    const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { getJson, request } = createHelpers(runtime)
    const scenario = scenarioStateSchema.parse((await getJson('/api/sim/v1/scenario-runs/current', admin)).json)

    const selection1: CoronarySelection = {
      draftId: 'chest-b',
      version: coronaryVersion,
      runId: randomUUID(),
      previsitMode: 'ai',
      participation: 'ai',
      handoff: 'automatic',
    }
    const prep1Res = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: selection1 },
    })
    expect(prep1Res.status, await prep1Res.clone().text()).toBe(200)
    const firstCaseId = authoredCasePackPrepareResponseSchema.parse(await prep1Res.json()).data.handoff!.outpatientCaseId!

    // 接诊并签署第 1 版病历与诊断，满足开单前提
    const waiting = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue?view=waiting', doctor)).json)
    const visit = waiting.items.find(item => item.caseId === firstCaseId)!
    const startRes = await request(`/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`, doctor, {
      expectedVersions: { [`Encounter/${visit.encounterId}`]: visit.encounterVersion, [`Task/${visit.taskId}`]: visit.taskVersion },
      input: {},
    })
    expect(startRes.status, await startRes.clone().text()).toBe(200)

    const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctor, visit.caseId, {
      diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease',
    })

    // 1) 创建未签署的第 2 版门诊病历修订草稿
    const detailAfterSign = doctorCaseDetailSchema.parse((await getJson(`/api/his/v1/doctor/cases/${visit.caseId}`, doctor)).json)
    const currentDoc = detailAfterSign.clinicalDocument!.signed.at(-1)!.content
    const draftDocRes = await request(`/api/his/v1/encounters/${visit.encounterId}/clinical-document/draft`, doctor, {
      expectedVersions: { [`Encounter/${visit.encounterId}`]: detailAfterSign.encounter.versionId },
      input: {
        expectedDraftVersion: detailAfterSign.clinicalDocument?.draft?.version ?? 0,
        document: {
          ...currentDoc,
          assessment: `${currentDoc.assessment}；待结合血脂结果进一步评估`,
        },
      },
    }, 'PUT')
    expect(draftDocRes.status, await draftDocRes.clone().text()).toBe(200)

    // 2) 开立一项在途检查（12 导联心电图，尚未回报）
    const examPath = `/api/his/v1/encounters/${visit.encounterId}/examination-request`
    const examDraftRes = await request(`${examPath}/draft`, doctor, {
      expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
      input: {
        expectedDraftVersion: 0,
        indication: '活动后胸闷评估心电图',
        serviceId: 'examination-ecg-12-lead',
      },
    }, 'PUT')
    expect(examDraftRes.status, await examDraftRes.clone().text()).toBe(200)
    const examDraftVersion = (await examDraftRes.json()).data.draftVersion
    const examIssueRes = await request(`${examPath}/actions/issue`, doctor, {
      expectedVersions: { [`Encounter/${visit.encounterId}`]: gate.encounterVersion },
      input: { expectedDraftVersion: examDraftVersion },
    })
    expect(examIssueRes.status, await examIssueRes.clone().text()).toBe(200)

    // 查询进行中体验，应列出“门诊病历第 2 版 · 未签署”和在途检查
    const activeRuns = coronaryActiveRunSchema.array().parse((await getJson('/api/sim/v1/synthetic-cases/golden-pack/active', doctor)).json)
    expect(activeRuns).toHaveLength(1)
    expect(activeRuns[0]!.encounterStatus).toBe('in-progress')
    expect(activeRuns[0]!.pendingItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'clinical-document', title: '门诊病历第 2 版', statusLabel: '未签署' }),
      expect.objectContaining({ kind: 'investigation', title: expect.stringContaining('心电图') }),
    ]))

    // 仅传 restart=true 未确认 pending：必须拒绝（409）并返回未完成事项列表，且旧体验原样保留
    const selection2: CoronarySelection = { ...selection1, runId: randomUUID() }
    const needConfirmRes = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: selection2, restart: true },
    })
    expect(needConfirmRes.status).toBe(409)
    const needConfirmErr = apiErrorSchema.parse(await needConfirmRes.json())
    expect(needConfirmErr.error.code).toBe('GOLDEN_CASE_RESTART_CONFIRMATION_REQUIRED')
    expect(needConfirmErr.error.details?.pendingItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'clinical-document', title: '门诊病历第 2 版', statusLabel: '未签署' }),
      expect.objectContaining({ kind: 'investigation', title: expect.stringContaining('心电图') }),
    ]))
    const queueStillOld = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue', doctor)).json)
    expect(queueStillOld.items.some(item => item.caseId === firstCaseId)).toBe(true)

    const cashier = await signIn(runtime, 'cashier@demo.clinmesh.local')
    const bills = async () => billingQueueSchema.parse((await getJson(
      '/api/his/v1/billing/queue?category=examination&status=pending', cashier,
    )).json)
    expect(await bills()).toMatchObject({ total: 1, items: [{ caseId: firstCaseId }] })

    // 确认后（restart=true, confirmPending=true）：结束归档旧体验并启动新体验
    const confirmedRes = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
      input: {
        expectedEpoch: scenario.epoch,
        journey: 'coronary-outpatient',
        selection: selection2,
        restart: true,
        confirmPending: true,
      },
    })
    expect(confirmedRes.status, await confirmedRes.clone().text()).toBe(200)
    const secondCaseId = authoredCasePackPrepareResponseSchema.parse(await confirmedRes.json()).data.handoff!.outpatientCaseId!
    expect(secondCaseId).not.toBe(firstCaseId)

    expect(await bills()).toMatchObject({ total: 0, items: [] })
    const queueAfterConfirm = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue', doctor)).json)
    expect(queueAfterConfirm.items.filter(item => item.patient.name === '林婉清')).toHaveLength(1)
    expect(queueAfterConfirm.items.some(item => item.caseId === secondCaseId)).toBe(true)
    expect(queueAfterConfirm.items.some(item => item.caseId === firstCaseId)).toBe(false)

    // 旧记录仍可查（含原病历与检查申请），未删除
    const oldDetail = await getJson(`/api/his/v1/doctor/cases/${firstCaseId}`, doctor)
    expect(oldDetail.response.status).toBe(200)
    expect(oldDetail.json.examinationRequests.requests).toHaveLength(1)
  }, 60_000)

  it('DR-11 重新开始只结束当前病例不触碰其他病例，不同医生并发体验同一病例各自独立', async (context) => {
    const root = await mkdtemp(join(tmpdir(), 'clinmesh-t06-isolation-'))
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'synthetic-auth-key-at-least-32-characters',
      cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
      databasePath: join(root, 'test.sqlite'),
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    context.onTestFinished(async () => {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    })

    const admin = await signIn(runtime)
    const doctorA = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { getJson, request } = createHelpers(runtime)

    // 创建第二位独立门诊医生（医生乙）
    const createdDocB = await request('/api/his/v1/identity/staff-accounts', admin, {
      input: {
        displayName: '合成门诊医生乙',
        email: 'doctor-b@demo.clinmesh.local',
        roleAssignments: [{ roleCode: 'outpatient-doctor', departmentId: 'organization-clinmesh' }],
      },
    })
    expect(createdDocB.status, await createdDocB.clone().text()).toBe(200)
    const { activationCode } = createStaffAccountResponseSchema.parse(await createdDocB.json()).data
    expect((await request('/api/auth/staff-activation/complete', '', {
      activationCode,
      password: 'Synthetic-Demo-Password-2026!',
    })).status).toBe(200)
    const doctorB = await signIn(runtime, 'doctor-b@demo.clinmesh.local')

    const scenario = scenarioStateSchema.parse((await getJson('/api/sim/v1/scenario-runs/current', admin)).json)

    // 医生甲同时开启病例一（chest-a）和病例二（chest-b）
    const docACaseA: CoronarySelection = {
      draftId: 'chest-a', version: coronaryVersion, runId: randomUUID(),
      previsitMode: 'ai', participation: 'ai', handoff: 'automatic',
    }
    const docACaseB: CoronarySelection = {
      draftId: 'chest-b', version: coronaryVersion, runId: randomUUID(),
      previsitMode: 'ai', participation: 'ai', handoff: 'automatic',
    }
    // 医生乙同时开启病例一（chest-a）
    const docBCaseA: CoronarySelection = {
      draftId: 'chest-a', version: coronaryVersion, runId: randomUUID(),
      previsitMode: 'ai', participation: 'ai', handoff: 'automatic',
    }

    const resAA = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: docACaseA },
    })
    expect(resAA.status, await resAA.clone().text()).toBe(200)
    const caseIdAA = authoredCasePackPrepareResponseSchema.parse(await resAA.json()).data.handoff!.outpatientCaseId!

    const resAB = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: docACaseB },
    })
    expect(resAB.status, await resAB.clone().text()).toBe(200)
    const caseIdAB = authoredCasePackPrepareResponseSchema.parse(await resAB.json()).data.handoff!.outpatientCaseId!

    const resBA = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorB, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: docBCaseA },
    })
    expect(resBA.status, await resBA.clone().text()).toBe(200)
    const caseIdBA = authoredCasePackPrepareResponseSchema.parse(await resBA.json()).data.handoff!.outpatientCaseId!

    // 跨病例不受影响：开启 chest-b 后，医生甲的 chest-a 仍保持进行中
    const activeA = coronaryActiveRunSchema.array().parse((await getJson('/api/sim/v1/synthetic-cases/golden-pack/active', doctorA)).json)
    expect(activeA.map(r => r.draftId).sort()).toEqual(['chest-a', 'chest-b'])
    expect(activeA.find(r => r.draftId === 'chest-a')!.outpatientCaseId).toBe(caseIdAA)
    expect(activeA.find(r => r.draftId === 'chest-b')!.outpatientCaseId).toBe(caseIdAB)

    // 多人并发队列隔离：医生甲队列只见自己的两例，医生乙队列只见自己的 1 例
    const queueA = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue', doctorA)).json)
    const queueB = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue', doctorB)).json)
    expect(queueA.items.map(i => i.caseId)).toContain(caseIdAA)
    expect(queueA.items.map(i => i.caseId)).toContain(caseIdAB)
    expect(queueA.items.map(i => i.caseId)).not.toContain(caseIdBA)
    expect(queueB.items.map(i => i.caseId)).toContain(caseIdBA)
    expect(queueB.items.map(i => i.caseId)).not.toContain(caseIdAA)
    expect(queueB.items.map(i => i.caseId)).not.toContain(caseIdAB)
    expect(caseIdBA).not.toBe(caseIdAA)

    // 医生甲重新开始病例一（chest-a）
    const docACaseARestart: CoronarySelection = { ...docACaseA, runId: randomUUID() }
    const restartAARes = await request('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctorA, {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: docACaseARestart, restart: true },
    })
    expect(restartAARes.status, await restartAARes.clone().text()).toBe(200)
    const caseIdAANew = authoredCasePackPrepareResponseSchema.parse(await restartAARes.json()).data.handoff!.outpatientCaseId!
    expect(caseIdAANew).not.toBe(caseIdAA)

    // 验证：
    // 1) 医生甲的 chest-a 已替换为新例，旧 chest-a 归档
    // 2) 医生甲的 chest-b 完全不受影响
    // 3) 医生乙的 chest-a 完全不受影响
    const activeAAfter = coronaryActiveRunSchema.array().parse((await getJson('/api/sim/v1/synthetic-cases/golden-pack/active', doctorA)).json)
    expect(activeAAfter.find(r => r.draftId === 'chest-a')!.outpatientCaseId).toBe(caseIdAANew)
    expect(activeAAfter.find(r => r.draftId === 'chest-b')!.outpatientCaseId).toBe(caseIdAB)

    const activeBAfter = coronaryActiveRunSchema.array().parse((await getJson('/api/sim/v1/synthetic-cases/golden-pack/active', doctorB)).json)
    expect(activeBAfter).toHaveLength(1)
    expect(activeBAfter[0]!.outpatientCaseId).toBe(caseIdBA)

    const queueAAfter = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue', doctorA)).json)
    expect(queueAAfter.items.map(i => i.caseId)).toContain(caseIdAANew)
    expect(queueAAfter.items.map(i => i.caseId)).toContain(caseIdAB)
    expect(queueAAfter.items.map(i => i.caseId)).not.toContain(caseIdAA)
    expect(queueAAfter.items.filter(i => i.patient.name === '沈明辉')).toHaveLength(1)

    const queueBAfter = doctorQueueSchema.parse((await getJson('/api/his/v1/doctor/queue', doctorB)).json)
    expect(queueBAfter.items.map(i => i.caseId)).toContain(caseIdBA)
    expect(queueBAfter.items.filter(i => i.patient.name === '沈明辉')).toHaveLength(1)
  }, 60_000)
})

it('同账号两窗口只创建一轮，旧交接跨岗恢复并显式保留，跨午夜新开与重置世代隔离', async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-recover-'))
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost',
    authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
    databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const admin = await signIn(runtime)
  const { getJson, request } = createHelpers(runtime)
  const scenario = async () => scenarioStateSchema.parse((await getJson('/api/sim/v1/scenario-runs/current', admin)).json)
  const initial = await scenario()
  const path = '/api/sim/v1/synthetic-cases/golden-pack'
  const start = (restart = false) => {
    const selection: CoronarySelection = {
      draftId: 'chest-a', version: coronaryVersion, runId: randomUUID(),
      previsitMode: 'ai', participation: 'ai', handoff: 'automatic',
    }
    return request(path + '/prepare', admin, {
      input: { expectedEpoch: initial.epoch, journey: 'coronary-outpatient', selection, restart },
    }, 'POST', selection.runId)
  }
  const starts = await Promise.all([start(), start()])
  expect(starts.map(item => item.status).sort()).toEqual([200, 409])
  const active = async () => coronaryActiveRunSchema.array().parse((await getJson(path + '/active', admin)).json)
  const first = (await active())[0]!
  expect(first.registrationId).toBeTruthy()
  const db = runtime.database.driver
  db.prepare('DELETE FROM coronary_visit_date WHERE case_id=?').run(first.caseId)
  const session = sessionContextResponseSchema.parse((await getJson('/api/auth/context', admin)).json)
  const { workspaceId, epoch, scenarioRunId, actorId } = session.actor
  const doctor = { workspaceId, epoch, scenarioRunId, actorId, roleCode: 'outpatient-doctor', practitionerRoleId: 'practitioner-role-outpatient-doctor' }
  expect(runtime.scenarioData.activeGoldenCases(doctor)).toEqual([first])
  expect(runtime.scenarioData.readGoldenCasePack(doctor, first.selection).handoff?.registrationId).toBe(first.registrationId)
  runtime.workflow.businessClock.advanceTo(doctor, '2026-08-25T00:00:00.001+08:00')
  expect((await start(true)).status).toBe(200)
  const next = (await active())[0]!
  expect(db.prepare('SELECT visit_date FROM registration WHERE registration_id=?').get(next.registrationId))
    .toEqual({ visit_date: '2026-08-25' })
  // Simulate an upgraded world where the older handoff escaped archival.
  db.prepare("UPDATE coronary_handoff SET stage='doctor' WHERE case_id=?").run(first.caseId)
  expect((await active()).map(run => run.caseId)).toEqual([next.caseId, first.caseId])
  const count = () => db.prepare('SELECT COUNT(*) AS total FROM registration').get()
  const before = count()
  expect((await start(true)).status).toBe(409)
  const keep = (archiveOtherCaseIds: string[]) => request(path + '/end', admin, {
    input: { expectedEpoch: initial.epoch, selection: first.selection, archiveOtherCaseIds },
  })
  expect((await keep([first.caseId])).status).toBe(409)
  expect((await keep([next.caseId])).status).toBe(200)
  expect(await active()).toEqual([first])
  expect(count()).toEqual(before)
  const resetWorld = () => request('/api/sim/v1/scenario-runs/' + initial.scenarioRunId + '/actions/reset', admin,
    { clearPatientLibrary: false })
  expect((await resetWorld()).status).toBe(409)
  expect((await request(path + '/end', admin, {
    input: { expectedEpoch: initial.epoch, selection: first.selection },
  })).status).toBe(200)
  expect((await resetWorld()).status).toBe(200)
  const reset = await scenario()
  expect(reset.epoch).not.toBe(initial.epoch)
  expect(Date.parse(reset.virtualTime)).toBe(Date.parse('2026-08-24T01:00:00Z'))
  expect(await active()).toEqual([])
})
