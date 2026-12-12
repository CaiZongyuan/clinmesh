import { randomUUID } from 'node:crypto'
import { agentActionApproveInputSchema, type AgentActionProposal } from '@clinmesh/contracts/agent-actions'
import { doctorCaseDetailSchema, doctorQueueSchema } from '@clinmesh/contracts/his'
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
