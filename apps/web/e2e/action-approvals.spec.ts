import { randomUUID } from 'node:crypto'
import {
  agentActionApproveInputSchema,
  agentActionProposeResponseSchema,
  agentWriteApprovalReadResponseSchema,
  type AgentActionProposal,
} from '@clinmesh/contracts/agent-actions'
import {
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import { pendingInpatientAction } from '../src/features/inpatient/pending-action.fixture.ts'
import { expect, test } from './fixtures.ts'

test('门诊同患者两次就诊分别核对提议、拒绝单项并保留混合审批结果', async ({ page, browserApp }) => {
  const patient = { id: 'synthetic-patient', identifier: 'SYNTHETIC-893', name: '合成审批患者', gender: 'male', synthetic: true, versionId: '1' }
  const nextPatient = { ...patient, id: 'patient-2', identifier: 'SYNTHETIC-894', name: '合成审批患者乙' }
  const cases = ['visit-A', 'visit-B', 'visit-C'].map(caseId => doctorCaseDetailSchema.parse({
    caseId, patient: caseId === 'visit-C' ? nextPatient : patient, registrationNumber: null, allergies: [], consultation: { turns: [], version: 1 },
    encounter: { id: `encounter-${caseId}`, status: 'in-progress', versionId: '1' },
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
    presentation: { chiefComplaint: '发热', summary: '发热', vitalSigns: { temperatureC: 38.2, pulseBpm: 102, respirationBpm: 20, bloodPressure: { systolicMmHg: 118, diastolicMmHg: 76 }, oxygenSaturationPct: 98 } },
    priorFacts: [], status: 'first-visit', taskId: `task-${caseId}`, taskVersion: '1',
  }))
  await page.route('**/api/his/v1/doctor/queue?*', route => route.fulfill({ json: doctorQueueSchema.parse({
    items: cases.map(detail => ({ ...detail, encounterId: detail.encounter.id, encounterVersion: '1' })),
    page: 1, pageSize: 20, total: cases.length, hasNextPage: false,
  }) }))
  await page.route('**/api/his/v1/doctor/cases/visit-*', route => route.fulfill({
    json: cases.find(item => route.request().url().endsWith(item.caseId)),
  }))
  await page.route('**/api/his/v1/clinical-changesets?*', route => route.fulfill({
    json: { subjectKind: 'outpatient', subjectId: new URL(route.request().url()).searchParams.get('subjectId'), changeset: null },
  }))
  function action(target: string, subjectId: string, approvalMode: 'batch' | 'per-item' = 'batch'): AgentActionProposal {
    return {
      ...pendingInpatientAction({ patientId: patient.id, admissionId: subjectId, proposalId: randomUUID(),
        allowedRoles: ['outpatient-doctor'], executionIdempotencyKey: randomUUID() }),
      ownerModule: 'outpatient', operationSummary: '随访提醒', operationId: 'outpatient.follow-up',
      commandOperation: 'outpatient.follow-up', input: { target }, rationale: `核实${target}记录`, approvalMode,
      subjectKind: subjectId === patient.id ? 'patient' : 'outpatient', subjectId,
    }
  }
  const first = action('血压', 'visit-A'), second = action('体温', 'visit-A')
  const individual = action('体重', patient.id, 'per-item'), other = action('心率', 'visit-B')
  const next = { ...action('血氧', 'visit-C'), patientId: nextPatient.id }
  let pending = [first, other, second, individual]
  const approved: string[][] = [], rejected: string[] = []
  await page.route('**/api/his/v1/agent-actions/proposals?*', route => {
    const params = new URL(route.request().url()).searchParams
    const patientId = params.get('patientId')
    expect([patient.id, nextPatient.id]).toContain(patientId)
    expect(params.get('status')).toBe('pending')
    const items = patientId === nextPatient.id ? [next] : pending
    return route.fulfill({ json: { items, total: items.length, limit: 100, offset: 0 } })
  })
  await page.route('**/agent-actions/proposals/*/actions/reject', route => {
    rejected.push(new URL(route.request().url()).pathname)
    pending = [first, second, other]
    return route.fulfill({ json: { requestId: 'reject', auditId: 'audit', effects: [], warnings: [],
      data: { proposal: { ...individual, status: 'rejected' } } } })
  })
  await page.route('**/agent-actions/proposals/actions/approve', route => {
    approved.push(agentActionApproveInputSchema.parse(route.request().postDataJSON().input).proposalIds)
    pending = [other]
    return route.fulfill({ json: { requestId: 'approve', auditId: 'audit', effects: [], warnings: [], data: { results: [
      { proposalId: second.proposalId, ok: false, proposal: { ...second, status: 'failed' },
        error: { code: 'VERSION_CONFLICT', message: '内部执行信息', httpStatus: 409 } },
      { proposalId: first.proposalId, ok: true, proposal: { ...first, status: 'executed' }, error: null },
    ] } } })
  })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: '待批准 3', exact: true }).click()
  const drawer = page.locator('[data-changeset-approvals-drawer]')
  await expect(drawer.getByText('随访提醒', { exact: true })).toHaveCount(3)
  await expect(drawer).not.toContainText('心率')
  async function checkRow(item: AgentActionProposal, scope: string, target: string) {
    const row = drawer.locator(`[data-agent-action-proposal-id="${item.proposalId}"]`)
    await expect(row.getByText(scope, { exact: true })).toBeVisible()
    await expect(row.getByText(`参数 · target = "${target}"`, { exact: true })).toBeVisible()
    await expect(row.getByText(`理由 · 核实${target}记录`, { exact: true })).toBeVisible()
  }
  await checkRow(first, '当前就诊 · visit-A', '血压')
  await checkRow(second, '当前就诊 · visit-A', '体温')
  await checkRow(individual, '患者级 · synthetic-patient', '体重')
  await page.locator('[data-agent-selection="visit-B"]').click()
  await expect(page.getByRole('button', { name: '待批准 2', exact: true })).toBeVisible()
  await expect(drawer).toHaveCount(0)
  await page.getByRole('button', { name: '待批准 2', exact: true }).click()
  await checkRow(other, '当前就诊 · visit-B', '心率')
  await checkRow(individual, '患者级 · synthetic-patient', '体重')
  await expect(drawer).not.toContainText('visit-A')
  await page.locator('[data-agent-selection="visit-A"]').click()
  await page.getByRole('button', { name: '待批准 3', exact: true }).click()
  await expect(drawer.getByRole('button', { name: '全部批准（2）' })).toBeVisible()
  await drawer.getByRole('listitem').filter({ hasText: '患者级' }).getByRole('button', { name: '拒绝' }).click()
  await expect(page.getByText('已拒绝', { exact: true })).toBeVisible()
  expect(rejected).toEqual([`/api/his/v1/agent-actions/proposals/${individual.proposalId}/actions/reject`])
  await drawer.getByRole('button', { name: '全部批准（2）' }).click()
  await expect(drawer).toHaveCount(0)
  const failure = page.getByRole('listitem').filter({ hasText: '记录版本变化' })
  await expect(failure).toContainText('核实体温记录')
  await expect(page.getByRole('listitem').filter({ hasText: '已执行' })).toContainText('核实血压记录')
  await expect(page.getByText(/内部执行信息/)).toHaveCount(0)
  await page.locator('[data-agent-selection="visit-C"]').click()
  await expect(page.getByRole('heading', { name: nextPatient.name, exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '待批准 1', exact: true })).toBeVisible()
  await expect(drawer).toHaveCount(0)
  await expect(page.getByText('审批结果', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '待批准 1', exact: true }).click()
  await checkRow(next, '当前就诊 · visit-C', '血氧')
  await expect(drawer.getByRole('listitem')).toHaveCount(1)
  expect(approved).toEqual([[first.proposalId, second.proposalId]])
})

test('住院同患者多次住院真实审批隔离、单项拒绝、批量混合结果及切换主体清空反馈', async ({ page, browserApp }) => {
  const signInApi = async (email: string) => {
    const res = await browserApp.runtime.app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: browserApp.origin },
      body: JSON.stringify({ email, password: browserApp.password }),
    })
    expect(res.status).toBe(200)
    const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).not.toBe('')
    return cookie
  }

  const adminCookie = await signInApi('admin@demo.clinmesh.local')
  const registrarCookie = await signInApi('registrar@demo.clinmesh.local')
  const wardNurseCookie = await signInApi('ward-nurse@demo.clinmesh.local')
  const inpatientDoctorCookie = await signInApi('inpatient-doctor@demo.clinmesh.local')

  // 1. 管理员配置 handoff 为 batch、todo.act 为 per-item，并签发住院提议外部智能体授权
  const readSettingsRes = await browserApp.runtime.app.request('/api/his/v1/admin/agent-write-approval', {
    headers: { cookie: adminCookie, 'x-clinmesh-practitioner-role': 'practitioner-role-administrator' },
  })
  expect(readSettingsRes.status).toBe(200)
  const settings = agentWriteApprovalReadResponseSchema.parse(await readSettingsRes.json())
  const updateSettingsRes = await browserApp.runtime.app.request('/api/his/v1/admin/agent-write-approval', {
    method: 'PUT',
    headers: {
      cookie: adminCookie,
      origin: browserApp.origin,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
    },
    body: JSON.stringify({
      expectedAssemblyVersion: settings.assemblyVersion,
      operations: {
        'inpatient.drg.reservation.create': 'batch',
        'inpatient.drg.review.todo.act': 'per-item',
      },
    }),
  })
  expect(updateSettingsRes.status, await updateSettingsRes.clone().text()).toBe(200)

  const doctorCtxRes = await browserApp.runtime.app.request('/api/auth/context', {
    headers: { cookie: inpatientDoctorCookie },
  })
  expect(doctorCtxRes.status).toBe(200)
  const doctorActor = sessionContextSchema.parse(await doctorCtxRes.json()).actor

  const adminHeaders = new Headers({
    cookie: adminCookie,
    origin: browserApp.origin,
    'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
  })
  const agentClient = await browserApp.runtime.identity.createAgentClient(
    adminHeaders,
    { name: `e2e-inpatient-approval-${randomUUID().slice(0, 8)}` },
    randomUUID(),
  )
  const agentGrant = await browserApp.runtime.identity.createAgentGrant(
    adminHeaders,
    {
      agentClientId: agentClient.agentClientId,
      operationIds: ['agent-action.propose', 'agent-action.list'],
      proposeOperationIds: ['inpatient.drg.reservation.create', 'inpatient.drg.review.todo.act'],
      practitionerRoleId: doctorActor.practitionerRoleId!,
      purpose: 'assist',
      ttlSeconds: 3_600,
    },
    randomUUID(),
  )

  // 2. 登记同患者两次住院（admissionA, admissionB）与异患者一次住院（admissionC）
  const createPatient = async (name: string) => {
    const res = await browserApp.runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        origin: browserApp.origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-clinmesh-practitioner-role': 'practitioner-role-registrar',
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: { name, gender: 'male', birthDate: '1974-05-20', identifier: `SYN-IP-APP-${randomUUID()}` },
      }),
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return createPatientResponseSchema.parse(await res.json()).data.patient
  }

  const admitAndReceive = async (patientId: string, bedId: string) => {
    const fhirRes = await browserApp.runtime.app.request(`/fhir/R5/Patient/${patientId}`, {
      headers: { cookie: registrarCookie, 'x-clinmesh-practitioner-role': 'practitioner-role-registrar' },
    })
    expect(fhirRes.status).toBe(200)
    const patientFhir = await fhirRes.json() as { meta: { versionId: string } }
    const admitRes = await browserApp.runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        origin: browserApp.origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-clinmesh-practitioner-role': 'practitioner-role-registrar',
      },
      body: JSON.stringify({
        input: {
          expectedEpoch: doctorActor.epoch,
          patientId,
          patientVersion: patientFhir.meta.versionId,
          admissionRoute: 'direct',
          wardId: 'ward-general',
          depositFen: 100000,
        },
      }),
    })
    expect(admitRes.status, await admitRes.clone().text()).toBe(200)
    const registered = inpatientCommandResponseSchema.parse(await admitRes.json()).data.admission
    const receiveRes = await browserApp.runtime.app.request(`/api/his/v1/inpatient/admissions/${registered.id}/receive`, {
      method: 'POST',
      headers: {
        cookie: wardNurseCookie,
        origin: browserApp.origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-clinmesh-practitioner-role': 'practitioner-role-ward-nurse',
      },
      body: JSON.stringify({ input: { encounterVersion: registered.versionId, bedId } }),
    })
    expect(receiveRes.status, await receiveRes.clone().text()).toBe(200)
    return inpatientCommandResponseSchema.parse(await receiveRes.json()).data.admission
  }

  const samePatient = await createPatient('同患住院审批甲')
  const otherPatient = await createPatient('异患住院审批乙')
  const admissionA = await admitAndReceive(samePatient.id, 'bed-general-1')
  const admissionB = await admitAndReceive(samePatient.id, 'bed-general-2')
  const admissionC = await admitAndReceive(otherPatient.id, 'bed-general-3')

  const propose = async (
    operationId: 'inpatient.drg.reservation.create' | 'inpatient.drg.review.todo.act',
    input: Record<string, unknown>,
    rationale: string,
  ) => {
    const res = await browserApp.runtime.app.request('/api/his/v1/agent-actions/proposals', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${agentGrant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ input: { operationId, input, expectedVersions: {}, rationale } }),
    })
    expect(res.status, await res.clone().text()).toBe(200)
    return agentActionProposeResponseSchema.parse(await res.json()).data.proposal
  }

  const aBatch1 = await propose(
    'inpatient.drg.reservation.create',
    {
      admissionId: admissionA.id,
      encounterVersion: admissionA.versionId,
      materialId: 'hospital-material-balloon',
      catalogVersion: 1,
      quantity: 1,
      reason: '住院A首次耗材预留',
    },
    '核对住院A首条耗材预留',
  )
  const aBatch2 = await propose(
    'inpatient.drg.reservation.create',
    {
      admissionId: admissionA.id,
      encounterVersion: '999',
      materialId: 'hospital-material-catheter',
      catalogVersion: 1,
      quantity: 1,
      reason: '住院A次条旧版本耗材预留',
    },
    '核对住院A次条冲突预留',
  )
  const aPerItem = await propose(
    'inpatient.drg.review.todo.act',
    {
      admissionId: admissionA.id,
      todoId: 'todo-ip-a1',
      expectedTodoVersion: 1,
      expectedFingerprint: 'a'.repeat(64),
      action: 'recheck',
      note: '核对住院A待办',
    },
    '核对住院A单项拒绝',
  )
  const bBatch = await propose(
    'inpatient.drg.reservation.create',
    {
      admissionId: admissionB.id,
      encounterVersion: admissionB.versionId,
      materialId: 'hospital-material-balloon',
      catalogVersion: 1,
      quantity: 1,
      reason: '住院B独立耗材预留',
    },
    '核对住院B独立预留',
  )
  const cBatch = await propose(
    'inpatient.drg.reservation.create',
    {
      admissionId: admissionC.id,
      encounterVersion: admissionC.versionId,
      materialId: 'hospital-material-balloon',
      catalogVersion: 1,
      quantity: 1,
      reason: '异患住院C耗材预留',
    },
    '核对异患住院C预留',
  )

  // 3. 住院医生登录进入真实住院工作台
  await page.goto(`${browserApp.origin}/inpatient`)
  await page.getByLabel('账户邮箱').fill('inpatient-doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()

  // 同患者两次住院以住院号区分，异患者保持单名
  const btnA = page.getByRole('button', { name: `查看${samePatient.name}（${admissionA.inpatientNumber}）`, exact: true })
  const btnB = page.getByRole('button', { name: `查看${samePatient.name}（${admissionB.inpatientNumber}）`, exact: true })
  const btnC = page.getByRole('button', { name: `查看${otherPatient.name}`, exact: true })
  await expect(btnA).toBeVisible()
  await expect(btnB).toBeVisible()
  await expect(btnC).toBeVisible()

  // 选中住院 A：仅见住院 A 的 3 条提议，隔离住院 B 和住院 C
  await btnA.click()
  const drawer = page.locator('[data-changeset-approvals-drawer]')
  await page.getByRole('button', { name: '待批准 3', exact: true }).click()
  await expect(drawer.locator(`[data-agent-action-proposal-id="${aBatch1.proposalId}"]`)).toBeVisible()
  await expect(drawer.locator(`[data-agent-action-proposal-id="${aBatch2.proposalId}"]`)).toBeVisible()
  await expect(drawer.locator(`[data-agent-action-proposal-id="${aPerItem.proposalId}"]`)).toBeVisible()
  await expect(drawer).not.toContainText('核对住院B独立预留')
  await expect(drawer).not.toContainText('核对异患住院C预留')

  // 切换到同患者住院 B：抽屉收起，仅见住院 B 的 1 条提议
  await btnB.click()
  await expect(drawer).toHaveCount(0)
  await page.getByRole('button', { name: '待批准 1', exact: true }).click()
  await expect(drawer.locator(`[data-agent-action-proposal-id="${bBatch.proposalId}"]`)).toBeVisible()
  await expect(drawer).not.toContainText('核对住院A首条耗材预留')

  // 切回住院 A：单项拒绝 per-item，随后批量批准 2 条 batch 产生真实混合结果（1 成功 + 1 记录版本变化）
  await btnA.click()
  await page.getByRole('button', { name: '待批准 3', exact: true }).click()
  await drawer.locator(`[data-agent-action-proposal-id="${aPerItem.proposalId}"]`).getByRole('button', { name: '拒绝', exact: true }).click()
  await expect(page.getByText('已拒绝', { exact: true })).toBeVisible()
  await expect(drawer.getByRole('button', { name: '全部批准（2）', exact: true })).toBeVisible()
  await drawer.getByRole('button', { name: '全部批准（2）', exact: true }).click()
  await expect(drawer).toHaveCount(0)
  await expect(page.getByText('审批结果', { exact: true })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: '已执行' })).toContainText('核对住院A首条耗材预留')
  await expect(page.getByRole('listitem').filter({ hasText: '记录版本变化' })).toContainText('核对住院A次条冲突预留')

  // 切到同患者住院 B：上一住院的审批结果清空，仍只展示住院 B 待批准 1
  await btnB.click()
  await expect(page.getByText('审批结果', { exact: true })).toHaveCount(0)
  await expect(drawer).toHaveCount(0)
  await expect(page.getByRole('button', { name: '待批准 1', exact: true })).toBeVisible()

  // 切到异患者住院 C：仅展示住院 C 待批准 1
  await btnC.click()
  await expect(page.getByText('审批结果', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '待批准 1', exact: true }).click()
  await expect(drawer.locator(`[data-agent-action-proposal-id="${cBatch.proposalId}"]`)).toBeVisible()
  await expect(drawer.getByRole('listitem')).toHaveCount(1)
})
