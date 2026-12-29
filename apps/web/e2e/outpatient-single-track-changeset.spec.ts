import { signChangesetInWorkspace } from './outpatient-order-gate.fixture.ts'
import { randomUUID } from 'node:crypto'
import { editClinicalChangesetResponseSchema, previewClinicalChangesetSignResponseSchema, proposeClinicalChangesetResponseSchema, readClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { currentRoleHeader } from './request-role.ts'
import { DIAGNOSTICS_REPORT_PUBLISHED_HOOK } from '../../server/src/modules/diagnostics/ports.ts'
import { issueClinicalAssistGrant } from './inpatient-changeset.fixture.ts'
import { clinicalCatalogSchema, doctorCaseDetailSchema, encounterCompletionPreviewSchema, encounterCompletionResponseSchema, sessionContextSchema } from '@clinmesh/contracts/his'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { createDefaultRuntimeAssemblyProfile } from '../../server/src/kernel/index.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { test as base, expect } from './fixtures.ts'
import {
  defaultE2eOutpatientGateDocument,
  stubOutpatientQualityChatPayload,
} from './outpatient-order-gate.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { assertAssistantCannotActivate } from './ui-agent.fixture.ts'
import { collapseFloatingConsultation, openFloatingConsultation, openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { addInlineDiagnosis, addInlineExamination } from './outpatient-inline-order.fixture.ts'

async function startSingleTrackServer(webRoot: string) {
  return startBrowserServer(webRoot, {
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      completeJson: async (input) => {
        const quality = stubOutpatientQualityChatPayload(input)
        if (quality !== undefined) return { model: input.model, content: JSON.stringify(quality) }
        if (input.schemaName !== 'patient_persona') {
          throw new Error(`Unexpected synthetic schema: ${input.schemaName}`)
        }
        return {
          model: input.model,
          content: JSON.stringify({
            ...persona,
            chiefComplaint: '阵发性咳嗽伴发热两天',
            symptomExperience: '两天前开始阵发性咳嗽、发热，最高体温 38.4℃。',
            openingStatement: '医生您好，我这两天咳嗽发烧。',
          }),
        }
      },
    },
  })
}

const test = base.extend<{
  singleTrackServer: Awaited<ReturnType<typeof startBrowserServer>>
  outpatientCase: Awaited<ReturnType<typeof startConsultationCase>>
}>({
  singleTrackServer: async ({ webRoot }, use) => {
    const server = await startSingleTrackServer(webRoot)
    try { await use(server) } finally { await server.close() }
  },
  outpatientCase: async ({ singleTrackServer }, use) => {
    const created = await startConsultationCase(
      singleTrackServer.runtime,
      singleTrackServer.password,
      singleTrackServer.origin,
      { chiefComplaint: '阵发性咳嗽伴发热两天', temperatureC: 38.4 },
    )
    await use(created)
  },
})

async function openStartedOutpatientCase(
  page: import('@playwright/test').Page,
  origin: string,
  password: string,
  options?: { readonly assertStartGate?: boolean },
) {
  await page.goto(`${origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  const startButton = page.getByRole('button', { name: '开始首诊', exact: true })
  await expect(startButton).toBeVisible()
  if (options?.assertStartGate) await assertAssistantCannotActivate(page, '开始首诊')
  await startButton.click()
  await expectConsultationStarted(page)
  await closeQueue(page)
}

test('检验一次加入完整建议，待补指征项保留', async ({ page, singleTrackServer: server, outpatientCase }) => {
  await openStartedOutpatientCase(page, server.origin, server.password)
  const subjectId = outpatientCase.outpatientCaseId
  const token = await issueClinicalAssistGrant(server)
  const catalog = clinicalCatalogSchema.parse(await (await page.request.get(server.origin + '/api/his/v1/catalogs/clinical')).json())
  const entries = catalog.laboratory.slice(0, 2).map((item, i) => ({
    draftId: 'lab-' + i, rowId: 'row-' + i, fieldPath: 'investigation.items', operation: 'list-add',
    value: { rowId: 'row-' + i, catalogItemId: item.id, indicationCode: item.allowedIndicationCodes[0] },
  }))
  expect(entries).toHaveLength(2)
  const response = await page.request.post(server.origin + '/api/his/v1/clinical-changesets/actions/propose', {
    headers: { origin: server.origin, authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
    data: { input: { subjectKind: 'outpatient', subjectId, expectedRev: 0, turnId: randomUUID(),
      proposals: [{ groupKind: 'investigation-batch', investigationKind: 'laboratory', entries }],
    } },
  })
  expect(response.status(), await response.text()).toBe(200)
  const group = proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset.groups[0]!
  const legacy = { ...group.agentDrafts[0]!, draftId: 'incomplete', rowId: 'missing',
    fieldPath: 'investigation.items[missing]', value: { rowId: 'missing', serviceId: 'old', indication: 'synthetic' },
    rationale: '合成待核对项目', precheck: { ...group.agentDrafts[0]!.precheck, status: 'blocked', issues: [{
      code: 'CHANGESET_PAYLOAD_SCHEMA_INVALID', severity: 'hard-block', source: 'schema', message: '待补选项目或指征',
    }] } }
  server.runtime.database.driver.prepare('UPDATE clinical_changeset_group SET agent_draft_json = ? WHERE group_id = ?')
    .run(JSON.stringify([...group.agentDrafts, legacy]), group.groupId)
  await openWorkspaceTab(page, '检验')
  const panel = page.getByRole('region', { name: '待签批检验检查' })
  await expect(panel.locator('[data-changeset-row-mode="agent-add"]')).toHaveCount(2)
  const adoption = page.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/adopt'))
  await panel.getByRole('button', { name: '全部加入' }).click()
  const adopted = await adoption
  expect(adopted.status(), await adopted.text()).toBe(200)
  expect(adopted.request().postDataJSON().input.draftIds).toEqual(['lab-0', 'lab-1'])
  await expect(panel.getByRole('button', { name: '全部加入' })).toHaveCount(0)
  await expect(panel.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(2)
  await expect(panel.getByText('待补选项目或指征')).toBeVisible()
  await expect(panel.getByText('合成待核对项目')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('all-added.png') })
})

test('W3-23 门诊预填遇新报告后保留修改，医生核对并追加才采纳', async ({ page, singleTrackServer: server, outpatientCase }) => {
  await openStartedOutpatientCase(page, server.origin, server.password)
  const subjectId = outpatientCase.outpatientCaseId
  const token = await issueClinicalAssistGrant(server)
  const proposal = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/propose`, {
    headers: { origin: server.origin, authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
    data: { input: { subjectKind: 'outpatient', subjectId, expectedRev: 0, turnId: 'turn-932',
      proposals: [{ groupKind: 'clinical-note', entries: [{
        draftId: 'hpi-932', fieldPath: 'clinicalNote.presentIllness', operation: 'set', value: '合成病史补充',
      }] }] } },
  })
  expect(proposal.status(), await proposal.text()).toBe(200)
  await openWorkspaceTab(page, '病历')
  const history = page.getByLabel('现病史', { exact: true })
  await expect(history).toHaveValue('合成病史补充')
  const cookie = (await page.context().cookies(server.origin)).map(item => `${item.name}=${item.value}`).join('; ')
  const { runtime } = server
  const context = await runtime.identity.resolveActorContext(new Headers({ cookie }), 'clinical-changeset.read')
  runtime.commands.runInTransaction(() => runtime.commands.inTransactionHooks.publish(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
    context, caseId: subjectId, kind: 'laboratory', reportReference: 'DiagnosticReport/synthetic-932',
  }, { transaction: { enqueue: () => undefined, fhir: runtime.fhir, onCommit: () => undefined, publishHook: () => undefined } }))
  const edit = () => page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/edit'))
  const rejected = edit()
  await history.fill('医生核对意见')
  expect((await rejected).status()).toBe(409)
  expect(await (await rejected).json()).toMatchObject({ error: { code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED' } })
  await expect(history).toHaveValue('医生核对意见')
  await expect(page.getByTestId('draft-suggestion-strip-clinicalNote.presentIllness').locator('ins')).toHaveText('合成病史补充')
  const saved = edit()
  await page.getByRole('button', { name: '核对并追加', exact: true }).click()
  const result = editClinicalChangesetResponseSchema.parse(await (await saved).json()).data
  expect(result.adoptedEntries).toMatchObject([{ draftId: 'hpi-932', mode: 'direct-edit', staleConfirmed: true }])
  expect(result.changeset.groups[0]?.payload.presentIllness).toBe('医生核对意见\n合成病史补充')
  await expect(history).toHaveValue('医生核对意见\n合成病史补充')
})

test('W3-15 门诊中栏退回原位重签与放弃，刷新保留新草稿及原签批历史', async ({ page, singleTrackServer: server, outpatientCase }) => {
  await openStartedOutpatientCase(page, server.origin, server.password)
  const subjectId = outpatientCase.outpatientCaseId
  const post = async (path: string, input: unknown) => page.request.post(`${server.origin}${path}`, {
    headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) }, data: { input },
  })
  const document = defaultE2eOutpatientGateDocument
  const note = { chiefComplaint: document.chiefComplaint, presentIllness: document.historyOfPresentIllness, physicalExamination: document.physicalExamination,
    assessment: document.assessment, disposition: document.disposition, followUp: document.followUp }
  const edited = await post('/api/his/v1/clinical-changesets/actions/edit', { subjectKind: 'outpatient', subjectId, expectedRev: 0, edits: [
    { groupKind: 'clinical-note', operations: Object.entries(note).map(([key, value]) => ({ kind: 'set', fieldPath: `clinicalNote.${key}`, value })) },
    { groupKind: 'diagnosis-set', operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1', value: { catalogItemId: 'diagnosis-influenza', role: 'primary' } }] },
    { groupKind: 'prescription-sheet', operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5 } }] },
  ] })
  expect(edited.status(), await edited.text()).toBe(200)
  const draft = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
  const input = { subjectKind: 'outpatient', subjectId, expectedRev: draft.rev, selectedGroupIds: draft.groups.map(group => group.groupId) }
  const previewResponse = await post('/api/his/v1/clinical-changesets/actions/preview-sign', input)
  const preview = previewClinicalChangesetSignResponseSchema.parse(await previewResponse.json())
  const signedResponse = await post('/api/his/v1/clinical-changesets/actions/sign', { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest })
  expect(signedResponse.status(), await signedResponse.text()).toBe(200)
  const signed = signClinicalChangesetResponseSchema.parse(await signedResponse.json()).data
  expect(signed.outcome).toBe('committed')
  const original = signed.groups.find(group => group.groupKind === 'prescription-sheet')!
  const login = await server.runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: server.origin }, body: JSON.stringify({ email: 'pharmacist@demo.clinmesh.local', password: server.password }) })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!
  const actor = sessionContextSchema.parse(await (await server.runtime.app.request('/api/auth/context', { headers: { cookie } })).json()).actor
  const returnPrescription = async (prescriptionId: string, version: number) => {
    const response = await server.runtime.app.request(`/api/his/v1/prescriptions/${prescriptionId}/actions/return`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: server.origin, 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': actor.practitionerRoleId! },
      body: JSON.stringify({ expectedVersions: {}, input: { expectedPrescriptionVersion: version, reason: '药师请核对疗程与数量' } }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
  }
  const detail = doctorCaseDetailSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${subjectId}`)).json())
  await returnPrescription(detail.medicationConclusion!.prescriptions![0]!.id, detail.medicationConclusion!.prescriptions![0]!.version)
  const bell = page.getByRole('button', { name: '本人事项 1', exact: true })
  const list = page.getByRole('region', { name: '本人事项', exact: true })
  const returned = page.locator(`[data-returned-group-id="${original.groupId}"]`)
  const myItems = '/api/his/v1/clinical-changesets/my-items'
  const openItem = async (entry: import('@playwright/test').Locator) => {
    const request = page.waitForResponse(response => response.url().includes(`${myItems}?key=`) && response.ok())
    // 每次点击单独记录本组的轻闪，避免读取响应期间动画结束或沿用上一次的标记。
    const flash = await page.evaluateHandle(groupId => {
      const state = { seen: false }
      const observer = new MutationObserver(records => {
        if (records.some(({ target }) => target instanceof HTMLElement
          && target.dataset.returnedGroupId === groupId && target.dataset.proposalLocateFlash === 'true')) {
          state.seen = true
          observer.disconnect()
        }
      })
      observer.observe(window.document, { subtree: true, attributes: true, attributeFilter: ['data-proposal-locate-flash'] })
      return state
    }, original.groupId)
    await entry.click()
    const response = await request
    expect(await response.json()).toMatchObject({ items: [{ target: { subjectId, groupId: original.groupId } }] })
    await expect(returned).toBeVisible()
    await expect.poll(() => flash.evaluate(state => state.seen)).toBe(true)
    await flash.dispose()
    return new URL(response.url()).search
  }
  await bell.click()
  const keyQuery = await openItem(page.getByRole('dialog', { name: '本人事项' }).getByRole('button', { name: /处方退回/ }))
  expect((await server.runtime.app.request(myItems + keyQuery, { headers: { cookie, 'x-clinmesh-practitioner-role': actor.practitionerRoleId! } })).status).toBe(403)
  await openWorkspaceTab(page, '病历')
  await openQueue(page)
  expect(await openItem(list.getByRole('button', { name: /处方退回/ }))).toBe(keyQuery)
  await closeQueue(page)
  const readCurrent = async () => readClinicalChangesetResponseSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${subjectId}`)).json()).changeset!
  const independent = await post('/api/his/v1/clinical-changesets/actions/edit', { subjectKind: 'outpatient', subjectId, expectedRev: (await readCurrent()).rev,
    edits: [{ groupKind: 'prescription-sheet', operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'new-rx', value: { catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 6, courseDays: 3 } }] }] })
  expect(independent.status()).toBe(200)
  const beforeConflict = await readCurrent()
  await page.reload()
  await openWorkspaceTab(page, '处方')
  await expect(returned).toContainText('药师请核对疗程与数量')
  await expect(returned).toContainText('药师审方')
  await returned.getByRole('button', { name: '修改后重签', exact: true }).click()
  await expect(returned.getByRole('alert')).toContainText('已有独立草稿')
  await returned.getByRole('button', { name: '查看现有草稿' }).click()
  expect(await readCurrent()).toEqual(beforeConflict)
  const discard = await post('/api/his/v1/clinical-changesets/actions/edit', { subjectKind: 'outpatient', subjectId, expectedRev: beforeConflict.rev,
    edits: [{ groupKind: 'prescription-sheet', action: 'discard-group' }] })
  expect(discard.status()).toBe(200)
  await page.reload()
  await openWorkspaceTab(page, '处方')
  await returned.getByRole('button', { name: '修改后重签', exact: true }).click()
  await expect(page.getByRole('region', { name: '待签批处方清单', exact: true })).toBeVisible()
  await page.reload()
  await openWorkspaceTab(page, '处方')
  await expect(page.getByRole('button', { name: '核对处方（1 种药）', exact: true })).toBeEnabled()
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(bell).toHaveCount(0)
  await openQueue(page)
  await expect(list).toHaveCount(0)
  await closeQueue(page)
  expect((await page.request.get(`${server.origin}${myItems}${keyQuery}`, { headers: await currentRoleHeader(page, server.origin) })).status()).toBe(404)
  const historyToggle = page.locator('[data-downstream-returns] summary')
  await expect(historyToggle).toContainText('退回历史 (1)')
  await expect(returned).toBeHidden()
  await historyToggle.click()
  await expect(returned).toContainText('已重新签批')
  const after = readClinicalChangesetResponseSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${subjectId}`)).json()).changeset!
  expect(after.groups.find(group => group.groupId === original.groupId)).toMatchObject({ status: 'committed', returnResolution: 'resubmitted' })
  const newDetail = doctorCaseDetailSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${subjectId}`)).json())
  await returnPrescription(newDetail.medicationConclusion!.prescriptions![0]!.id, newDetail.medicationConclusion!.prescriptions![0]!.version)
  await page.reload()
  await openWorkspaceTab(page, '处方')
  await expect(returned).toBeHidden()
  await expect(historyToggle).toContainText('退回历史 (1)')
  await page.getByRole('button', { name: '放弃本组', exact: true }).click()
  await expect(historyToggle).toContainText('退回历史 (2)')
  await expect(page.locator('[data-downstream-returns] [data-variant="warning"]')).toHaveCount(0)
  await historyToggle.click()
  await expect(returned).toBeVisible()
  await expect(page.locator('[data-downstream-returns]')).toContainText('已放弃')
})

test('W3-30 部分采纳结转 → 药师退回 → 浏览器丢弃剩余建议 → 修改后重签并签批成功', async ({ page, singleTrackServer: server, outpatientCase }) => {
  await openStartedOutpatientCase(page, server.origin, server.password)
  const subjectId = outpatientCase.outpatientCaseId
  const post = async (path: string, input: unknown) => page.request.post(`${server.origin}${path}`, {
    headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) }, data: { input },
  })
  const readCurrent = async () => readClinicalChangesetResponseSchema.parse(await (await page.request.get(
    `${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${subjectId}`,
  )).json()).changeset!
  const document = defaultE2eOutpatientGateDocument
  const note = {
    chiefComplaint: document.chiefComplaint,
    presentIllness: document.historyOfPresentIllness,
    physicalExamination: document.physicalExamination,
    assessment: document.assessment,
    disposition: document.disposition,
    followUp: document.followUp,
  }
  const baseEdit = await post('/api/his/v1/clinical-changesets/actions/edit', {
    subjectKind: 'outpatient',
    subjectId,
    expectedRev: 0,
    edits: [
      { groupKind: 'clinical-note', operations: Object.entries(note).map(([key, value]) => ({ kind: 'set', fieldPath: `clinicalNote.${key}`, value })) },
      { groupKind: 'diagnosis-set', operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1', value: { catalogItemId: 'diagnosis-influenza', role: 'primary' } }] },
    ],
  })
  expect(baseEdit.status(), await baseEdit.text()).toBe(200)
  const baseDraft = editClinicalChangesetResponseSchema.parse(await baseEdit.json()).data.changeset
  const baseIds = baseDraft.groups.map(group => group.groupId)
  const basePreview = previewClinicalChangesetSignResponseSchema.parse(await (await post('/api/his/v1/clinical-changesets/actions/preview-sign', {
    subjectKind: 'outpatient', subjectId, expectedRev: baseDraft.rev, selectedGroupIds: baseIds,
  })).json())
  const baseSigned = await post('/api/his/v1/clinical-changesets/actions/sign', {
    subjectKind: 'outpatient', subjectId, expectedRev: basePreview.rev, selectedGroupIds: baseIds, previewDigest: basePreview.payloadDigest,
  })
  expect(baseSigned.status(), await baseSigned.text()).toBe(200)

  // 助手在处方组提出 2 条药品建议
  const token = await issueClinicalAssistGrant(server)
  const proposedRes = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/propose`, {
    headers: { origin: server.origin, authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() },
    data: {
      input: {
        subjectKind: 'outpatient',
        subjectId,
        expectedRev: (await readCurrent()).rev,
        turnId: 'turn-w3-30-rx',
        proposals: [{
          groupKind: 'prescription-sheet',
          entries: [
            {
              draftId: 'draft-rx-1',
              fieldPath: 'prescription.items',
              operation: 'list-add',
              rowId: 'rx-1',
              value: { catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5 },
            },
            {
              draftId: 'draft-rx-2',
              fieldPath: 'prescription.items',
              operation: 'list-add',
              rowId: 'rx-2',
              value: { catalogItemId: 'medication-acetaminophen', doseText: '500 mg', frequencyCode: 'PRN', routeCode: 'PO', quantity: 6, courseDays: 3 },
            },
          ],
        }],
      },
    },
  })
  expect(proposedRes.status(), await proposedRes.text()).toBe(200)
  const proposed = proposeClinicalChangesetResponseSchema.parse(await proposedRes.json()).data.changeset

  // 模拟第二条尚未刷新到页面，服务端仍持有两条真实建议。
  const readPath = '**/clinical-changesets?*'
  const pending = proposed.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!
  expect(pending.agentDrafts.map(draft => draft.draftId)).toEqual(['draft-rx-1', 'draft-rx-2'])
  await page.route(readPath, route => route.fulfill({ json: {
    subjectKind: 'outpatient', subjectId,
    changeset: { ...proposed, groups: proposed.groups.map(group => group === pending
      ? { ...group, agentDrafts: group.agentDrafts.slice(0, 1) } : group) },
  } }))
  await page.reload()
  await openWorkspaceTab(page, '处方')
  const panel = page.getByRole('region', { name: '待签批处方清单', exact: true })
  await expect(panel.locator('[data-changeset-row-mode="agent-add"]')).toHaveCount(1)
  const adoption = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/adopt'))
  await panel.getByRole('button', { name: '全部采纳', exact: true }).click()
  const adoptRes = await adoption
  expect(adoptRes.status(), await adoptRes.text()).toBe(200)
  expect(adoptRes.request().postDataJSON().input.draftIds).toEqual(['draft-rx-1'])
  await page.unroute(readPath)
  const afterAdopt = await readCurrent()
  const rxGroup = afterAdopt.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!
  const rxPreview = previewClinicalChangesetSignResponseSchema.parse(await (await post('/api/his/v1/clinical-changesets/actions/preview-sign', {
    subjectKind: 'outpatient', subjectId, expectedRev: afterAdopt.rev, selectedGroupIds: [rxGroup.groupId],
  })).json())
  const rxSignedRes = await post('/api/his/v1/clinical-changesets/actions/sign', {
    subjectKind: 'outpatient', subjectId, expectedRev: rxPreview.rev, selectedGroupIds: [rxGroup.groupId], previewDigest: rxPreview.payloadDigest,
  })
  expect(rxSignedRes.status(), await rxSignedRes.text()).toBe(200)
  const rxSigned = signClinicalChangesetResponseSchema.parse(await rxSignedRes.json()).data
  expect(rxSigned.outcome).toBe('committed')
  const carriedGroup = rxSigned.changeset.groups.find(group => group.groupKind === 'prescription-sheet' && group.status === 'draft')!
  expect(carriedGroup.agentDrafts.map(draft => draft.draftId)).toEqual(['draft-rx-2'])

  // 药师退回已签批处方
  const detail = doctorCaseDetailSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${subjectId}`)).json())
  const pharmLogin = await server.runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: server.origin },
    body: JSON.stringify({ email: 'pharmacist@demo.clinmesh.local', password: server.password }),
  })
  expect(pharmLogin.status).toBe(200)
  const pharmCookie = pharmLogin.headers.get('set-cookie')!.split(';')[0]!
  const pharmActor = sessionContextSchema.parse(await (await server.runtime.app.request('/api/auth/context', { headers: { cookie: pharmCookie } })).json()).actor
  const returnRes = await server.runtime.app.request(`/api/his/v1/prescriptions/${detail.medicationConclusion!.prescriptions![0]!.id}/actions/return`, {
    method: 'POST',
    headers: {
      cookie: pharmCookie,
      'content-type': 'application/json',
      origin: server.origin,
      'idempotency-key': randomUUID(),
      'x-clinmesh-practitioner-role': pharmActor.practitionerRoleId!,
    },
    body: JSON.stringify({
      expectedVersions: {},
      input: { expectedPrescriptionVersion: detail.medicationConclusion!.prescriptions![0]!.version, reason: '结转场景下请核对疗程' },
    }),
  })
  expect(returnRes.status, await returnRes.clone().text()).toBe(200)

  // 浏览器打开处方页：未丢弃结转建议前，修改后重签应先提示已有独立草稿
  await page.reload()
  await openWorkspaceTab(page, '处方')
  const returned = page.locator(`[data-returned-group-id="${rxGroup.groupId}"]`)
  await expect(returned).toContainText('结转场景下请核对疗程')
  await returned.getByRole('button', { name: '修改后重签', exact: true }).click()
  await expect(returned.getByRole('alert')).toContainText('已有独立草稿')

  // 在浏览器中丢弃剩余结转建议 -> 服务端自动置空草稿组为 discarded
  const dismissResponse = page.waitForResponse(
    response => response.url().endsWith('/api/his/v1/clinical-changesets/actions/dismiss') && response.request().method() === 'POST',
  )
  await page.getByRole('button', { name: '丢弃', exact: true }).click()
  expect((await dismissResponse).status()).toBe(200)
  await expect.poll(async () => (await readCurrent()).groups.find(group => group.groupId === carriedGroup.groupId)?.status).toBe('discarded')

  // 再次点击修改后重签 -> 直接创建重签草稿并签批完成
  await returned.getByRole('button', { name: '修改后重签', exact: true }).click()
  await expect(returned.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '待签批处方清单', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '核对处方（1 种药）', exact: true })).toBeEnabled()
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.locator('[data-downstream-returns] summary')).toContainText('退回历史 (1)')
  const finalChangeset = await readCurrent()
  expect(finalChangeset.groups.find(group => group.groupId === rxGroup.groupId)).toMatchObject({
    status: 'committed',
    returnResolution: 'resubmitted',
  })
})

test('W3-15 完诊后收到药师退回，从完诊历史入口只读展示来源和理由', async ({ page, singleTrackServer: server, outpatientCase }) => {
  await openStartedOutpatientCase(page, server.origin, server.password)
  const subjectId = outpatientCase.outpatientCaseId
  const post = async (path: string, body: unknown) => page.request.post(`${server.origin}${path}`, {
    headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) }, data: body,
  })
  const document = defaultE2eOutpatientGateDocument
  const note = { chiefComplaint: document.chiefComplaint, presentIllness: document.historyOfPresentIllness, physicalExamination: document.physicalExamination,
    assessment: document.assessment, disposition: document.disposition, followUp: document.followUp }
  const edited = await post('/api/his/v1/clinical-changesets/actions/edit', { input: { subjectKind: 'outpatient', subjectId, expectedRev: 0, edits: [
    { groupKind: 'clinical-note', operations: Object.entries(note).map(([key, value]) => ({ kind: 'set', fieldPath: `clinicalNote.${key}`, value })) },
    { groupKind: 'diagnosis-set', operations: [{ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1', value: { catalogItemId: 'diagnosis-influenza', role: 'primary' } }] },
    { groupKind: 'prescription-sheet', operations: [{ kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-1', value: { catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5 } }] },
  ] } })
  expect(edited.status()).toBe(200)
  const draft = editClinicalChangesetResponseSchema.parse(await edited.json()).data.changeset
  const input = { subjectKind: 'outpatient', subjectId, expectedRev: draft.rev, selectedGroupIds: draft.groups.map(group => group.groupId) }
  const preview = previewClinicalChangesetSignResponseSchema.parse(await (await post('/api/his/v1/clinical-changesets/actions/preview-sign', { input })).json())
  const signed = signClinicalChangesetResponseSchema.parse(await (await post('/api/his/v1/clinical-changesets/actions/sign', { input: { ...input, expectedRev: preview.rev, previewDigest: preview.payloadDigest } })).json()).data
  expect(signed.outcome).toBe('committed')
  const detail = doctorCaseDetailSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${subjectId}`)).json())
  const completion = encounterCompletionPreviewSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/encounters/${detail.encounter.id}/completion`)).json())
  expect(completion.canComplete).toBe(true)
  encounterCompletionResponseSchema.parse(await (await post(`/api/his/v1/encounters/${detail.encounter.id}/actions/complete`, { expectedVersions: { [`Encounter/${detail.encounter.id}`]: completion.encounterVersion }, input: {} })).json())
  const login = await server.runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: server.origin }, body: JSON.stringify({ email: 'pharmacist@demo.clinmesh.local', password: server.password }) })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!
  const returned = await server.runtime.app.request(`/api/his/v1/prescriptions/${detail.medicationConclusion!.prescriptions![0]!.id}/actions/return`, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json', origin: server.origin, 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': 'practitioner-role-pharmacist' },
    body: JSON.stringify({ expectedVersions: {}, input: { expectedPrescriptionVersion: detail.medicationConclusion!.prescriptions![0]!.version, reason: '完诊后请核对疗程' } }) })
  expect(returned.status, await returned.clone().text()).toBe(200)
  await page.reload()
  await page.getByRole('tab', { name: '完诊', exact: true }).click()
  await page.getByRole('button', { name: `查看病例 ${detail.patient.name}`, exact: true }).click()
  const history = page.getByRole('region', { name: '已完诊病例详情', exact: true })
  await expect(history.locator('[data-downstream-returns]')).toContainText('完诊后请核对疗程')
  await expect(history.locator('[data-downstream-returns]')).toContainText('药师审方')
  await expect(history.getByRole('button', { name: '修改后重签' })).toHaveCount(0)
  await expect(history.getByRole('button', { name: '放弃本组' })).toHaveCount(0)
  const closed = readClinicalChangesetResponseSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${subjectId}`)).json()).changeset!
  expect(closed).toMatchObject({ status: 'closed', closedReason: 'encounter-completed' })
})

test('single-track inline draft lifecycle: B4 single-track marker, unadopted-only sign-bar hiding, direct typing adoption without focus drop, locked-field suggestion compare/ignore, and list adopt/undo', async ({
  page,
  singleTrackServer: server,
  outpatientCase,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.addInitScript(() => {
    window.setInterval = new Proxy(window.setInterval, {
      apply(target, receiver, args) {
        if (args[1] === 4_000) args[1] = 2_147_483_647
        return Reflect.apply(target, receiver, args)
      },
    })
  })
  const subscribed = page.waitForResponse(response => response.url().endsWith('/api/his/v1/workspace/events') && response.ok())
  await openStartedOutpatientCase(page, server.origin, server.password)

  // B4：单轨工作面带 data-agent-single-track="true"
  await expect(page.locator('[data-agent-single-track="true"]').first()).toBeVisible()

  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  // 空白态：底部不出现签批栏，仅显示唯一底部完诊栏
  await expect(signBar).toHaveCount(0)
  await expect(page.locator('[data-completion-trigger]')).toBeVisible()

  const catalog = clinicalCatalogSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/catalogs/clinical`)).json(),
  )
  const fever = catalog.diagnoses.find(item => item.code === 'R50.9')!
  const labItem = catalog.laboratory[0]!
  const agentToken = await issueClinicalAssistGrant(server)

  expect((await subscribed).request().headers()['x-clinmesh-practitioner-role']).toBe('practitioner-role-outpatient-doctor')
  const waitForDraftRead = (minimumRev: number) => page.waitForResponse(async response => {
    const url = new URL(response.url())
    if (url.pathname !== '/api/his/v1/clinical-changesets' || url.searchParams.get('subjectId') !== outpatientCase.outpatientCaseId || !response.ok()) return false
    const result = readClinicalChangesetResponseSchema.safeParse(await response.json().catch(() => null))
    return result.success && (result.data.changeset?.rev ?? 0) >= minimumRev
  })
  const initialRefresh = waitForDraftRead(1)
  // 第一轮智能体提出：填写空字段（主诉、现病史）+ 诊断行 + 检验行
  const propose1 = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/propose`, {
    headers: {
      authorization: `Bearer ${agentToken}`,
      'content-type': 'application/json',
      'idempotency-key': `e2e-propose-1-${randomUUID()}`,
      origin: server.origin,
    },
    data: {
      input: {
        subjectKind: 'outpatient',
        subjectId: outpatientCase.outpatientCaseId,
        expectedRev: 0,
        turnId: 'e2e-turn-1',
        proposals: [
          {
            groupKind: 'clinical-note',
            entries: [
              {
                draftId: 'draft-cc-1',
                fieldPath: 'clinicalNote.chiefComplaint',
                operation: 'set',
                value: '阵发性咳嗽伴发热两天',
              },
              {
                draftId: 'draft-hpi-1',
                fieldPath: 'clinicalNote.presentIllness',
                operation: 'set',
                value: '患者两天前起阵发性咳嗽，伴发热最高 38.4℃。',
              },
            ],
          },
          {
            groupKind: 'diagnosis-set',
            entries: [
              {
                draftId: 'draft-dx-1',
                fieldPath: 'diagnosis.items',
                operation: 'list-add',
                rowId: 'dx-agent-1',
                value: {
                  rowId: 'dx-agent-1',
                  catalogItemId: fever.id,
                  role: 'primary',
                  note: '发热待查初筛',
                },
              },
            ],
          },
          {
            groupKind: 'investigation-batch',
            investigationKind: 'laboratory',
            entries: [
              {
                draftId: 'draft-lab-1',
                fieldPath: 'investigation.items',
                operation: 'list-add',
                rowId: 'lab-agent-1',
                value: {
                  rowId: 'lab-agent-1',
                  catalogItemId: labItem.id,
                  indicationCode: labItem.allowedIndicationCodes[0]!,
                },
              },
            ],
          },
        ],
      },
    },
  })
  expect(propose1.status(), await propose1.text()).toBe(200)

  await initialRefresh
  await openWorkspaceTab(page, '病历')

  // B1：仅有未采纳草稿时，底部签批栏仍不出现；页签仅对非零项显示数字（处方为 0 不带数字），悬浮页签可展开详细明细卡片
  await expect(signBar).toHaveCount(0)
  const workTabs = page.getByRole('tablist', { name: '工作分区' })
  const recordTab = workTabs.getByRole('tab', { name: '病历', exact: true })
  const diagnosisTab = workTabs.getByRole('tab', { name: '诊断', exact: true })
  const laboratoryTab = workTabs.getByRole('tab', { name: '检验', exact: true })
  const prescriptionTab = workTabs.getByRole('tab', { name: '处方', exact: true })
  await expect(recordTab).toContainText('2')
  await expect(diagnosisTab).toContainText('1')
  await expect(laboratoryTab).toContainText('1')
  await expect(prescriptionTab).not.toContainText('0')

  // 悬浮「病历」页签：先将指针移出刚点击的页签，核对底线对齐「病历」文字（不因数字徽章右偏）并展开待处理字段明细卡片
  await page.mouse.move(10, 10)
  const indicator = workTabs.locator('[data-slot="tabs-indicator"]')
  await expect.poll(async () => {
    const [labelBox, indBox] = await Promise.all([
      recordTab.locator('[data-tab-label]').boundingBox(),
      indicator.boundingBox(),
    ])
    if (!labelBox || !indBox) return 999
    return Math.abs((indBox.x + indBox.width / 2) - (labelBox.x + labelBox.width / 2))
  }).toBeLessThan(2)
  await recordTab.hover()
  const recordTooltip = page.getByTestId('doctor-case-section-record-pending-tooltip')
  await expect(recordTooltip).toBeVisible()
  await expect(recordTooltip).toContainText('病历 · 待处理')
  await expect(recordTooltip).toContainText('主诉 · 助手草稿')
  await expect(recordTooltip).toContainText('现病史 · 助手草稿')

  // 悬浮「检验」页签：展开检验建议明细
  await laboratoryTab.hover()
  const labTooltip = page.getByTestId('doctor-case-section-laboratory-pending-tooltip')
  await expect(labTooltip).toBeVisible()
  await expect(labTooltip).toContainText('检验 · 助手建议')
  await expect(labTooltip).toContainText('检验申请建议')

  // 悬浮「诊断」页签：展开助手建议明细，点击切签后自动收起悬浮卡片，再切回「病历」继续测试
  await diagnosisTab.hover()
  const diagnosisTooltip = page.getByTestId('doctor-case-section-diagnosis-pending-tooltip')
  await expect(diagnosisTooltip).toBeVisible()
  await expect(diagnosisTooltip).toContainText('诊断 · 助手建议')
  await expect(diagnosisTooltip).toContainText('建议新增诊断')
  await diagnosisTab.click()
  await expect(diagnosisTab).toHaveAttribute('aria-selected', 'true')
  await expect(diagnosisTooltip).toBeHidden()
  await openWorkspaceTab(page, '病历')
  await page.mouse.move(10, 10)

  // 空字段原位淡色填充，不贴“助手建议”等文字标签
  const noteSection = page.locator('[data-changeset-section="record"]')
  await expect(noteSection.locator('[data-changeset-field="clinicalNote.chiefComplaint"]')).toHaveAttribute('data-changeset-draft-mode', 'fill')
  await expect(noteSection.locator('[data-changeset-field="clinicalNote.presentIllness"]')).toHaveAttribute('data-changeset-draft-mode', 'fill')
  await expect(noteSection).not.toContainText('助手建议')

  const consultationDraft = '是否伴有夜间咳嗽？'
  const consultation = await openFloatingConsultation(page)
  await consultation.getByRole('textbox', { name: '向患者提问', exact: true }).fill(consultationDraft)
  await collapseFloatingConsultation(page)

  // 医生直接在主诉字段连续键入：视同采纳并锁定字段、淡色消失、不丢焦点，且底部签批栏替代完诊栏出现
  const chiefInput = page.getByLabel('主诉', { exact: true })
  await chiefInput.click()
  await chiefInput.pressSequentially('，夜间加重')
  await expect(chiefInput).toBeFocused()
  await expect(chiefInput).toHaveValue('阵发性咳嗽伴发热两天，夜间加重')
  await chiefInput.blur()
  await expect(noteSection.locator('[data-changeset-field="clinicalNote.chiefComplaint"]')).not.toHaveAttribute('data-changeset-draft-mode', 'fill')
  await expect(signBar).toBeVisible()
  await expect(signBar.getByRole('button', { name: '核对门诊病历', exact: true })).toBeVisible()
  await expect(page.locator('.clinmesh-card-action')).toHaveCount(1)
  await expect(signBar.locator('[data-consultation-pill]')).toHaveAttribute('data-consultation-pill-placement', 'action-bar')
  // 主卡底部挂载签批栏时消除外层圆角框与内层重复顶边，保证单线清爽底栏与胶囊无挤压
  const signBarBorderStyle = await signBar.evaluate(el => {
    const outer = getComputedStyle(el)
    const inner = el.querySelector('.clinmesh-card-action')
    return {
      outerBorderRadius: outer.borderRadius,
      outerPaddingTop: outer.paddingTop,
      innerBorderTopWidth: inner ? getComputedStyle(inner).borderTopWidth : null,
    }
  })
  expect(signBarBorderStyle).toEqual({
    outerBorderRadius: '0px',
    outerPaddingTop: '0px',
    innerBorderTopWidth: '0px',
  })
  await openFloatingConsultation(page)
  await expect(consultation.getByRole('textbox', { name: '向患者提问', exact: true })).toHaveValue(consultationDraft)
  await collapseFloatingConsultation(page)

  // 第二轮智能体提出针对医生已锁定主诉字段：不覆盖医生内容，仅在字段底部展示单行「有补充建议 · 查看」
  const readCs = await page.request.get(
    `${server.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${outpatientCase.outpatientCaseId}`,
  )
  const csRev = ((await readCs.json()) as { changeset: { rev: number } }).changeset.rev
  const editPath = '**/api/his/v1/clinical-changesets/actions/edit'
  let release!: () => void
  const holdSave = new Promise<void>(resolve => { release = resolve })
  let saves = 0
  await page.route(editPath, async route => {
    saves++
    await holdSave
    await route.continue()
  })
  const assessment = noteSection.locator('[data-clinical-document-field="assessment"] textarea')
  const pendingText = '医生尚未提交的评估'
  await assessment.fill(pendingText)
  await expect.poll(() => saves).toBe(1)
  const refreshed = waitForDraftRead(csRev + 1)
  await chiefInput.focus()
  const scrollOffsets = () => chiefInput.evaluate(element => {
    const offsets = []
    for (let node = element.parentElement; node; node = node.parentElement) offsets.push(node.scrollTop)
    return offsets
  })
  const beforeRefresh = await scrollOffsets()
  const propose2 = await page.request.post(`${server.origin}/api/his/v1/clinical-changesets/actions/propose`, {
    headers: {
      authorization: `Bearer ${agentToken}`,
      'content-type': 'application/json',
      'idempotency-key': `e2e-propose-2-${randomUUID()}`,
      origin: server.origin,
    },
    data: {
      input: {
        subjectKind: 'outpatient',
        subjectId: outpatientCase.outpatientCaseId,
        expectedRev: csRev,
        turnId: 'e2e-turn-2',
        proposals: [
          {
            groupKind: 'clinical-note',
            entries: [
              {
                // 与在途评估同时写同一字段，必须保留医生裁决；仅更新主诉可直接合并。
                draftId: 'draft-assessment-suggest-2',
                fieldPath: 'clinicalNote.assessment',
                operation: 'set',
                value: '咳嗽伴发热，待排呼吸道感染',
              },
              {
                draftId: 'draft-cc-suggest-2',
                fieldPath: 'clinicalNote.chiefComplaint',
                operation: 'set',
                value: '咳嗽发热伴咽痛两天',
              },
            ],
          },
        ],
      },
    },
  })
  expect(propose2.status(), await propose2.text()).toBe(200)

  await refreshed
  const suggestionStrip = page.getByTestId('draft-suggestion-strip-clinicalNote.chiefComplaint')
  await expect(suggestionStrip).toBeVisible({ timeout: 10_000 })
  await expect(suggestionStrip.locator('del')).toContainText('阵发性咳嗽伴发热两天，夜间加重')
  await expect(suggestionStrip).toContainText('咳嗽发热伴咽痛两天')
  const compareBox = noteSection.locator('[data-changeset-field="clinicalNote.chiefComplaint"]')
  await expect(compareBox.getByRole('button', { name: '保留', exact: true })).toBeVisible()
  await expect(chiefInput).toBeFocused()
  expect(await scrollOffsets()).toEqual(beforeRefresh)
  await expect(chiefInput).toHaveValue('阵发性咳嗽伴发热两天，夜间加重')

  await expect(assessment).toHaveValue(pendingText)
  const conflict = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/edit'))
  release()
  expect((await conflict).status()).toBe(409)
  const retry = page.getByRole('button', { name: '核对后重试保存', exact: true })
  await expect(retry).toBeVisible()
  await expect(page.getByText(/助手已更新.*评估/)).toBeVisible()
  await expect(assessment).toHaveValue(pendingText)
  expect(saves).toBe(1)
  const saved = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/edit'))
  await retry.click()
  expect((await saved).status()).toBe(200)
  await page.unroute(editPath)

  // 冲突直接对照原文与建议，只允许替换或保留。
  await expect(compareBox).toBeVisible()
  await expect(chiefInput).toHaveValue('阵发性咳嗽伴发热两天，夜间加重')
  await expect(compareBox).toContainText('咳嗽发热伴咽痛两天')
  await expect(compareBox.getByRole('button', { name: '替换', exact: true })).toBeVisible()
  await expect(compareBox.getByRole('button', { name: '追加', exact: true })).toHaveCount(0)
  await compareBox.getByRole('button', { name: '保留', exact: true }).click()
  await expect(compareBox.getByRole('button', { name: '保留', exact: true })).toHaveCount(0)
  await expect(suggestionStrip).toHaveCount(0)
  await expect(chiefInput).toHaveValue('阵发性咳嗽伴发热两天，夜间加重')

  // 诊断页签：助手新增行淡色插入，区块顶部点击「全部采纳」后转为已采纳行，底部签批栏变为 2 组
  await openWorkspaceTab(page, '诊断')
  const dxRegion = page.getByRole('region', { name: '待签批诊断清单', exact: true })
  await expect(dxRegion.locator('[data-changeset-row-mode="agent-add"]')).toHaveCount(1)
  const dxAdoption = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/adopt'))
  await dxRegion.getByRole('button', { name: '全部采纳', exact: true }).click()
  const adopted = await dxAdoption
  expect(adopted.status(), await adopted.text()).toBe(200)
  expect(adopted.request().postDataJSON().input.draftIds).toEqual(['draft-dx-1'])
  await expect(dxRegion.locator('[data-changeset-row-mode="agent-add"]')).toHaveCount(0)
  await expect(dxRegion.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
  await expect(signBar.getByRole('button', { name: '核对2 组医嘱与记录', exact: true })).toBeVisible()

  // 检验页签：助手新增行可通过区块顶部「撤销本轮」撤回
  await openWorkspaceTab(page, '检验')
  const labRegion = page.getByRole('region', { name: '待签批检验检查', exact: true })
  await expect(labRegion.locator('[data-changeset-row-mode="agent-add"]')).toHaveCount(1)
  await signBar.getByRole('button', { name: '核对2 组医嘱与记录', exact: true }).click()
  const preview = page.getByRole('alertdialog', { name: '签署前核对', exact: true })
  await expect(preview).toContainText('阵发性咳嗽伴发热两天，夜间加重')
  await expect(preview).toContainText(fever.nameZh)
  await expect(preview).not.toContainText('咳嗽发热伴咽痛两天')
  await expect(preview).not.toContainText(labItem.nameZh)
  await expect(preview).toContainText('条未处理草稿')
  await preview.getByRole('button', { name: '返回修改', exact: true }).click()
  await labRegion.getByRole('button', { name: '撤销本轮', exact: true }).click()
  await expect(labRegion.locator('[data-changeset-row-mode="agent-add"]')).toHaveCount(0)
  expect(pageErrors).toEqual([])
})

test('unsigned prerequisite notice offers bundle-signing clinical note, primary diagnosis, and laboratory order together', async ({
  page,
  singleTrackServer: server,
  outpatientCase,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await openStartedOutpatientCase(page, server.origin, server.password, { assertStartGate: true })

  const catalog = clinicalCatalogSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/catalogs/clinical`)).json(),
  )
  const fever = catalog.diagnoses.find(item => item.code === 'R50.9')!

  // 依次在门诊病历、诊断、功能检查页签暂存待签批内容（全部未签批）
  await openWorkspaceTab(page, '病历')
  const fields: ReadonlyArray<readonly [string, string]> = [
    ['主诉', defaultE2eOutpatientGateDocument.chiefComplaint],
    ['现病史', defaultE2eOutpatientGateDocument.historyOfPresentIllness],
    ['体格检查', defaultE2eOutpatientGateDocument.physicalExamination],
    ['评估', defaultE2eOutpatientGateDocument.assessment],
    ['处置', defaultE2eOutpatientGateDocument.disposition],
    ['随访', defaultE2eOutpatientGateDocument.followUp],
  ]
  for (const [label, value] of fields) {
    await page.getByLabel(label, { exact: true }).fill(value)
  }
  await page.getByLabel('随访', { exact: true }).blur()

  await openWorkspaceTab(page, '诊断')
  await addInlineDiagnosis(page, { query: fever.nameZh, name: fever.nameZh, code: fever.code })

  await openWorkspaceTab(page, '检验')
  await addInlineExamination(page, { name: '常规十二导联心电图', indication: '阵发性咳嗽伴发热，常规排查心电改变' })

  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  await expect(signBar.getByRole('button', { name: '核对3 组医嘱与记录', exact: true })).toBeVisible()

  // 仅勾选「功能检查」发起签批：触发 409 CHANGESET_PREREQUISITE_UNSIGNED，原位出现「一并签署病历与诊断」入口
  await signBar.locator('[data-changeset-scope-trigger="true"]').click()
  const selector = page.locator('[data-changeset-group-selector="true"]')
  await selector.getByRole('checkbox', { name: '门诊病历', exact: true }).click()
  await selector.getByRole('checkbox', { name: '诊断', exact: true }).click()
  await page.keyboard.press('Escape')
  await signBar.getByRole('button', { name: '核对1 项检验检查', exact: true }).click()

  const prerequisiteNotice = signBar.locator('[data-changeset-prerequisite-notice="true"]')
  await expect(prerequisiteNotice).toBeVisible()
  await prerequisiteNotice.getByRole('button', { name: '一并签署病历与诊断', exact: true }).click()

  const summaryDialog = page.getByRole('alertdialog', { name: '签署前核对', exact: true })
  await expect(summaryDialog).toBeVisible()
  await expect(summaryDialog).toContainText(fever.nameZh)
  await expect(summaryDialog).toContainText('常规十二导联心电图')
  const signResp = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign')
  await summaryDialog.getByRole('button', { name: /^签(?:发|署)/ }).click()
  expect((await signResp).status()).toBe(200)
  await expect(summaryDialog).toHaveCount(0)
  await expect(signBar).toHaveCount(0)

  const detail = doctorCaseDetailSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${outpatientCase.outpatientCaseId}`)).json(),
  )
  expect(detail.clinicalDocument?.signed.length).toBeGreaterThanOrEqual(1)
  expect(detail.diagnosis?.confirmation?.entries.some(entry => entry.role === 'primary')).toBe(true)
  expect(detail.examinationRequests?.requests).toHaveLength(1)
  expect(detail.examinationRequests?.requests[0]?.service.name).toBe('常规十二导联心电图')
})

test('W3-24 直接修改当前预填后独立手写，另一位提出者的建议仍可单独丢弃', async ({ page, singleTrackServer: server, outpatientCase }) => {
  await openStartedOutpatientCase(page, server.origin, server.password)
  const subjectId = outpatientCase.outpatientCaseId
  const endpoint = `${server.origin}/api/his/v1/clinical-changesets/actions`
  const propose = async (expectedRev: number, draftId: string, value: string) => {
    const token = await issueClinicalAssistGrant(server)
    const response = await page.request.post(`${endpoint}/propose`, {
      headers: { origin: server.origin, 'idempotency-key': randomUUID(), authorization: `Bearer ${token}` },
      data: { input: { subjectKind: 'outpatient', subjectId, expectedRev, turnId: draftId,
        proposals: [{ groupKind: 'clinical-note', entries: [{ draftId, fieldPath: 'clinicalNote.presentIllness', operation: 'set', value }] }],
      } },
    })
    expect(response.status(), await response.text()).toBe(200)
    return proposeClinicalChangesetResponseSchema.parse(await response.json()).data.changeset
  }
  const first = await propose(0, 'history-one', '第一份合成病史')
  const second = await propose(first.rev, 'history-two', '第二份合成病史')
  const { groupId, agentDrafts } = second.groups[0]!
  expect(new Set(agentDrafts.map(draft => draft.proposedByActorId)).size).toBe(2)
  await page.reload()
  await openWorkspaceTab(page, '病历')
  const history = page.getByLabel('现病史', { exact: true })
  await expect(history).toHaveValue('第二份合成病史')
  const edit = async (value: string) => {
    const saved = page.waitForResponse(response => response.url() === `${endpoint}/edit` && response.request().method() === 'POST')
    await history.fill(value)
    await history.blur()
    return editClinicalChangesetResponseSchema.parse(await (await saved).json()).data
  }
  const direct = await edit('第二份合成病史，医生核对')
  expect(direct.adoptedEntries).toMatchObject([{ groupId, draftId: 'history-two', proposedByActorId: agentDrafts[1]!.proposedByActorId }])
  const suggestion = page.getByTestId('draft-suggestion-strip-clinicalNote.presentIllness')
  await expect(suggestion).toBeVisible()
  const manual = await edit('医生独立手写病史')
  expect(manual.adoptedEntries).toEqual([])
  expect(manual.changeset.groups[0]!.agentDrafts).toEqual([agentDrafts[0]])
  const compare = page.locator('[data-changeset-field="clinicalNote.presentIllness"]')
  await expect(compare.getByRole('button', { name: '替换', exact: true })).toBeVisible()
  await expect(compare).toContainText('第一份合成病史')
  const dismissed = page.waitForResponse(response => response.url() === `${endpoint}/dismiss` && response.request().method() === 'POST')
  await compare.getByRole('button', { name: '保留', exact: true }).click()
  const response = await dismissed
  expect(response.status()).toBe(200)
  expect(response.request().postDataJSON()).toMatchObject({ input: { groupId, mode: 'entries', draftIds: ['history-one'] } })
  await expect(suggestion).toHaveCount(0)
  await expect(history).toHaveValue('医生独立手写病史')
})

test('W3-20 同组只采纳评估，签批刷新后家族史只计一次且可继续采纳修订', async ({ page, singleTrackServer: server, outpatientCase }) => {
  await openStartedOutpatientCase(page, server.origin, server.password)
  const subjectId = outpatientCase.outpatientCaseId
  const baseUrl = `${server.origin}/api/his/v1`
  const document = defaultE2eOutpatientGateDocument
  const note = {
    chiefComplaint: document.chiefComplaint,
    presentIllness: document.historyOfPresentIllness,
    physicalExamination: document.physicalExamination,
    disposition: document.disposition,
    followUp: document.followUp,
  }
  const edit = await page.request.post(`${baseUrl}/clinical-changesets/actions/edit`, {
    headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, server.origin)) },
    data: { input: {
      subjectKind: 'outpatient', subjectId, expectedRev: 0,
      edits: [{ groupKind: 'clinical-note', operations: Object.entries(note).map(([key, value]) => ({
        kind: 'set', fieldPath: `clinicalNote.${key}`, value,
      })) }],
    } },
  })
  expect(edit.status(), await edit.text()).toBe(200)
  const edited = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
  const token = await issueClinicalAssistGrant(server)
  const proposal = await page.request.post(`${baseUrl}/clinical-changesets/actions/propose`, {
    headers: { origin: server.origin, 'idempotency-key': randomUUID(), authorization: `Bearer ${token}` },
    data: { input: {
      subjectKind: 'outpatient', subjectId, expectedRev: edited.rev, turnId: 'partial-note',
      proposals: [{ groupKind: 'clinical-note', entries: [
        { draftId: 'assessment', fieldPath: 'clinicalNote.assessment', operation: 'set', value: document.assessment },
        { draftId: 'family', fieldPath: 'clinicalNote.familyHistory', operation: 'set', value: document.familyHistory },
      ] }],
    } },
  })
  expect(proposal.status(), await proposal.text()).toBe(200)
  const proposed = proposeClinicalChangesetResponseSchema.parse(await proposal.json()).data.changeset
  expect(proposed.groups.flatMap(group => group.agentDrafts.map(draft => draft.draftId))).toEqual(['assessment', 'family'])
  const tab = page.getByRole('tablist', { name: '工作分区' }).getByRole('tab', { name: '病历', exact: true })
  const expectRecordCount = async (count: number) => {
    const badge = tab.locator('[data-slot="badge"]')
    await expect(badge).toBeVisible()
    await expect(badge).toHaveText(String(count))
    await expect(tab).toHaveAccessibleDescription(new RegExp(`^正在办理，待办 ${count} 项`))
  }
  const adopt = async (field: string) => {
    const container = page.locator(`[data-changeset-field="clinicalNote.${field}"]`)
    await container.hover()
    await container.getByRole('button', { name: '采纳', exact: true }).click()
    await expect(container).not.toHaveAttribute('data-changeset-draft-mode', 'fill')
  }
  const sign = async (remaining: number) => {
    await page.getByRole('button', { name: '核对门诊病历', exact: true }).click()
    const dialog = page.getByRole('alertdialog', { name: '签署前核对' })
    await expect(dialog.locator('[data-preview-group-id]')).toHaveCount(1)
    const confirm = dialog.getByRole('button', { name: '签署门诊病历', exact: true })
    if (remaining) await expect(page.getByText('另有 1 条未处理草稿', { exact: false })).toBeVisible()
    const response = page.waitForResponse(result => result.url() === `${baseUrl}/clinical-changesets/actions/sign` && result.request().method() === 'POST')
    await confirm.click()
    const signed = signClinicalChangesetResponseSchema.parse(await (await response).json()).data
    expect(signed.outcome).toBe('committed')
    expect(signed.changeset.groups.flatMap(group => group.agentDrafts)).toHaveLength(remaining)
    const detail = doctorCaseDetailSchema.parse(await (await page.request.get(`${baseUrl}/doctor/cases/${subjectId}`)).json())
    return detail.clinicalDocument!.signed
  }

  await page.reload()
  await openWorkspaceTab(page, '病历')
  // 页签合计已采纳的待签组和逐条未处理建议。
  await expectRecordCount(3)
  await adopt('assessment')
  await expectRecordCount(2)
  const first = await sign(1)
  expect(first).toHaveLength(1)
  expect(first[0]!.content.assessment).toBe(document.assessment)
  expect(first[0]!.content.familyHistory).toBeUndefined()

  await page.reload()
  await openWorkspaceTab(page, '病历')
  await expectRecordCount(1)
  await expect(page.locator('[data-changeset-sign-bar="true"]')).toHaveCount(0)
  await expect(page.locator('[data-changeset-field="clinicalNote.familyHistory"] textarea')).toHaveValue(document.familyHistory!)
  await adopt('familyHistory')
  await expectRecordCount(1)
  const second = await sign(0)
  expect(second).toHaveLength(2)
  expect(second[0]).toEqual(first[0])
  expect(second[1]!.content.familyHistory).toBe(document.familyHistory)
})

test('first-note prefilled baseline survives leaving the record tab and signs with the displayed fields', async ({ page, singleTrackServer: server, outpatientCase }) => {
  await openStartedOutpatientCase(page, server.origin, server.password)
  await openWorkspaceTab(page, '病历')
  const baseline = {
    chiefComplaint: await page.getByLabel('主诉', { exact: true }).inputValue(),
    historyOfPresentIllness: await page.getByLabel('现病史', { exact: true }).inputValue(),
    physicalExamination: await page.getByLabel('体格检查', { exact: true }).inputValue(),
  }
  for (const value of Object.values(baseline)) expect(value.length).toBeGreaterThan(0)
  for (const [label, value] of [['评估', defaultE2eOutpatientGateDocument.assessment], ['处置', defaultE2eOutpatientGateDocument.disposition], ['随访', defaultE2eOutpatientGateDocument.followUp]] as const) {
    await page.getByLabel(label, { exact: true }).fill(value)
  }
  await page.getByLabel('随访', { exact: true }).blur()
  await openWorkspaceTab(page, '诊断')
  const catalog = clinicalCatalogSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/catalogs/clinical`)).json())
  const fever = catalog.diagnoses.find(item => item.code === 'R50.9')!
  await addInlineDiagnosis(page, { query: fever.nameZh, name: fever.nameZh, code: fever.code })
  await page.getByRole('button', { name: '核对2 组医嘱与记录', exact: true }).click()
  const confirmation = page.getByRole('alertdialog', { name: '签署前核对', exact: true })
  await expect(confirmation).toBeVisible()
  const response = page.waitForResponse(result => new URL(result.url()).pathname.endsWith('/clinical-changesets/actions/sign') && result.request().method() === 'POST')
  await confirmation.getByRole('button', { name: /^签(?:发|署)/ }).click()
  expect((await response).status()).toBe(200)
  const detail = doctorCaseDetailSchema.parse(await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${outpatientCase.outpatientCaseId}`)).json())
  expect(detail.clinicalDocument?.signed[0]?.content).toMatchObject({ ...baseline, assessment: defaultE2eOutpatientGateDocument.assessment, disposition: defaultE2eOutpatientGateDocument.disposition, followUp: defaultE2eOutpatientGateDocument.followUp })
  expect(detail.diagnosis?.confirmation?.entries.some(entry => entry.role === 'primary')).toBe(true)
})

test('B6 legacy sessionStorage migration banner migrates old drafts into changeset and supports one-click discard', async ({
  page,
  singleTrackServer: server,
  outpatientCase,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await openStartedOutpatientCase(page, server.origin, server.password, { assertStartGate: true })

  const detail = doctorCaseDetailSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${outpatientCase.outpatientCaseId}`)).json(),
  )
  const catalog = clinicalCatalogSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/catalogs/clinical`)).json(),
  )
  const fever = catalog.diagnoses.find(item => item.code === 'R50.9')!

  const dxKey = `clinmesh.outpatient-investigation.diagnosis:v1:${JSON.stringify(['scope', detail.caseId, detail.encounter.id, 'diagnosis'])}`
  const examKey = `clinmesh.outpatient-investigation.examination-form:${JSON.stringify([detail.caseId, detail.encounter.id])}`

  await page.evaluate(
    ({ dxKey: k1, examKey: k2, feverId }) => {
      sessionStorage.setItem(k1, JSON.stringify({
        version: 1,
        dirty: true,
        entries: [{ key: 'legacy-fever', catalogItemId: feverId, role: 'primary', note: '旧私稿迁入诊断' }],
      }))
      sessionStorage.setItem(k2, JSON.stringify({
        baseDraftVersion: 0,
        serviceId: 'examination-ecg-12-lead',
        indication: '旧私稿迁入心电图指征',
      }))
    },
    { dxKey, examKey, feverId: fever.id },
  )

  await page.reload()
  const banner = page.locator('[data-legacy-draft-migration-banner="true"]')
  await expect(banner).toBeVisible()
  await expect(banner).toContainText('发现未提交的本地草稿（2 项）')

  await assertAssistantCannotActivate(page, '迁入')
  await assertAssistantCannotActivate(page, '丢弃')
  await banner.getByRole('button', { name: '迁入', exact: true }).click()
  await expect(banner).toHaveCount(0)

  // 旧 sessionStorage 键已被清空，迁入内容已落库待签批变更
  const remaining = await page.evaluate(
    ({ dxKey: k1, examKey: k2 }) => [sessionStorage.getItem(k1), sessionStorage.getItem(k2)],
    { dxKey, examKey },
  )
  expect(remaining).toEqual([null, null])

  await openWorkspaceTab(page, '诊断')
  await expect(page.getByRole('region', { name: '待签批诊断清单', exact: true })).toContainText(fever.nameZh)
  await assertAssistantCannotActivate(page, `移除 ${fever.nameZh}`)
  await openWorkspaceTab(page, '检验')
  await expect(
    page.getByRole('region', { name: '待签批检验检查', exact: true })
      .getByRole('textbox', { name: '常规十二导联心电图 检查指征', exact: true }),
  ).toHaveValue('旧私稿迁入心电图指征')

  // 再次注入旧私稿并点击「丢弃」：无需二次确认即清除并收起横幅
  await page.evaluate(
    ({ examKey: k2 }) => {
      sessionStorage.setItem(k2, JSON.stringify({
        baseDraftVersion: 0,
        serviceId: 'examination-ecg-12-lead',
        indication: '应被一键丢弃的旧私稿',
      }))
    },
    { examKey },
  )
  await page.reload()
  await expect(banner).toBeVisible()
  await expect(banner).toContainText('发现未提交的本地草稿（1 项）')
  await banner.getByRole('button', { name: '丢弃', exact: true }).click()
  await expect(banner).toHaveCount(0)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(await page.evaluate(k => sessionStorage.getItem(k), examKey)).toBeNull()
})

base('shows graceful notice without crashing when clinical-proposal module is not enabled', async ({
  page,
  webRoot,
}) => {
  const server = await startSingleTrackServer(webRoot)
  try {
    await startConsultationCase(server.runtime, server.password, server.origin, {
      chiefComplaint: '常规复诊咨询',
      temperatureC: 36.8,
    })
    // 全院预设锁定必选域；在允许切换业务域的专科预设通过管理员 API 关闭并重启。
    server.runtime.dataGovernance.assemblyStore.write(createDefaultRuntimeAssemblyProfile({ preset: 'specialist-lite' }))
    const lite = await server.restartFromProfile()
    expect(lite.bootedModules).toContain('clinical-proposal')
    const login = await lite.app.request('/api/auth/sign-in/email', {
      method: 'POST', headers: { origin: server.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password: server.password }),
    })
    expect(login.status).toBe(200)
    const disabled = await lite.app.request('/api/assembly/v1/profile', {
      method: 'PUT', headers: {
        cookie: login.headers.get('set-cookie')!.split(';')[0]!, origin: server.origin,
        'content-type': 'application/json', 'x-clinmesh-practitioner-role': 'practitioner-role-administrator',
      },
      body: JSON.stringify({ enabledModules: lite.activeProfile.enabledModules.filter(id => id !== 'clinical-proposal') }),
    })
    expect(disabled.status, await disabled.clone().text()).toBe(200)
    expect((await server.restartFromProfile()).bootedModules).not.toContain('clinical-proposal')
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))

    await openStartedOutpatientCase(page, server.origin, server.password)
    const notice = page.getByTestId('clinical-proposal-disabled-notice')
    await expect(notice).toBeVisible()
    await expect(notice).toContainText('待签批变更模块未启用')
    await expect(page.locator('[data-changeset-sign-bar="true"]')).toHaveCount(0)
    expect(pageErrors).toEqual([])
  } finally {
    await server.close()
  }
})

test('#1125 底部签批栏 A+C 融合：分段向上浮层零顶推、退回紧凑胶囊、弹窗内全分区轻闪定位与跳过拦截原地重演签署', async ({
  page,
  singleTrackServer: server,
  outpatientCase,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await openStartedOutpatientCase(page, server.origin, server.password)

  const subjectId = outpatientCase.outpatientCaseId
  const catalog = clinicalCatalogSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/catalogs/clinical`)).json(),
  )
  const fever = catalog.diagnoses.find(item => item.nameZh.includes('上呼吸道')) ?? catalog.diagnoses[0]!

  // 写入患者奥司他韦活动过敏史，制造真实的处方硬拦截
  const scope = { workspaceId: 'workspace-demo', epoch: 'epoch-1' }
  server.runtime.fhir.create(scope, {
    resourceType: 'AllergyIntolerance',
    id: randomUUID(),
    clinicalStatus: { coding: [{ code: 'active', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical' }] },
    verificationStatus: { coding: [{ code: 'confirmed', system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification' }] },
    category: ['medication'],
    code: { coding: [{ code: 'OSELTAMIVIR', display: '磷酸奥司他韦胶囊过敏' }], text: '磷酸奥司他韦胶囊过敏' },
    patient: { reference: `Patient/${outpatientCase.patientId}` },
  })

  // 通过真实变更集接口一次性构造 4 组待签草稿（病历 + 诊断 + 功能检查 + 含过敏冲突药的处方）
  const endpoint = `${server.origin}/api/his/v1/clinical-changesets`
  const current = readClinicalChangesetResponseSchema.parse(
    await (await page.request.get(`${endpoint}?subjectKind=outpatient&subjectId=${subjectId}`)).json(),
  ).changeset
  const editResp = await page.request.post(`${endpoint}/actions/edit`, {
    headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...await currentRoleHeader(page, server.origin) },
    data: {
      input: {
        subjectKind: 'outpatient',
        subjectId,
        expectedRev: current?.rev ?? 0,
        edits: [
          {
            groupKind: 'clinical-note',
            action: 'patch',
            operations: [
              { kind: 'set', fieldPath: 'clinicalNote.chiefComplaint', value: defaultE2eOutpatientGateDocument.chiefComplaint },
              { kind: 'set', fieldPath: 'clinicalNote.presentIllness', value: defaultE2eOutpatientGateDocument.historyOfPresentIllness },
              { kind: 'set', fieldPath: 'clinicalNote.physicalExamination', value: defaultE2eOutpatientGateDocument.physicalExamination },
              { kind: 'set', fieldPath: 'clinicalNote.assessment', value: defaultE2eOutpatientGateDocument.assessment },
              { kind: 'set', fieldPath: 'clinicalNote.disposition', value: defaultE2eOutpatientGateDocument.disposition },
              { kind: 'set', fieldPath: 'clinicalNote.followUp', value: defaultE2eOutpatientGateDocument.followUp },
            ],
          },
          {
            groupKind: 'diagnosis-set',
            action: 'patch',
            operations: [
              { kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: 'dx-1', value: { catalogItemId: fever.id, role: 'primary', verificationStatus: 'confirmed' } },
            ],
          },
          {
            groupKind: 'investigation-batch',
            investigationKind: 'examination',
            action: 'patch',
            operations: [
              { kind: 'upsert-row', fieldPath: 'investigation.items', rowId: 'exam-1', value: { serviceId: 'examination-ecg-12-lead', indication: '发热伴胸闷排查心电改变' } },
            ],
          },
          {
            groupKind: 'prescription-sheet',
            action: 'patch',
            operations: [
              { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-safe', value: { catalogItemId: 'medication-acetaminophen', doseText: '0.5 g', frequencyCode: 'PRN', routeCode: 'PO', quantity: 3 } },
              { kind: 'upsert-row', fieldPath: 'prescription.items', rowId: 'rx-blocked', value: { catalogItemId: 'medication-oseltamivir', doseText: '75 mg', frequencyCode: 'BID', routeCode: 'PO', quantity: 10, courseDays: 5 } },
            ],
          },
        ],
      },
    },
  })
  expect(editResp.status(), await editResp.text()).toBe(200)
  await page.reload()

  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  const scopeTrigger = signBar.locator('[data-changeset-scope-trigger="true"]')
  await expect(scopeTrigger).toBeVisible()
  await expect(scopeTrigger).toContainText('4/4 项')
  await expect(signBar.getByRole('button', { name: '核对4 组医嘱与记录', exact: true })).toBeVisible()

  // 1) 三栏宽度下展开向上浮层：底栏高度恒定不增高、正文零横向溢出且浮层锚定在触发器上方
  const barBoxBefore = await signBar.boundingBox()
  expect(barBoxBefore).not.toBeNull()
  expect(barBoxBefore!.height).toBeLessThanOrEqual(60)
  const triggerBox = await scopeTrigger.boundingBox()
  expect(triggerBox).not.toBeNull()

  await scopeTrigger.click()
  const scopePopover = page.locator('[data-changeset-group-selector="true"]')
  await expect(scopePopover).toBeVisible()
  const barBoxWithPopover = await signBar.boundingBox()
  const popoverBox = await scopePopover.boundingBox()
  expect(barBoxWithPopover!.height).toBeCloseTo(barBoxBefore!.height, 0)
  expect(popoverBox).not.toBeNull()
  expect(popoverBox!.y + popoverBox!.height).toBeLessThanOrEqual(triggerBox!.y + 4)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(scopePopover).toHaveCount(0)

  // 2) 点击核对 4 组 -> 处方过敏硬拦截；点「返回修改」后底栏零裸列表、高度不变、左下出现紧凑红胶囊
  await signBar.getByRole('button', { name: '核对4 组医嘱与记录', exact: true }).click()
  const dialog = page.getByRole('alertdialog', { name: '签署前核对', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('[data-modal-scope-bar="true"]')).toBeVisible()
  await expect(dialog.getByRole('button', { name: '跳过 1 项拦截，先核对可签的 3 组', exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '返回修改', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('list', { name: '最近预演问题' })).toHaveCount(0)

  const blockerPill = signBar.locator('[data-changeset-blocker-pill="true"]')
  await expect(blockerPill).toBeVisible()
  await expect(blockerPill).toContainText('1 项签批拦截 · 查看')
  const barBoxAfterReturn = await signBar.boundingBox()
  expect(barBoxAfterReturn!.height).toBeCloseTo(barBoxBefore!.height, 0)

  // 3) 校验窄屏 390×844 与深色主题下零横向溢出
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect(scopeTrigger).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1)
  await page.evaluate(() => document.documentElement.classList.remove('dark'))
  await page.setViewportSize({ width: 1280, height: 800 })

  // 4) 弹窗内点击处方卡「前往修改 →」自动切至处方页并轻闪定位冲突药行
  await page.evaluate(() => {
    const flashed: string[] = []
    ;(window as unknown as { __signBarFlashed?: string[] }).__signBarFlashed = flashed
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target instanceof HTMLElement && record.target.getAttribute('data-proposal-locate-flash') === 'true') {
          flashed.push(record.target.getAttribute('data-changeset-field') ?? '')
        }
      }
    })
    observer.observe(document, { subtree: true, attributes: true, attributeFilter: ['data-proposal-locate-flash'] })
  })
  await signBar.getByRole('button', { name: '核对4 组医嘱与记录', exact: true }).click()
  await expect(dialog).toBeVisible()
  await dialog.locator('[data-preview-group-id]').filter({ hasText: '处方' }).getByRole('button', { name: '前往修改 →', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-changeset-field="prescription.items[rx-blocked]"]')).toBeVisible()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __signBarFlashed?: string[] }).__signBarFlashed ?? []))
    .toContain('prescription.items[rx-blocked]')

  // 5) 再次打开弹窗，一键「跳过 1 项拦截，先核对可签的 3 组」原地重演刷新后人工签署，剩余单组自动隐藏分段触发器
  await signBar.getByRole('button', { name: '核对4 组医嘱与记录', exact: true }).click()
  await expect(dialog).toBeVisible()
  const rePreviewResp = page.waitForResponse(
    response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/preview-sign',
  )
  await dialog.getByRole('button', { name: '跳过 1 项拦截，先核对可签的 3 组', exact: true }).click()
  expect((await rePreviewResp).status()).toBe(200)

  const confirmThreeBtn = dialog.getByRole('button', { name: '签署3 组医嘱与记录', exact: true })
  await expect(confirmThreeBtn).toBeEnabled()
  const signResp = page.waitForResponse(
    response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign',
  )
  await confirmThreeBtn.click()
  expect((await signResp).status()).toBe(200)
  await expect(dialog).toHaveCount(0)

  // 仅剩 1 组处方待签 -> 右侧分段触发器自动隐藏，保持单按钮零噪音
  await expect(signBar.getByRole('button', { name: '核对处方（2 种药）', exact: true })).toBeVisible()
  await expect(signBar.locator('[data-changeset-scope-trigger="true"]')).toHaveCount(0)
})
