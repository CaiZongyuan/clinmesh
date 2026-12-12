import { randomUUID } from 'node:crypto'
import { createPatientResponseSchema, sessionContextSchema } from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { ClinicalProposalRepository } from '../../server/src/modules/clinical-proposal/index.ts'
import { expect, test } from './fixtures.ts'
import { signInpatientChangeset, signInpatientFixtureDraft } from './inpatient-changeset.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { assertAssistantCannotActivate } from './ui-agent.fixture.ts'

test('W3-15 护士退回与新组重签保留历史，离院后迟到退回可从患者入口只读回看', async ({ page, browserApp: server }) => {
  const login = async (name: string, first = false) => {
    if (!first) {
      await page.getByRole('button', { name: '用户菜单' }).click()
      await page.getByRole('menuitem', { name: '退出登录' }).click()
    }
    await page.getByLabel('账户邮箱').fill(`${name}@demo.clinmesh.local`)
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
  }
  await page.goto(`${server.origin}/registration`)
  await login('registrar', true)
  const api = {
    get: (path: string) => page.request.get(`${server.origin}${path}`),
    post: async (path: string, input: unknown) => page.request.post(`${server.origin}${path}`, {
      headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) }, data: { input },
    }),
  }
  const patientResponse = await page.request.post(`${server.origin}/api/his/v1/patients`, {
    headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) },
    data: { expectedVersions: {}, input: { name: '合成退回住院患者', gender: 'male', birthDate: '1988-01-01', identifier: `W315-${randomUUID()}` } },
  })
  expect(patientResponse.status()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientResponse.json()).data.patient
  const session = sessionContextSchema.parse(await (await api.get('/api/auth/context')).json())
  const admittedResponse = await api.post('/api/his/v1/inpatient/admissions', { expectedEpoch: session.actor.epoch, patientId: patient.id, patientVersion: patient.versionId,
    admissionRoute: 'direct', wardId: 'ward-general', depositFen: 100000 })
  expect(admittedResponse.status()).toBe(200)
  const admission = inpatientCommandResponseSchema.parse(await admittedResponse.json()).data.admission
  await login('ward-nurse')
  const received = await api.post(`/api/his/v1/inpatient/admissions/${admission.id}/receive`, { encounterVersion: admission.versionId, bedId: 'bed-general-1' })
  expect(received.status()).toBe(200)
  await login('inpatient-doctor')
  const catalog = inpatientFullCatalogSchema.parse(await (await api.get('/api/his/v1/inpatient/clinical-catalog')).json()), service = catalog.services[0]!
  await signInpatientFixtureDraft(api, admission.id, { groupKind: 'inpatient-order', orderAction: 'issue', action: 'patch', operations: Object.entries({ kind: 'service', duration: 'temporary', catalogItemId: service.id, catalogVersion: service.version, doseQuantity: 1 })
    .map(([key, value]) => ({ kind: 'set', fieldPath: `inpatientOrder.${key}`, value })) })
  await login('ward-nurse')
  await page.getByRole('button', { name: /合成退回住院患者/ }).click()
  await page.getByRole('button', { name: '退回医生', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '退回医生', exact: true })
  await expect(dialog.getByRole('button', { name: '确认退回', exact: true })).toBeDisabled()
  await dialog.getByLabel('退回理由').fill('请核对护理数量')
  await dialog.getByRole('button', { name: '确认退回', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  const proposal = {
    proposalId: randomUUID(), operationId: 'inpatient.drg.review.todo.act', commandOperation: 'inpatient.drg.review.todo.act',
    operationSummary: '复查术后待办', ownerModule: 'drg-cn', approvalMode: 'batch', allowedRoles: ['inpatient-doctor'],
    status: 'pending', subjectKind: 'inpatient', subjectId: admission.id, patientId: patient.id,
    input: { admissionId: admission.id, todoId: 'todo-1', action: 'recheck' }, expectedVersions: {},
    proposedByActorId: 'agent-1', delegatedPractitionerRoleId: 'role-doctor', agentGrantId: 'grant-1', delegatingActorId: null,
    delegatedSessionId: null, rationale: '核对最新资料', decidedByActorId: null, decidedByPractitionerRoleId: null,
    decidedAt: null, decisionNote: null, executionActorId: null, executionIdempotencyKey: randomUUID(), receipt: null,
    error: null, createdAt: '2026-08-24T01:00:00Z', updatedAt: '2026-08-24T01:00:00Z',
  }
  let pending = [proposal]
  const rejectPath = `/api/his/v1/agent-actions/proposals/${proposal.proposalId}/actions/reject`
  await page.route('**/api/his/v1/agent-actions/proposals?*', route => route.fulfill({ json: { items: pending, total: pending.length, limit: 100, offset: 0 } }))
  await page.route(`**${rejectPath}`, route => {
    pending = []
    return route.fulfill({ json: { requestId: 'reject', auditId: 'audit', effects: [], warnings: [], data: { proposal: { ...proposal, status: 'rejected' } } } })
  })
  await login('inpatient-doctor')
  await page.getByRole('button', { name: /合成退回住院患者/ }).click()
  await expect(page.locator('[data-downstream-returns]')).toContainText('病区护士校对')
  await expect(page.locator('[data-downstream-returns]')).toContainText('请核对护理数量')
  const writes: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && /^\/api\/his\/v1\/(agent-actions|clinical-changesets)\//.test(path)) writes.push(path)
  })
  const readGroups = async () => readClinicalChangesetResponseSchema.parse(await (await api.get(`/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admission.id}`)).json()).changeset!.groups
  await page.getByRole('button', { name: '待批准 1', exact: true }).click()
  await expect(page.getByText(proposal.operationSummary, { exact: true })).toBeVisible()
  await assertAssistantCannotActivate(page, '拒绝')
  await assertAssistantCannotActivate(page, '修改后重签')
  expect((await readGroups()).filter(group => group.status === 'draft')).toHaveLength(0)
  expect(writes).toEqual([])
  expect(pending).toEqual([proposal])
  await page.getByRole('button', { name: '拒绝', exact: true }).click()
  await expect(page.getByRole('button', { name: '待批准 1', exact: true })).toHaveCount(0)
  expect(writes).toEqual([rejectPath])
  await page.getByRole('button', { name: '修改后重签', exact: true }).click()
  await expect.poll(async () => (await readGroups()).filter(group => group.status === 'draft').length).toBe(1)
  expect(writes).toEqual([rejectPath, '/api/his/v1/clinical-changesets/actions/edit'])
  await page.getByRole('spinbutton', { name: '每次数量', exact: true }).fill('2')
  await page.getByRole('spinbutton', { name: '每次数量', exact: true }).blur()
  await signInpatientChangeset(page, 1)
  await expect(page.locator('[data-downstream-returns]')).toContainText('已重新签批')
  await page.reload()
  await page.getByRole('button', { name: /合成退回住院患者/ }).click()
  await expect(page.locator('[data-downstream-returns]')).toContainText('已重新签批')
  await expect(page.getByText('已退回', { exact: true }).first()).toBeVisible()
  const base = `/api/his/v1/inpatient/admissions/${admission.id}`
  const clinical = inpatientFullClinicalSchema.parse(await (await api.get(`${base}/clinical`)).json())
  const replacement = clinical.orders.find(order => order.state === 'signed')!
  await login('ward-nurse')
  expect((await api.post(`${base}/orders/return`, { orderId: replacement.id, expectedOrderVersion: replacement.version, reason: '无需继续执行' })).status()).toBe(200)
  await login('inpatient-doctor')
  const current = readClinicalChangesetResponseSchema.parse(await (await api.get(`/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admission.id}`)).json()).changeset!
  const returned = current.groups.find(group => group.returnResolution === null && group.downstreamStatus === 'returned')!
  expect((await api.post('/api/his/v1/clinical-changesets/actions/recover', { subjectKind: 'inpatient', subjectId: admission.id, groupId: returned.groupId, expectedGroupStatus: 'committed', action: 'discard' })).status()).toBe(200)
  const issued = await api.post(`${base}/discharge/issue`, { encounterVersion: clinical.encounterVersion, reason: '合成离院' })
  expect(issued.status(), await issued.text()).toBe(200)
  const discharge = inpatientCommandResponseSchema.parse(await issued.json()).data.admission
  await login('ward-nurse')
  const departed = await api.post(`${base}/discharge/depart`, { encounterVersion: discharge.versionId, reason: '离院核对完成', departureMethod: 'home' })
  expect(departed.status(), await departed.text()).toBe(200)
  expect(inpatientCommandResponseSchema.parse(await departed.json()).data.admission.status).toBe('departed')
  const scope = { workspaceId: session.actor.workspaceId, epoch: session.actor.epoch }
  const repository = new ClinicalProposalRepository(server.runtime.database)
  const originalGroup = repository.listGroupsByChangeset(scope, current.changesetId).find(group => group.return_resolution === 'resubmitted')!
  expect(repository.updateDownstreamStatus(scope, originalGroup, { status: 'returned', seq: originalGroup.downstream_status_seq! + 1,
    source: 'internal-ward-nurse-verification', reason: '离院后收到迟到校对退回', updatedAt: '2026-08-24T02:00:00Z' })).toBe(true)
  await login('inpatient-doctor')
  await page.goto(`${server.origin}/inpatient`)
  await page.getByRole('button', { name: /合成退回住院患者/ }).click()
  await page.getByRole('tab', { name: '诊断医嘱', exact: true }).click()
  const history = page.locator('[data-downstream-returns]')
  await expect(history).toContainText('离院后收到迟到校对退回')
  await expect(history).toContainText('病区护士校对')
  await expect(history.getByRole('button', { name: '修改后重签' })).toHaveCount(0)
  await expect(history.getByRole('button', { name: '放弃本组' })).toHaveCount(0)
  const closed = readClinicalChangesetResponseSchema.parse(await (await api.get(`/api/his/v1/clinical-changesets?subjectKind=inpatient&subjectId=${admission.id}`)).json()).changeset!
  expect(closed).toMatchObject({ status: 'closed', closedReason: 'discharged' })
})
