// @vitest-environment jsdom
import { fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react'
import { useInpatientReceiptRecoveryPending } from '../../shell/inpatient-write-intent.ts'
import userEvent from '@testing-library/user-event'
import { legacyStopDraftKey, orderDraftKey } from '../pharmacy/index.ts'
import { investigationDraftKey } from '../diagnostics/index.ts'
import { postopDraftKey } from './inpatient-postop-drafts.ts'
import { pendingInpatientAction } from './pending-action.fixture.ts'
import { clinicalChangesetViewSchema, editClinicalChangesetRequestSchema } from '@clinmesh/contracts/clinical-proposal'
import { afterEach, expect, it } from 'vitest'
import { admission, cleanupSingleTrack, medication, mountSingleTrack, session, singleTrackPreview, singleTrackSignResult } from './inpatient-single-track.fixture.tsx'
import { clinmeshUiAgentBridge } from '../../shell/ui-agent-bridge.ts'

afterEach(cleanupSingleTrack)

function medicationChangeset() {
  const now = '2026-08-24T01:00:00Z'
  return clinicalChangesetViewSchema.parse({ changesetId: 'med-orders', patientId: admission.patientId, subjectKind: 'inpatient', subjectId: admission.id,
    rev: 1, status: 'open', attentionReason: null, lastPreviewRev: null, lastPreviewAt: null, openedByActorId: session.actor.actorId,
    closedReason: null, closedAt: null, createdAt: now, updatedAt: now, groups: [{ groupId: 'med-1', groupKind: 'inpatient-order', orderAction: 'issue',
      investigationKind: null, stepNo: 5, createdSeq: 1, status: 'draft', lockedFieldPaths: [], agentDrafts: [], executionBinding: null,
      downstreamStatus: null, downstreamSource: null, downstreamReason: null, returnResolution: null, createdAt: now, updatedAt: now,
      payload: { kind: 'medication', duration: 'long', catalogItemId: medication.id, catalogVersion: 1, doseText: '5 mg', doseQuantity: 1, frequencyCode: 'QD', routeCode: 'PO' } }] })
}

it('住院直接修改预填剂量只采纳该字段，换算数量不携带来源', async () => {
  const changeset = medicationChangeset(), group = changeset.groups[0]!
  delete group.payload.doseText
  group.agentDrafts.push({ draftId: 'dose-fill', turnId: 'turn-1', fieldPath: 'inpatientOrder.doseText', kind: 'fill', value: '5 mg',
    proposedByActorId: 'actor-clinician-assistant', proposedByPractitionerRoleId: null, proposedAt: group.createdAt, sourceReferences: [],
    stale: false, staleReason: null, staleDetectedAt: null, precheck: { status: 'passed', cdsEvaluated: false, checkedAt: group.createdAt, issues: [] } })
  const mounted = mountSingleTrack('orders', { changeset, medicationCatalog: true })
  const dose = await screen.findByRole('textbox', { name: '每次剂量' })
  expect(dose).toHaveProperty('value', '5 mg')
  fireEvent.change(dose, { target: { value: '10 mg' } })
  fireEvent.blur(dose)
  await waitFor(() => expect(mounted.readChangeset()?.rev).toBe(2))
  const request = mounted.requests.find(request => request.path.endsWith('/actions/edit'))!
  expect(editClinicalChangesetRequestSchema.parse(JSON.parse(String(request.init?.body))).input.edits[0]?.operations).toEqual([
    { kind: 'set', fieldPath: 'inpatientOrder.doseText', value: '10 mg', adoptedFromDraftId: 'dose-fill' },
    { kind: 'set', fieldPath: 'inpatientOrder.doseQuantity', value: 2 },
  ])
})

it.each([
  { frequencyCode: undefined, expected: 'PRN' },
  { frequencyCode: 'QD', expected: 'QD' },
])('住院 prn 草稿按临时医嘱和实际频次 $expected 确认', async ({ frequencyCode, expected }) => {
  const changeset = medicationChangeset()
  const payload = changeset.groups[0]!.payload
  payload.duration = 'prn'
  if (frequencyCode === undefined) delete payload.frequencyCode
  else payload.frequencyCode = frequencyCode
  mountSingleTrack('orders', { changeset, medicationCatalog: true })
  fireEvent.click(await screen.findByRole('button', { name: '签批 (1)' }))
  const bar = within(screen.getByRole('region', { name: '签批与待批准操作' }))
  await bar.findByRole('button', { name: '确认签批' })
  expect(bar.getByText(`5 mg · 频次 ${expected} · 途径 PO · 每次数量 1 · 临时`)).toBeDefined()
})

it('住院药品目录缺项时保留用法但禁止确认签批', async () => {
  mountSingleTrack('orders', { changeset: medicationChangeset() })
  fireEvent.click(await screen.findByRole('button', { name: '签批 (1)' }))
  const bar = within(screen.getByRole('region', { name: '签批与待批准操作' }))
  expect(await bar.findByRole('button', { name: '确认签批' })).toHaveProperty('disabled', true)
  expect(await bar.findByText(/名称不可用，请返回重试/)).toBeDefined()
  expect(bar.getByText(/5 mg · 频次 QD · 途径 PO · 每次数量 1 · 长期/)).toBeDefined()
})

it('住院目录刷新失败后旧药名不能放行确认，恢复后重新可签', async () => {
  let offline = false
  const mounted = mountSingleTrack('orders', { changeset: medicationChangeset(), medicationCatalog: true,
    onRequest: path => offline && path.endsWith('/clinical-catalog') ? new Response(null, { status: 503 }) : undefined })
  fireEvent.click(await screen.findByRole('button', { name: '签批 (1)' }))
  const bar = within(screen.getByRole('region', { name: '签批与待批准操作' }))
  const confirm = await bar.findByRole('button', { name: '确认签批' })
  await waitFor(() => expect(confirm).toHaveProperty('disabled', false))
  offline = true
  await mounted.refreshCatalog()
  await waitFor(() => expect(confirm).toHaveProperty('disabled', true))
  expect(bar.getByText(/名称不可用，请返回重试/)).toBeDefined()
  offline = false
  await mounted.refreshCatalog()
  await waitFor(() => expect(confirm).toHaveProperty('disabled', false))
})

it('住院单组修改后重预演在汇总中区分同药同剂量的两条医嘱', async () => {
  const changeset = medicationChangeset()
  const mounted = mountSingleTrack('orders', { changeset, medicationCatalog: true })
  fireEvent.click(await screen.findByRole('button', { name: '签批 (1)' }))
  const bar = within(screen.getByRole('region', { name: '签批与待批准操作' }))
  expect(await bar.findByText('确认签批：合成药品')).toBeDefined()
  expect(bar.getByText('5 mg · 频次 QD · 途径 PO · 每次数量 1 · 长期')).toBeDefined()
  const original = changeset.groups[0]!
  await mounted.updateChangeset({ ...changeset, rev: 2, groups: [
    { ...original, payload: { ...original.payload, duration: 'temporary', frequencyCode: 'ONCE', reason: '合成原因' } },
    { ...original, groupId: 'med-2', createdSeq: 2, payload: { ...original.payload, doseQuantity: 2 } },
  ] })
  fireEvent.click(await screen.findByRole('button', { name: '签批 (2)' }))
  const summary = within(await screen.findByRole('alertdialog'))
  const orders = summary.getAllByRole('listitem', { name: '合成药品' })
  expect(orders).toHaveLength(2)
  for (const order of orders) expect(within(order).getByText('合成药品')).toBeDefined()
  expect(within(orders[0]!).getByText('5 mg · 频次 ONCE · 途径 PO · 每次数量 1 · 临时 · 合成原因')).toBeDefined()
  expect(within(orders[1]!).getByText('5 mg · 频次 QD · 途径 PO · 每次数量 2 · 长期')).toBeDefined()
  expect(summary.queryByText('5 mg · 频次 QD · 途径 PO · 每次数量 1 · 长期')).toBeNull()
})

it('住院重取仅恢复当前组问题，另一窗口同修订替换预演即撤销确认', async () => {
  const s = mountSingleTrack(), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '选择饮食指导' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  const cs = s.readChangeset()!
  await user.click(await screen.findByRole('button', { name: '签批 (1)' }))
  expect(await screen.findByRole('button', { name: '确认签批' })).toBeTruthy()
  const preview = singleTrackPreview(cs, [{
    severity: 'hard-block', code: 'BLOCK', source: 'domain', message: '请核对饮食指导', overridable: false,
  }])
  const restored = { ...cs, lastPreview: { ...preview, payloadDigest: 'c'.repeat(64) }, lastPreviewRev: cs.rev, lastPreviewAt: preview.checkedAt }
  await s.updateChangeset(restored)
  const blockerPill = await screen.findByRole('button', { name: '1 项签批拦截 · 查看' })
  expect(screen.queryByRole('button', { name: '确认签批' })).toBeNull()
  await user.click(blockerPill)
  expect(await screen.findByText('请核对饮食指导')).toBeTruthy()
  await s.updateChangeset({ ...restored, lastPreview: { ...preview, subjectId: 'other-stay' } })
  await waitFor(() => expect(screen.queryByText('请核对饮食指导')).toBeNull())
  expect(screen.queryByRole('button', { name: '1 项签批拦截 · 查看' })).toBeNull()
  expect(s.requests.some(request => request.path.endsWith('/actions/sign'))).toBe(false)
})

it('被退回的住院组原位显示来源与理由，复制为可编辑新组且再次打开保留已改内容', async () => {
  const s = mountSingleTrack(), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '选择饮食指导' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  const before = s.readChangeset()!, original = before.groups[0]!
  await s.updateChangeset({ ...before, rev: before.rev + 1, status: 'attention-required', attentionReason: 'downstream-returned', groups: [{ ...original,
    status: 'committed', downstreamStatusSeq: 1, downstreamStatus: 'returned', downstreamSource: 'internal-ward-nurse-verification', downstreamReason: '请核对护理数量', returnResolution: null }] })
  expect(await screen.findByText('请核对护理数量')).toBeTruthy()
  expect(screen.getByText('病区护士校对')).toBeTruthy()
  const start = s.requests.length
  const writes = () => s.requests.slice(start).filter(request => request.init?.method === 'POST').map(request => request.path)
  expect((await clinmeshUiAgentBridge.act({ steps: [{ ref: '修改后重签', action: 'press' }] })).result.ok).toBe(false)
  expect(writes()).toEqual([])
  expect(s.readChangeset()?.groups.map(group => group.status)).toEqual(['committed'])
  await user.click(screen.getByRole('button', { name: '修改后重签' }))
  const quantity = await screen.findByRole('spinbutton', { name: '每次数量' })
  expect(writes()).toEqual(['/api/his/v1/clinical-changesets/actions/edit'])
  expect(s.readChangeset()?.groups.map(group => group.status)).toEqual(['committed', 'draft'])
  await user.clear(quantity); await user.type(quantity, '2'); await user.tab()
  await waitFor(() => expect(s.readChangeset()?.groups.find(group => group.status === 'draft')?.payload.doseQuantity).toBe(2))
  expect(s.readChangeset()?.groups.find(group => group.status === 'draft')?.returnSource).toEqual({ changesetId: before.changesetId, groupId: original.groupId, downstreamStatusSeq: 1 })
  await user.click(screen.getByRole('button', { name: '修改后重签' }))
  expect(quantity).toHaveProperty('value', '2')
  expect(s.readChangeset()?.groups.find(group => group.groupId === original.groupId)).toMatchObject({ status: 'committed', payload: original.payload })
  expect(s.readChangeset()?.groups.find(group => group.status === 'draft')?.groupId).not.toBe(original.groupId)
  expect(screen.getByRole('button', { name: '签批 (1)' })).toBeTruthy()
})

it('离院后的真实诊疗组件读取关闭态历史并只读显示迟到退回', async () => {
  const now = '2026-08-24T01:00:00Z'
  const changeset = clinicalChangesetViewSchema.parse({ changesetId: 'closed-stay', patientId: admission.patientId, subjectKind: 'inpatient', subjectId: admission.id,
    rev: 3, status: 'closed', closedReason: 'discharged', closedAt: now, openedByActorId: session.actor.actorId,
    createdAt: now, updatedAt: now, attentionReason: null, lastPreviewRev: null, lastPreviewAt: null,
    groups: [{ groupId: 'late-order', groupKind: 'inpatient-order', investigationKind: null, orderAction: 'issue', stepNo: 5, createdSeq: 1,
      status: 'committed', payload: { kind: 'service', duration: 'temporary', catalogItemId: 'service-2', catalogVersion: 1, doseQuantity: 1 },
      lockedFieldPaths: [], agentDrafts: [], executionBinding: 'external-write-port', downstreamStatusSeq: 1, downstreamStatus: 'returned', downstreamSource: 'external-system',
      downstreamReason: '离院后医院系统退回', returnResolution: null, createdAt: now, updatedAt: '2026-08-24T02:00:00Z' }] })
  const s = mountSingleTrack('orders', { admission: { ...admission, status: 'departed', departedAt: now }, changeset })
  expect(await screen.findByText('离院后医院系统退回')).toBeTruthy()
  expect(screen.getByText('医院系统')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '修改后重签' })).toBeNull()
  expect(screen.queryByRole('button', { name: '放弃本组' })).toBeNull()
  expect(s.requests.some(request => request.path.includes('/clinical-changesets?subjectKind=inpatient&subjectId=admission-1'))).toBe(true)
  expect(s.posts).toEqual([])
})

it('住院字段保留首次编辑修订，409 仅刷新，核对后显式重试才提交', async () => {
  let conflict = true
  const s = mountSingleTrack('orders', { onRequest: (path, init) => {
    if (path.endsWith('/actions/edit')) {
      const body = editClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body))).input
      if (conflict && body.edits.some(edit => edit.operations?.some(operation => operation.kind === 'set' && operation.fieldPath === 'inpatientOrder.doseQuantity' && operation.value === 3))) {
        expect(body.expectedRev).toBe(1)
        conflict = false
        return Response.json({ error: { code: 'CHANGESET_REV_CONFLICT', message: '另一医生已更新' } }, { status: 409 })
      }
    }
    return undefined
  } }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '选择饮食指导' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  const quantity = await screen.findByRole('spinbutton', { name: '每次数量' })
  await user.clear(quantity); await user.type(quantity, '3')
  const prior = s.readChangeset()!
  await s.updateChangeset({ ...prior, rev: 2, groups: prior.groups.map(group => ({ ...group, payload: { ...group.payload, doseQuantity: 2 } })) })
  await user.tab()
  await screen.findByRole('button', { name: '核对后重试保存' })
  expect(quantity).toHaveProperty('value', '3')
  expect(s.readChangeset()?.groups[0]?.payload.doseQuantity).toBe(2)
  expect(s.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(2)
  fireEvent.blur(quantity)
  fireEvent.click(screen.getByRole('button', { name: '签批 (1)' }))
  await within(screen.getByRole('region', { name: '签批与待批准操作' }).closest<HTMLElement>('[data-changeset-sign-bar]')!).findByRole('alert')
  expect(s.requests.some(request => request.path.endsWith('/preview-sign') || request.path.endsWith('/actions/sign'))).toBe(false)
  expect(s.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(2)
  await user.click(screen.getByRole('button', { name: '核对后重试保存' }))
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.doseQuantity).toBe(3))
  const last = s.requests.filter(request => request.path.endsWith('/actions/edit')).at(-1)!
  expect(editClinicalChangesetRequestSchema.parse(JSON.parse(String(last.init?.body))).input.expectedRev).toBe(2)
})

it('未保存字段失败时签批不预演旧值，显式重试保存后才允许预演', async () => {
  let rejectQuantity = true
  const s = mountSingleTrack('orders', { onRequest: (path, init) => {
    if (path.endsWith('/actions/edit')) {
      const input = editClinicalChangesetRequestSchema.parse(JSON.parse(String(init?.body))).input
      if (rejectQuantity && input.edits.some(edit => edit.operations?.some(operation => operation.kind === 'set' && operation.fieldPath === 'inpatientOrder.doseQuantity' && operation.value === 3))) {
        rejectQuantity = false
        return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '数量保存失败' } }, { status: 503 })
      }
    }
    return undefined
  } }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '选择饮食指导' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  const quantity = await screen.findByRole('spinbutton', { name: '每次数量' })
  await user.clear(quantity); await user.type(quantity, '3'); await user.tab()
  await screen.findByText('有修改尚未保存，请重试后再签批。')
  expect(quantity).toHaveProperty('value', '3')
  expect(quantity.getAttribute('aria-invalid')).not.toBe('true')
  expect(quantity.closest('[data-slot="field"]')?.querySelector('[role="alert"]')).toBeNull()
  expect(s.readChangeset()?.groups[0]?.payload.doseQuantity).toBe(1)
  fireEvent.click(screen.getByRole('button', { name: '签批 (1)' }))
  const bar = screen.getByRole('region', { name: '签批与待批准操作' }).closest<HTMLElement>('[data-changeset-sign-bar]')!
  await within(bar).findByRole('alert')
  expect(s.requests.some(request => request.path.endsWith('/preview-sign') || request.path.endsWith('/actions/sign'))).toBe(false)
  await user.click(screen.getByRole('button', { name: '重试保存' }))
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.doseQuantity).toBe(3))
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  expect(await screen.findByRole('button', { name: '确认签批' })).toBeDefined()
  expect(s.requests.filter(request => request.path.endsWith('/preview-sign'))).toHaveLength(1)
  expect(s.requests.some(request => request.path.endsWith('/actions/sign'))).toBe(false)
})

it('连续输入停止后只保存最终出院说明，签批前完成未发送输入', async () => {
  const s = mountSingleTrack('discharge'), user = userEvent.setup()
  const note = await screen.findByRole('textbox', { name: '出院处理说明' })
  await waitFor(() => expect(note).toHaveProperty('disabled', false))
  await user.type(note, '治疗完成，一周后复查')
  expect(s.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(0)
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('治疗完成，一周后复查'))
  expect(s.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(1)
})

it.each([501, 2001])('出院字段超出 schema 上限（%i 字）时关联具体错误，修正后解除无效标记', async length => {
  const s = mountSingleTrack('discharge')
  const label = length === 501 ? '出院处理说明' : '随访计划'
  const note = await screen.findByRole('textbox', { name: label })
  await waitFor(() => expect(note).toHaveProperty('disabled', false))
  fireEvent.change(note, { target: { value: '字'.repeat(length) } })
  fireEvent.blur(note)
  await waitFor(() => expect(note.getAttribute('aria-invalid')).toBe('true'))
  const errorId = note.getAttribute('aria-describedby')!
  expect(errorId).toBeTruthy()
  expect(errorId.split(' ').map(id => document.getElementById(id)?.textContent).join(' ')).toContain(label)
  expect(note.closest('[data-slot="field"]')?.querySelector('[role="alert"]')).not.toBeNull()
  expect(s.readChangeset()?.groups.some(group => Object.values(group.payload).includes('字'.repeat(length)))).not.toBe(true)
  fireEvent.change(note, { target: { value: '核对后的有效内容' } })
  fireEvent.blur(note)
  await waitFor(() => expect(note.getAttribute('aria-invalid')).not.toBe('true'))
})

it.each([false, true])('住院直接修改预填保留来源，清空后独立手写不采纳，先清空=%s', async clearFirst => {
  const workspace = mountSingleTrack('discharge')
  const note = await screen.findByRole('textbox', { name: '出院处理说明' })
  await waitFor(() => expect(note).toHaveProperty('disabled', false))
  const plan = screen.getByRole('textbox', { name: '随访计划' })
  fireEvent.change(plan, { target: { value: '合成随访计划' } })
  fireEvent.blur(plan)
  await waitFor(() => expect(workspace.readChangeset()?.groups[0]?.payload.followUpPlan).toBe('合成随访计划'))
  const prior = workspace.readChangeset()!, group = prior.groups[0]!, now = '2026-08-24T01:00:00Z'
  await workspace.updateChangeset({ ...prior, rev: prior.rev + 1, groups: [{ ...group, agentDrafts: [{
    draftId: 'prefill', turnId: 'turn-1', fieldPath: 'inpatientDischarge.reason', kind: 'fill', value: '合成预填',
    proposedByActorId: 'actor-clinician-assistant', proposedByPractitionerRoleId: session.actor.practitionerRoleId ?? null,
    proposedAt: now, sourceReferences: [], stale: false, staleReason: null, staleDetectedAt: null,
    precheck: { status: 'passed', cdsEvaluated: false, checkedAt: now, issues: [] },
  }] }] })
  await waitFor(() => expect(note).toHaveProperty('value', '合成预填'))
  if (clearFirst) fireEvent.change(note, { target: { value: '' } })
  const value = clearFirst ? '医生独立手写' : '合成预填经核对'
  fireEvent.change(note, { target: { value } })
  fireEvent.blur(note)
  await waitFor(() => expect(workspace.readChangeset()?.groups[0]?.payload.reason).toBe(value))
  const request = workspace.requests.filter(request => request.path.endsWith('/actions/edit')).at(-1)!
  const edits = editClinicalChangesetRequestSchema.parse(JSON.parse(String(request.init?.body))).input.edits
  expect(edits[0]?.groupId).toBe(group.groupId)
  expect(edits[0]?.operations).toEqual([{ kind: 'set', fieldPath: 'inpatientDischarge.reason', value,
    ...(clearFirst ? {} : { adoptedFromDraftId: 'prefill' }) }])
  expect(workspace.readChangeset()?.groups[0]?.agentDrafts.map(draft => draft.draftId)).toEqual(clearFirst ? ['prefill'] : [])
})

it.each([[false, false], [true, false], [true, true]])('追加建议保留医生本地输入，首个保存请求在途=%s，过期=%s', async (inFlight, stale) => {
  let releaseSave: (() => void) | undefined
  const held = new Promise<void>(resolve => { releaseSave = resolve })
  let holdNext = false
  const s = mountSingleTrack('discharge', { onRequest: async path => {
    if (holdNext && path.endsWith('/actions/edit')) { holdNext = false; await held }
    return undefined
  } }), user = userEvent.setup()
  const note = await screen.findByRole('textbox', { name: '出院处理说明' })
  await waitFor(() => expect(note).toHaveProperty('disabled', false))
  fireEvent.change(note, { target: { value: '已保存的原说明' } }); fireEvent.blur(note)
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('已保存的原说明'))
  const prior = s.readChangeset()!, group = prior.groups[0]!, now = '2026-08-24T01:00:00Z'
  await s.updateChangeset({ ...prior, rev: prior.rev + 1, groups: [{ ...group, agentDrafts: [{ draftId: 'supplement-reason', turnId: 'turn-1', fieldPath: 'inpatientDischarge.reason', kind: 'suggestion', value: '助手补充', proposedByActorId: 'actor-clinician-assistant', proposedByPractitionerRoleId: session.actor.practitionerRoleId ?? null, proposedAt: now, sourceReferences: [], stale, staleReason: null, staleDetectedAt: null, precheck: { status: 'passed', cdsEvaluated: false, checkedAt: now, issues: [] } }] }] })
  await user.click(await screen.findByRole('button', { name: '有补充建议 · 查看' }))
  holdNext = inFlight
  fireEvent.change(note, { target: { value: '医生刚新增的重要说明' } })
  expect(within(screen.getByTestId('draft-suggestion-compare-inpatientDischarge.reason')).getByText('医生刚新增的重要说明')).toBeDefined()
  if (inFlight) {
    fireEvent.blur(note)
    await waitFor(() => expect(s.requests.filter(request => request.path.endsWith('/actions/edit'))).toHaveLength(2))
  }
  fireEvent.click(screen.getByRole('button', { name: stale ? '核对并追加' : '追加' }))
  releaseSave?.()
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('医生刚新增的重要说明\n助手补充'))
  expect(note).toHaveProperty('value', '医生刚新增的重要说明\n助手补充')
  const edits = s.requests.filter(request => request.path.endsWith('/actions/edit')).map(request => editClinicalChangesetRequestSchema.parse(JSON.parse(String(request.init?.body))).input)
  expect(edits[1]?.edits[0]?.operations).toEqual([{ kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '医生刚新增的重要说明' }])
  expect(edits.slice(1).map(input => input.expectedRev)).toEqual([2, 3])
  expect(edits.at(-1)?.edits[0]?.groupId).toBe(group.groupId)
  expect(edits.at(-1)?.edits[0]?.operations).toContainEqual({ kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '医生刚新增的重要说明\n助手补充', adoptedFromDraftId: 'supplement-reason', ...(stale ? { confirmStale: true } : {}) })
})

async function prepareDischargeDraft(s: ReturnType<typeof mountSingleTrack>, stale: boolean, suggestion = false) {
  const note = await screen.findByRole('textbox', { name: '出院处理说明' })
  await waitFor(() => expect(note).toHaveProperty('disabled', false))
  fireEvent.change(note, { target: { value: '初稿' } })
  fireEvent.blur(note)
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('初稿'))
  const prior = s.readChangeset()!, now = '2026-08-24T01:00:00Z'
  await s.updateChangeset({ ...prior, rev: prior.rev + 1, groups: [{
    ...prior.groups[0]!, payload: suggestion ? { reason: '初稿' } : {}, lockedFieldPaths: suggestion ? ['inpatientDischarge.reason'] : [], agentDrafts: [{
      draftId: 'ip-932', turnId: 'turn-932', fieldPath: 'inpatientDischarge.reason', kind: suggestion ? 'suggestion' : 'fill', value: '助手补充',
      proposedByActorId: 'actor-clinician-assistant', proposedByPractitionerRoleId: null, proposedAt: now,
      sourceReferences: [], stale, staleReason: stale ? 'report' : null, staleDetectedAt: stale ? now : null,
      precheck: { status: 'passed', cdsEvaluated: false, checkedAt: now, issues: [] },
    }],
  }] })
  if (suggestion) await screen.findByRole('button', { name: '有补充建议 · 查看' })
  else await waitFor(() => expect(note).toHaveProperty('value', '助手补充'))
  const edits = () => s.requests.filter(request => request.path.endsWith('/actions/edit')).map(request =>
    editClinicalChangesetRequestSchema.parse(JSON.parse(String(request.init?.body))).input.edits[0]?.operations)
  return { note, edits }
}

it('住院新鲜预填保存尚在途时连续编辑只采纳一次', async () => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let hold = false
  const s = mountSingleTrack('discharge', { onRequest: async path => {
    if (hold && path.endsWith('/actions/edit')) await held
    return undefined
  } })
  const { note, edits } = await prepareDischargeDraft(s, false)
  hold = true
  fireEvent.change(note, { target: { value: '医生修改' } })
  fireEvent.blur(note)
  await waitFor(() => expect(edits()[1]).toContainEqual({
    kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '医生修改', adoptedFromDraftId: 'ip-932',
  }))
  fireEvent.change(note, { target: { value: '医生继续修改' } })
  fireEvent.blur(note)
  release()
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('医生继续修改'))
  expect(edits()[2]).toEqual([{ kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '医生继续修改' }])
})

it('住院首次追加被拒后核对并追加仅拼接一次', async () => {
  let reject = false
  const s = mountSingleTrack('discharge', { onRequest: path => {
    if (reject && path.endsWith('/actions/edit')) {
      reject = false
      return Response.json({ error: { code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对' } }, { status: 409 })
    }
    return undefined
  } })
  const { note, edits } = await prepareDischargeDraft(s, false, true)
  const trigger = () => screen.getByTestId('draft-suggestion-trigger-inpatientDischarge.reason')
  await userEvent.click(trigger())
  reject = true
  await userEvent.click(screen.getByRole('button', { name: '追加' }))
  await screen.findByRole('button', { name: '核对后重试保存' })
  const operation = { kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '初稿\n助手补充', adoptedFromDraftId: 'ip-932' }
  expect(edits()[1]).toEqual([operation])
  const current = s.readChangeset()!
  await s.updateChangeset({ ...current, groups: current.groups.map(group => ({
    ...group, agentDrafts: group.agentDrafts.map(draft => ({ ...draft, stale: true })),
  })) })
  await userEvent.click(trigger())
  await userEvent.click(await screen.findByRole('button', { name: '核对并追加' }))
  await waitFor(() => expect(edits()[2]).toEqual([{ ...operation, confirmStale: true }]))
  expect(note).toHaveProperty('value', operation.value)
})

it('住院核对后重试仅采纳医生改写内容一次', async () => {
  let reject = false
  const s = mountSingleTrack('discharge', { onRequest: path => {
    if (!reject || !path.endsWith('/actions/edit')) return undefined
    reject = false
    return Response.json({ error: {
      code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对', details: { draftId: 'ip-932' },
    } }, { status: 409 })
  } })
  const { note, edits } = await prepareDischargeDraft(s, true)
  reject = true
  fireEvent.change(note, { target: { value: '医生修改' } })
  fireEvent.blur(note)
  await userEvent.click(await screen.findByRole('button', { name: '核对后重试保存' }))
  await waitFor(() => expect(edits()[2]).toEqual([{
    kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '医生修改', adoptedFromDraftId: 'ip-932', confirmStale: true,
  }]))
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('医生修改'))
  fireEvent.change(note, { target: { value: '医生再次修改' } })
  fireEvent.blur(note)
  await waitFor(() => expect(edits()[3]).toEqual([{ kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '医生再次修改' }]))
})

it('住院修改预填被拒后核对并追加保留医生输入', async () => {
  let reject = false
  const s = mountSingleTrack('discharge', { onRequest: path => {
    if (reject && path.endsWith('/actions/edit')) {
      reject = false
      return Response.json({ error: { code: 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', message: '须核对' } }, { status: 409 })
    }
    return undefined
  } })
  const { note, edits } = await prepareDischargeDraft(s, true)
  reject = true
  fireEvent.change(note, { target: { value: '医生修改' } })
  fireEvent.blur(note)
  await screen.findByRole('button', { name: '核对后重试保存' })
  const operation = { kind: 'set', fieldPath: 'inpatientDischarge.reason', value: '医生修改', adoptedFromDraftId: 'ip-932' }
  expect(edits()[1]).toContainEqual(operation)
  await userEvent.click(screen.getByRole('button', { name: '有补充建议 · 查看' }))
  await userEvent.click(screen.getByRole('button', { name: '核对并追加' }))
  await waitFor(() => expect(edits()[2]).toContainEqual({ ...operation, value: '医生修改\n助手补充', confirmStale: true }))
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('医生修改\n助手补充'))
})

it('出院草稿丢弃后清空输入，同一工作区再次起草保存到新组并保留原终态', async () => {
  const s = mountSingleTrack('discharge'), user = userEvent.setup()
  const note = await screen.findByRole('textbox', { name: '出院处理说明' })
  await waitFor(() => expect(note).toHaveProperty('disabled', false))
  await user.type(note, '原出院说明'); await user.tab()
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('原出院说明'))
  const originalId = s.readChangeset()!.groups[0]!.groupId
  await user.click(screen.getByRole('button', { name: '丢弃草稿' }))
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.status).toBe('discarded'))
  expect(screen.getByRole('textbox', { name: '出院处理说明' })).toHaveProperty('value', '')
  expect(screen.queryByRole('button', { name: /^签批 \(/ })).toBeNull()
  await user.type(screen.getByRole('textbox', { name: '出院处理说明' }), '重新核对后出院'); await user.tab()
  await waitFor(() => expect(s.readChangeset()?.groups).toHaveLength(2))
  const groups = s.readChangeset()!.groups
  expect(groups.find(group => group.groupId === originalId)).toMatchObject({ status: 'discarded', payload: { reason: '原出院说明' } })
  const draft = groups.find(group => group.status === 'draft')!
  expect(draft.groupId).not.toBe(originalId)
  expect(draft.payload).toEqual({ reason: '重新核对后出院' })
  await user.type(screen.getByRole('textbox', { name: '随访计划' }), '一周后复查'); await user.tab()
  await waitFor(() => expect(s.readChangeset()?.groups.find(group => group.groupId === draft.groupId)?.payload.followUpPlan).toBe('一周后复查'))
  expect(s.readChangeset()?.groups).toHaveLength(2)
  expect(screen.getByRole('button', { name: '签批 (1)' })).toBeDefined()
  expect(s.posts.every(path => path.endsWith('/actions/edit'))).toBe(true)
})

it.each([{ field: 'doseQuantity', value: 3, label: '3' }, { field: 'duration', value: 'long', label: '长期' }])('医生替换 $field 补充建议时保留字段类型并显示临床选项', async ({ field, value, label }) => {
  const s = mountSingleTrack('orders'), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '选择饮食指导' }))
  await screen.findByRole('spinbutton', { name: '每次数量' })
  const current = s.readChangeset()!, group = current.groups[0]!, now = '2026-08-24T01:00:00Z'
  await s.updateChangeset({ ...current, rev: current.rev + 1, groups: [{ ...group, agentDrafts: [{ draftId: 'supplement-1', turnId: 'turn-1', fieldPath: `inpatientOrder.${field}`, kind: 'suggestion', value, proposedByActorId: 'actor-clinician-assistant', proposedByPractitionerRoleId: session.actor.practitionerRoleId ?? null, proposedAt: now, sourceReferences: [], stale: false, staleReason: null, staleDetectedAt: null, precheck: { status: 'passed', cdsEvaluated: false, checkedAt: now, issues: [] } }] }] })
  await user.click(await screen.findByRole('button', { name: '有补充建议 · 查看' }))
  const compare = screen.getByTestId(`draft-suggestion-compare-inpatientOrder.${field}`)
  expect(within(compare).getByText(label)).toBeDefined()
  expect(within(compare).queryByRole('button', { name: '追加' })).toBeNull()
  await user.click(within(compare).getByRole('button', { name: '替换' }))
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload[field]).toBe(value))
  const edit = s.requests.filter(request => request.path.endsWith('/actions/edit')).at(-1)!
  const selected = editClinicalChangesetRequestSchema.parse(JSON.parse(String(edit.init?.body))).input.edits[0]!
  expect(selected.groupId).toBe(group.groupId)
  expect(selected.operations).toContainEqual({ kind: 'set', fieldPath: `inpatientOrder.${field}`, value, adoptedFromDraftId: 'supplement-1' })
  expect(s.readChangeset()?.groups[0]?.agentDrafts).toEqual([])
})

it('出院签批补充记录从服务端已提交组只读呈现，重新挂载后仍可读取', async () => {
  const now = '2026-08-24T01:00:00Z', pending = { ...admission, status: 'discharge-pending' as const }
  const changeset = clinicalChangesetViewSchema.parse({ changesetId: 'signed-discharge', patientId: admission.patientId, subjectKind: 'inpatient', subjectId: admission.id, rev: 2, status: 'open', attentionReason: null, lastPreviewRev: null, lastPreviewAt: null, openedByActorId: session.actor.actorId, closedReason: null, closedAt: null, createdAt: now, updatedAt: now, groups: [{ groupId: 'signed-discharge-group', groupKind: 'inpatient-discharge', orderAction: null, investigationKind: null, stepNo: 6, createdSeq: 1, status: 'committed', payload: { reason: '治疗完成', followUpPlan: '一周后复诊', dischargeSummary: '病情稳定', medicationsNote: '按已签处方用药' }, lockedFieldPaths: [], agentDrafts: [], executionBinding: 'internal-command', executionIdempotencyKey: 'discharge-original-key', attemptActorId: session.actor.actorId, attemptPractitionerRoleId: session.actor.practitionerRoleId, downstreamStatus: null, downstreamSource: null, downstreamReason: null, returnResolution: null, createdAt: now, updatedAt: now }] })
  const first = mountSingleTrack('discharge', { admission: pending, changeset })
  const supplement = await screen.findByRole('region', { name: '出院签批补充记录' })
  for (const text of ['一周后复诊', '病情稳定', '按已签处方用药']) expect(within(supplement).getByText(text)).toBeDefined()
  expect(screen.queryByRole('textbox', { name: '出院处理说明' })).toBeNull()
  first.unmount()
  mountSingleTrack('discharge', { admission: pending, changeset })
  expect(await screen.findByText('一周后复诊')).toBeDefined()
})

it.each([['order-1', 3], ['order-1', 2], ['unmatched-order', 3]] as const)('助手停嘱建议 %s（期望版本 %i）原位显示且由人处理', async (orderId, version) => {
  const now = '2026-08-24T01:00:00Z'
  const changeset = clinicalChangesetViewSchema.parse({ changesetId: 'agent-changeset', patientId: admission.patientId, subjectKind: 'inpatient', subjectId: admission.id, rev: 1, status: 'open', attentionReason: null, lastPreviewRev: null, lastPreviewAt: null, openedByActorId: 'actor-clinician-assistant', closedReason: null, closedAt: null, createdAt: now, updatedAt: now, groups: [{ groupId: 'agent-stop-1', groupKind: 'inpatient-order', orderAction: 'request-stop', investigationKind: null, stepNo: 5, createdSeq: 1, status: 'draft', payload: {}, lockedFieldPaths: [], agentDrafts: [{ field: 'orderId', value: orderId }, { field: 'expectedOrderVersion', value: version }, { field: 'reason', value: '调整治疗' }].map((entry, index) => ({ draftId: `entry-${index}`, turnId: 'turn-1', fieldPath: `inpatientOrder.${entry.field}`, kind: 'fill', value: entry.value, proposedByActorId: 'actor-clinician-assistant', proposedByPractitionerRoleId: session.actor.practitionerRoleId, proposedAt: now, sourceReferences: [], stale: false, staleReason: null, staleDetectedAt: null, precheck: { status: 'passed', cdsEvaluated: false, checkedAt: now, issues: [] } })), executionBinding: null, downstreamStatus: null, downstreamSource: null, downstreamReason: null, returnResolution: null, createdAt: now, updatedAt: now }] })
  const s = mountSingleTrack('orders', { changeset }), user = userEvent.setup()
  const row = (await screen.findByText('健康教育')).closest('article')!
  if (orderId === 'unmatched-order') {
    const unmatched = await screen.findByRole('region', { name: '未匹配的停嘱建议' })
    expect(within(unmatched).getByText('调整治疗')).toBeDefined()
    expect(screen.queryByText('unmatched-order')).toBeNull()
    expect(s.requests.filter(request => request.init?.method === 'POST')).toHaveLength(0)
    await user.click(within(unmatched).getByRole('button', { name: '丢弃建议' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: '未匹配的停嘱建议' })).toBeNull())
    return
  }
  expect(await within(row).findByRole('textbox', { name: '停嘱理由' })).toHaveProperty('value', '调整治疗')
  expect(within(row).getByRole('button', { name: '全部采纳' })).toBeDefined()
  expect(within(row).queryByRole('button', { name: '停嘱' })).toBeNull()
  expect(screen.queryByRole('button', { name: /^签批 \(/ })).toBeNull()
  if (version === 2) {
    await user.click(within(row).getByRole('button', { name: '重新核对医嘱' }))
    await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload).toMatchObject({ orderId: 'order-1', expectedOrderVersion: 3 }))
  }
  expect(s.requests.some(request => request.path.endsWith('/orders/request-stop'))).toBe(false)
})

it.each(['order', 'investigation', 'stop', 'postop'] as const)('损坏的 %s 旧私稿保留到明确丢弃，丢弃不确认且不影响其他患者', async kind => {
  const key = kind === 'order' ? orderDraftKey(session, admission) : kind === 'investigation' ? investigationDraftKey(session, admission) : kind === 'stop' ? legacyStopDraftKey(session, admission) : postopDraftKey(session, admission, 'surgery-1')
  const foreign = orderDraftKey(session, { ...admission, id: 'foreign-admission', patientId: 'foreign-patient' }), raw = '{corrupted-legacy'
  sessionStorage.setItem(key, raw); sessionStorage.setItem(foreign, raw)
  const s = mountSingleTrack(), user = userEvent.setup()
  expect(await screen.findByText('本地草稿无法读取，请核查原草稿。')).toBeDefined()
  expect(sessionStorage.getItem(key)).toBe(raw)
  await user.click(screen.getByRole('button', { name: '丢弃' }))
  expect(sessionStorage.getItem(key)).toBeNull(); expect(sessionStorage.getItem(foreign)).toBe(raw)
  expect(screen.queryByRole('region', { name: '本地草稿迁入' })).toBeNull(); expect(screen.queryByRole('dialog')).toBeNull()
  expect(s.requests.filter(request => request.init?.method === 'POST')).toHaveLength(0)
})

it('跨日累积的待签批组超过协议容量时保留全部内容，调整本次选择后才能签批', async () => {
  const s = mountSingleTrack(), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const composer = screen.getByRole('dialog', { name: '开立医嘱' })
  await user.click(await within(composer).findByRole('button', { name: '选择饮食指导' }))
  await user.click(within(composer).getByRole('button', { name: '完成选择' }))
  const before = s.readChangeset()
  if (!before) throw new Error('Missing changeset fixture')
  const days = ['2026-08-24T01:00:00Z', '2026-08-25T01:00:00Z', '2026-08-26T01:00:00Z']
  await s.updateChangeset({ ...before, rev: before.rev + 1, updatedAt: days[2]!, groups: Array.from({ length: 33 }, (_, index) => ({ ...before.groups[0]!, groupId: `accumulated-${index}`, createdSeq: index + 1, createdAt: days[Math.floor(index / 11)]!, updatedAt: days[Math.floor(index / 11)]! })) })
  expect(await screen.findByRole('button', { name: '签批 (33)' })).toHaveProperty('disabled', true)
  expect(screen.getByText('所选内容过多，请分次签批')).toBeDefined()
  await user.click(screen.getByRole('button', { name: /选择签批项（33\/33 项）/ }))
  const choices = screen.getAllByRole('checkbox'); expect(choices).toHaveLength(33)
  await user.click(choices[0]!)
  expect(screen.getByRole('button', { name: '签批 (32)' })).toHaveProperty('disabled', false)
  expect(s.readChangeset()?.groups).toHaveLength(33)
  expect(s.requests.some(request => request.path.endsWith('/preview-sign'))).toBe(false)
})

it('草稿写入失败后保留后续输入，只有显式重试才保存最新数量', async () => {
  let rejectFirst = true
  const s = mountSingleTrack('orders', { onRequest: path => {
    if (rejectFirst && path.endsWith('/actions/edit')) { rejectFirst = false; return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', message: '保存结果未知' } }, { status: 503 }) }
    return undefined
  } }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const composer = screen.getByRole('dialog', { name: '开立医嘱' })
  await user.click(await within(composer).findByRole('button', { name: '选择饮食指导' }))
  await within(composer).findByText('保存结果未知')
  const request = s.requests.find(request => request.path.endsWith('/actions/edit'))!
  const original = editClinicalChangesetRequestSchema.parse(JSON.parse(String(request.init?.body))).input.edits[0]!
  expect(original.groupId).toBeDefined()
  const now = '2026-08-24T01:00:00Z'
  await s.updateChangeset(clinicalChangesetViewSchema.parse({ changesetId: 'changeset-1', patientId: admission.patientId, subjectKind: 'inpatient', subjectId: admission.id, rev: 1, status: 'open', attentionReason: null, lastPreviewRev: null, lastPreviewAt: null, openedByActorId: session.actor.actorId, closedReason: null, closedAt: null, createdAt: now, updatedAt: now, groups: [{ groupId: original.groupId, groupKind: 'inpatient-order', orderAction: 'issue', investigationKind: null, stepNo: 5, createdSeq: 1, status: 'draft', payload: { kind: 'service', duration: 'temporary', catalogItemId: 'service-2', catalogVersion: 1, doseQuantity: 1 }, lockedFieldPaths: [], agentDrafts: [], executionBinding: null, downstreamStatus: null, downstreamSource: null, downstreamReason: null, returnResolution: null, createdAt: now, updatedAt: now }] }))
  const quantity = await within(composer).findByRole('spinbutton', { name: '每次数量' })
  await user.clear(quantity); await user.type(quantity, '3'); await user.tab()
  expect(quantity).toHaveProperty('value', '3')
  expect(s.readChangeset()?.groups[0]?.payload.doseQuantity).toBe(1)
  await user.click(within(composer).getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: '重试保存' }))
  await waitFor(() => expect(screen.queryByText('有修改尚未保存，请重试后再签批。')).toBeNull())
  expect(s.readChangeset()?.groups[0]?.payload.doseQuantity).toBe(3)
  expect(screen.getByRole('spinbutton', { name: '每次数量' })).toHaveProperty('value', '3')
})

it('住院按患者读取待批准操作，无临床待签批内容时只显示待批准计数且不自动执行', async () => {
  const proposal = pendingInpatientAction({
    admissionId: admission.id, patientId: admission.patientId, proposalId: '00000000-0000-4000-8000-000000000001',
    allowedRoles: ['inpatient-doctor', 'medical-records', 'cashier'],
    executionIdempotencyKey: 'action-original-key',
  })
  const s = mountSingleTrack('orders', { onRequest: path => path.includes('/agent-actions/proposals?') ? Response.json({ items: [proposal], total: 1, limit: 100, offset: 0 }) : undefined }), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '待批准 1' }))
  expect(screen.getByText('复查术后待办')).toBeDefined()
  expect(screen.getByRole('button', { name: '批准' })).toBeDefined()
  const reject = screen.getByRole('button', { name: '拒绝' })
  expect((await clinmeshUiAgentBridge.act({ steps: [{ ref: '拒绝', action: 'press' }] })).result.ok).toBe(false)
  expect(reject.getAttribute('data-agent-highlight')).toBe('true')
  expect(screen.queryByRole('button', { name: /^签批 \(/ })).toBeNull()
  const request = s.requests.find(request => request.path.includes('/agent-actions/proposals?'))
  expect(new URL(request!.path, 'http://localhost').searchParams.get('patientId')).toBe(admission.patientId)
  expect(s.requests.filter(request => request.init?.method === 'POST')).toHaveLength(0)
})

it('医生停嘱直接在原医嘱行起草，常用理由可选且开立入口始终可见', async () => {
  const { posts, readChangeset } = mountSingleTrack()
  const user = userEvent.setup()
  const row = (await screen.findByText('健康教育')).closest('article')!
  await user.click(within(row).getByRole('button', { name: '停嘱' }))
  expect(within(row).getByRole('button', { name: '疗程结束' })).toBeDefined()
  expect(readChangeset()?.groups[0]?.payload).toEqual({ orderId: 'order-1', expectedOrderVersion: 3 })
  expect(posts).toEqual(['/api/his/v1/clinical-changesets/actions/edit'])
  expect(screen.getByRole('button', { name: '开立医嘱' })).toBeDefined()
  expect(screen.queryByRole('region', { name: '待停嘱清单' })).toBeNull()
})

it('护理医嘱选择只保存待签批变更，关闭后在原位保留且不写浏览器私稿', async () => {
  const { posts, readChangeset } = mountSingleTrack(), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const composer = screen.getByRole('dialog', { name: '开立医嘱' })
  await user.click(await within(composer).findByRole('button', { name: '选择饮食指导' }))
  await user.click(within(composer).getByRole('button', { name: '完成选择' }))
  expect(await screen.findByRole('region', { name: '待签批医嘱' })).toBeDefined()
  expect(readChangeset()?.groups[0]?.payload).toEqual({ kind: 'service', duration: 'temporary', catalogItemId: 'service-2', catalogVersion: 1, doseQuantity: 1 })
  expect(posts).toEqual(['/api/his/v1/clinical-changesets/actions/edit'])
  expect(Object.keys(sessionStorage).filter(key => key.startsWith('clinmesh.inpatient-order-drafts:'))).toEqual([])
})

it('出院说明自动保存为服务端草稿，由底部签批提交而无直接开出院医嘱按钮', async () => {
  const { posts, readChangeset } = mountSingleTrack('discharge'), user = userEvent.setup()
  const note = await screen.findByRole('textbox', { name: '出院处理说明' })
  await waitFor(() => expect(note).toHaveProperty('disabled', false))
  await user.type(note, '治疗完成，门诊复查')
  await user.tab()
  await waitFor(() => expect(readChangeset()?.groups[0]?.payload).toEqual({ reason: '治疗完成，门诊复查' }))
  expect(screen.getByRole('button', { name: '签批 (1)' })).toBeDefined()
  expect(screen.queryByRole('button', { name: '开出院医嘱' })).toBeNull()
  expect(posts.every(path => path === '/api/his/v1/clinical-changesets/actions/edit')).toBe(true)
})

it('住院检查选择只保存检查医嘱组，签批前不会直接开立申请', async () => {
  const { posts, readChangeset } = mountSingleTrack('investigations'), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立住院检查' }))
  const composer = screen.getByRole('dialog', { name: '开立住院检查' })
  await user.click(await within(composer).findByRole('button', { name: '选择血常规' }))
  await user.click(within(composer).getByRole('button', { name: '完成选择' }))
  expect(await screen.findByRole('region', { name: '待签批住院检查' })).toBeDefined()
  expect(readChangeset()?.groups[0]).toMatchObject({ groupKind: 'inpatient-order', orderAction: 'investigation-issue', payload: { investigationKind: 'laboratory', catalogItemId: 'lab-1', catalogVersion: 2, indicationCode: 'fever' } })
  expect(posts).toEqual(['/api/his/v1/clinical-changesets/actions/edit'])
})

it('住院签批异常 4xx 保留原键，重查失败后仍禁止重复签批', async () => {
  const user = userEvent.setup()
  const state = mountSingleTrack('orders', { onRequest(path) {
    if (path.endsWith('/actions/sign')) return Response.json({ invalid: true }, { status: 409 })
    if (path.includes('/command-receipts?')) return Response.json({ error: { code: 'NOT_FOUND', message: '路径不存在' } }, { status: 404 })
    return undefined
  } })
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '选择饮食指导' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  const retry = await screen.findByRole('button', { name: '重查签批回执' })
  await user.click(retry)
  await waitFor(() => expect(retry).toHaveProperty('disabled', false))
  const signs = state.requests.filter(request => request.path.endsWith('/actions/sign'))
  expect(signs).toHaveLength(1)
  const key = new Headers(signs[0]?.init?.headers).get('idempotency-key')
  expect(state.requests.filter(request => request.path.includes('/command-receipts?')).map(request => request.path)).toEqual([`/api/his/v1/command-receipts?operationId=clinical-changeset.sign&idempotencyKey=${key}`])
  expect(screen.queryByRole('button', { name: '签批 (1)' })).toBeNull()
})

it.each(['failed', 'ambiguous'] as const)('住院签批中断后刷新，明确查无回执且执行结束才可人工处置 %s 原组', async status => {
  const user = userEvent.setup()
  const signs: (string | null)[] = [], reads: string[] = []
  function onRequest(path: string, init?: RequestInit) {
    if (path.endsWith('/actions/sign')) {
      signs.push(new Headers(init?.headers).get('idempotency-key'))
      throw new TypeError('签批期间服务中断')
    }
    if (path.includes('/command-receipts?')) {
      reads.push(path)
      if (reads.length === 1) throw new TypeError('服务尚未恢复')
      return Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: '未找到回执' } }, { status: 404 })
    }
    return undefined
  }
  const first = mountSingleTrack('investigations', { onRequest })
  await user.click(await screen.findByRole('button', { name: '开立住院检查' }))
  await user.click(await screen.findByRole('button', { name: '选择血常规' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  await screen.findByRole('button', { name: '重查签批回执' })
  const draft = first.readChangeset()!, group = draft.groups[0]!
  const external = status === 'ambiguous'
  const interrupted = clinicalChangesetViewSchema.parse({ ...draft, status: 'attention-required',
    attentionReason: external ? 'outcome-ambiguous' : 'group-failed', groups: [{ ...group, status,
      executionBinding: external ? 'external-write-port' : 'internal-command', attemptActorId: session.actor.actorId,
      executionIdempotencyKey: 'original-execution-key', ...(external ? { reconciliationState: 'frozen' } : {}),
      error: { code: 'CHANGESET_PROCESS_INTERRUPTED', message: '执行中断' } }] })
  const name = external ? '确认医院系统未生效' : '原键重试'
  await first.updateChangeset(interrupted)
  expect(await screen.findByRole('button', { name })).toHaveProperty('disabled', true)
  first.unmount()
  const restored = mountSingleTrack('investigations', { onRequest, changeset: { ...interrupted, status: 'executing' } })
  await screen.findByText(/未查到签批回执/)
  expect(await screen.findByRole('button', { name })).toHaveProperty('disabled', true)
  await restored.updateChangeset(interrupted)
  const action = screen.getByRole('button', { name })
  await waitFor(() => expect(action).toHaveProperty('disabled', false))
  expect(action.hasAttribute('data-agent-confirm')).toBe(true)
  if (external) expect(screen.queryByRole('button', { name: '原键重试' })).toBeNull()
  expect(restored.recoveries).toEqual([])
  await user.click(action)
  await within(screen.getByRole('region', { name: '待处理签批异常' })).findByText('恢复操作未完成')
  expect(restored.recoveries).toEqual([{ subjectKind: 'inpatient', subjectId: admission.id, groupId: group.groupId,
    expectedGroupStatus: status, expectedAttemptActorId: session.actor.actorId,
    ...(external ? { action: 'reconcile-verdict', reconciliationVerdict: 'confirmed-not-applied' } : { action: 'retry-original-key' }) }])
  restored.unmount()
  mountSingleTrack('investigations', { onRequest, changeset: interrupted })
  await screen.findByText(/未查到签批回执/)
  expect(signs).toHaveLength(1)
  expect(signs[0]).toBeTruthy()
  expect(reads).toEqual(Array(3).fill(`/api/his/v1/command-receipts?operationId=clinical-changeset.sign&idempotencyKey=${signs[0]}`))
})

it('住院签批明确查无回执且丢弃最后草稿后可处理退回组，刷新仍查原键', async () => {
  const user = userEvent.setup()
  const reads: string[] = [], signs: (string | null)[] = []
  function onRequest(path: string, init?: RequestInit) {
    if (path.endsWith('/actions/sign')) {
      signs.push(new Headers(init?.headers).get('idempotency-key'))
      throw new TypeError('请求未送达')
    }
    if (path.includes('/command-receipts?')) {
      reads.push(path)
      return Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: '未找到回执' } }, { status: 404 })
    }
    return undefined
  }
  const state = mountSingleTrack('orders', { onRequest })
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '选择饮食指导' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  const current = state.readChangeset()!
  await state.updateChangeset({ ...current, groups: [...current.groups, { ...current.groups[0]!, groupId: 'returned', createdSeq: 2,
    status: 'committed', downstreamStatusSeq: 1, downstreamStatus: 'returned', downstreamSource: 'internal-ward-nurse-verification', downstreamReason: '核对数量', returnResolution: null }] })
  await screen.findByRole('button', { name: '放弃本组' })
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  await screen.findByText(/未查到签批回执/)
  const checkActions = (disabled: boolean) => {
    for (const name of ['放弃本组', '修改后重签']) expect(screen.getByRole('button', { name })).toHaveProperty('disabled', disabled)
  }
  checkActions(true)
  await user.click(screen.getByRole('button', { name: '丢弃草稿' }))
  await waitFor(() => expect(state.readChangeset()?.groups.map(group => group.status)).toEqual(['committed', 'discarded']))
  await waitFor(() => checkActions(false))
  state.unmount()
  const refreshed = mountSingleTrack('orders', { onRequest, changeset: state.readChangeset()! })
  await screen.findByText(/未查到签批回执/)
  await waitFor(() => checkActions(false))
  await user.click(screen.getByRole('button', { name: '修改后重签' }))
  await waitFor(() => expect(refreshed.readChangeset()?.groups.find(group => group.status === 'draft')?.returnSource?.groupId).toBe('returned'))
  expect(signs).toHaveLength(1)
  expect(signs[0]).toBeTruthy()
  expect(reads).toEqual(Array(2).fill(`/api/his/v1/command-receipts?operationId=clinical-changeset.sign&idempotencyKey=${signs[0]}`))
})

it('住院签批未决与重查中均禁止退回组放弃和修改后重签', async () => {
  const user = userEvent.setup()
  let finish!: (response: Response) => void
  const gate = new Promise<Response>(resolve => { finish = resolve })
  let checking = false
  const state = mountSingleTrack('orders', { onRequest(path) {
    if (path.endsWith('/actions/sign')) throw new TypeError('响应丢失')
    if (path.includes('/command-receipts?')) return checking ? gate : Response.error()
    return undefined
  } })
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  await user.click(await screen.findByRole('button', { name: '选择饮食指导' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  const current = state.readChangeset()!
  await state.updateChangeset({ ...current, groups: [...current.groups, { ...current.groups[0]!, groupId: 'returned', createdSeq: 2,
    status: 'committed', downstreamStatusSeq: 1, downstreamStatus: 'returned', downstreamSource: 'internal-ward-nurse-verification', downstreamReason: '核对数量', returnResolution: null }] })
  await screen.findByRole('button', { name: '放弃本组' })
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  const retry = await screen.findByRole('button', { name: '重查签批回执' })
  const checkDisabled = () => {
    for (const name of ['放弃本组', '修改后重签']) expect(screen.getByRole('button', { name })).toHaveProperty('disabled', true)
  }
  checkDisabled()
  checking = true
  await user.click(retry)
  await waitFor(() => expect(state.requests.filter(request => request.path.includes('/command-receipts?'))).toHaveLength(2))
  checkDisabled()
  finish(Response.error())
  await waitFor(() => expect(retry).toHaveProperty('disabled', false))
  checkDisabled()
  expect(state.recoveries).toEqual([])
})

it.each(['同一命令沿用原键', '修订变化使用新键', '迟到回执阻止再次发送', '连续未送达须再次预演'] as const)('住院签批请求未送达，刷新明确查无回执后由本人重新预演确认，%s', async scenario => {
  const user = userEvent.setup()
  const signs: { key: string | null; body: BodyInit | null | undefined }[] = []
  const reads: string[] = []
  function onRequest(path: string, init?: RequestInit) {
    if (path.endsWith('/actions/sign')) {
      signs.push({ key: new Headers(init?.headers).get('idempotency-key'), body: init?.body })
      if (signs.length === 1 || (scenario === '连续未送达须再次预演' && signs.length === 2)) throw new TypeError('请求未送达')
      return Response.json(singleTrackSignResult(first.readChangeset()!))
    }
    if (path.includes('/command-receipts?')) {
      reads.push(path)
      if (scenario === '迟到回执阻止再次发送' && reads.length === 3) {
        const query = Object.fromEntries(new URL(path, 'http://localhost').searchParams)
        return Response.json({ ...query, status: 'completed', response: singleTrackSignResult(first.readChangeset()!) })
      }
      return Response.json({ error: { code: 'COMMAND_RECEIPT_NOT_FOUND', message: '未找到回执' } }, { status: 404 })
    }
    return undefined
  }
  const first = mountSingleTrack('investigations', { onRequest })
  await user.click(await screen.findByRole('button', { name: '开立住院检查' }))
  await user.click(await screen.findByRole('button', { name: '选择血常规' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  await waitFor(() => expect(reads).toHaveLength(1))
  expect(signs[0]?.key).toBeTruthy()
  first.unmount()
  const changeset = first.readChangeset()!
  const second = mountSingleTrack('investigations', { onRequest, changeset: scenario === '修订变化使用新键' ? { ...changeset, rev: changeset.rev + 1 } : changeset })
  await user.click(await screen.findByRole('button', { name: '签批 (1)' }))
  const confirm = await screen.findByRole('button', { name: '确认签批' })
  expect(second.requests.filter(request => request.path.endsWith('/preview-sign'))).toHaveLength(1)
  expect(signs).toHaveLength(1)
  await user.click(confirm)
  if (scenario === '连续未送达须再次预演') {
    await waitFor(() => expect(reads).toHaveLength(4))
    await waitFor(() => expect(screen.queryByRole('button', { name: '确认签批' })).toBeNull())
    await user.click(screen.getByRole('button', { name: '签批 (1)' }))
    const nextConfirm = await screen.findByRole('button', { name: '确认签批' })
    expect(second.requests.filter(request => request.path.endsWith('/preview-sign'))).toHaveLength(2)
    expect(signs).toEqual([signs[0], signs[0]])
    await user.click(nextConfirm)
    await waitFor(() => expect(screen.queryByRole('button', { name: '重查签批回执' })).toBeNull())
    expect(signs).toEqual([signs[0], signs[0], signs[0]])
    expect(reads).toEqual(Array(5).fill(`/api/his/v1/command-receipts?operationId=clinical-changeset.sign&idempotencyKey=${signs[0]?.key}`))
    return
  }
  await waitFor(() => expect(screen.queryByRole('button', { name: '重查签批回执' })).toBeNull())
  if (scenario === '迟到回执阻止再次发送') expect(signs).toHaveLength(1)
  else if (scenario === '修订变化使用新键') {
    expect(signs).toHaveLength(2)
    expect(signs[1]?.key).toBeTruthy()
    expect(signs[1]?.key).not.toBe(signs[0]?.key)
    expect(signs[1]?.body).not.toEqual(signs[0]?.body)
  } else expect(signs).toEqual([signs[0], signs[0]])
  expect(reads).toEqual(Array(3).fill(`/api/his/v1/command-receipts?operationId=clinical-changeset.sign&idempotencyKey=${signs[0]?.key}`))
})

it('住院检验签批回执仍在执行时刷新，只有原医生在原住院可按原键恢复一次', async () => {
  const user = userEvent.setup()
  const signs: (string | null)[] = [], reads: Record<string, string>[] = []
  let completed = false
  function onRequest(path: string, init?: RequestInit) {
    if (path.endsWith('/actions/sign')) {
      signs.push(new Headers(init?.headers).get('idempotency-key'))
      throw new TypeError('签批响应丢失')
    }
    if (path.includes('/command-receipts?')) {
      const query = Object.fromEntries(new URL(path, 'http://localhost').searchParams)
      reads.push(query)
      return Response.json(completed ? { ...query, status: 'completed', response: singleTrackSignResult(first.readChangeset()!) } : { ...query, status: 'executing' })
    }
    return undefined
  }
  const first = mountSingleTrack('investigations', { onRequest })
  await user.click(await screen.findByRole('button', { name: '开立住院检查' }))
  await user.click(await screen.findByRole('button', { name: '选择血常规' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  await screen.findByRole('button', { name: '重查签批回执' })
  expect(screen.queryByRole('button', { name: '签批 (1)' })).toBeNull()
  expect(signs[0]).toBeTruthy()
  const lookup = { operationId: 'clinical-changeset.sign', idempotencyKey: signs[0] }
  expect(reads).toEqual([lookup])
  first.unmount()
  completed = true
  for (const other of [
    { session: { ...session, user: { ...session.user, id: 'other' } } },
    { session: { ...session, actor: { ...session.actor, epoch: 'other' } } },
    { admission: { ...admission, id: 'other' } },
    { admission: { ...admission, careTeamAccess: { canWrite: false, handoffReadonly: true } } },
  ]) {
    const view = mountSingleTrack('investigations', { ...other, onRequest })
    await screen.findByText('暂无检查检验申请')
    expect(reads).toEqual([lookup])
    view.unmount()
  }
  const restored = mountSingleTrack('investigations', { onRequest })
  await waitFor(() => expect(reads).toEqual([lookup, lookup]))
  await waitFor(() => expect(screen.queryByRole('button', { name: '重查签批回执' })).toBeNull())
  restored.unmount()
  mountSingleTrack('investigations', { onRequest })
  await screen.findByRole('button', { name: '开立住院检查' })
  expect(reads).toEqual([lookup, lookup])
  expect(signs).toHaveLength(1)
})

it('住院签批查询期间切换会话时保留原键，身份不符时重查不读回执，切回后只查不签', async () => {
  const user = userEvent.setup()
  const guard = renderHook(() => useInpatientReceiptRecoveryPending(session))
  const guarded: boolean[] = []
  let received = false
  let switched = false
  const state = mountSingleTrack('investigations', { onRequest(path) {
    if (path.endsWith('/actions/sign')) throw new TypeError('签批响应丢失')
    if (path.includes('/clinical-changesets?') && received) throw new TypeError('变更读取失败')
    if (path === '/api/auth/context' && switched) return Response.json({ ...session, user: { ...session.user, id: 'other' } })
    if (path.includes('/command-receipts?')) {
      guarded.push(guard.result.current)
      received = true
      const query = Object.fromEntries(new URL(path, 'http://localhost').searchParams)
      switched = reads().length === 1
      return Response.json({ ...query, status: 'completed', response: singleTrackSignResult(state.readChangeset()!) })
    }
    return undefined
  } })
  const reads = () => state.requests.filter(request => request.path.includes('/command-receipts?')).map(request => request.path)
  await user.click(await screen.findByRole('button', { name: '开立住院检查' }))
  await user.click(await screen.findByRole('button', { name: '选择血常规' }))
  await user.click(screen.getByRole('button', { name: '完成选择' }))
  await user.click(await screen.findByRole('button', { name: '签批 (1)' }))
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  const retry = await screen.findByRole('button', { name: '重查签批回执' })
  const [original] = reads()
  await user.click(retry)
  await waitFor(() => expect(retry.hasAttribute('disabled')).toBe(false))
  expect(reads()).toEqual([original])
  switched = false
  await user.click(retry)
  await waitFor(() => expect(screen.queryByRole('button', { name: '重查签批回执' })).toBeNull())
  expect(reads()).toEqual([original, original])
  expect(screen.queryByRole('button', { name: '签批 (1)' })).toBeNull()
  expect(guarded).toEqual([true, true])
  expect(guard.result.current).toBe(false)
  expect(state.requests.filter(request => request.path.endsWith('/actions/sign'))).toHaveLength(1)
})

it('住院检验签批响应丢失且变更读取失败时，按原键恢复已提交回执，不重复签批', async () => {
  let key: string | null = null
  const user = userEvent.setup()
  const state = mountSingleTrack('investigations', { onRequest(path, init) {
    if (path.endsWith('/clinical-changesets/actions/sign')) {
      key = new Headers(init?.headers).get('idempotency-key')
      throw new TypeError('签批响应丢失')
    }
    if (key && path.includes('/clinical-changesets?')) throw new TypeError('变更读取失败')
    if (key && path.includes('/command-receipts?')) {
      const params = new URL(path, 'http://localhost').searchParams
      return Response.json({ operationId: params.get('operationId'), idempotencyKey: params.get('idempotencyKey'), status: 'completed', response: singleTrackSignResult(state.readChangeset()!) })
    }
    return undefined
  } })
  await user.click(await screen.findByRole('button', { name: '开立住院检查' }))
  const composer = screen.getByRole('dialog', { name: '开立住院检查' })
  await user.click(await within(composer).findByRole('button', { name: '选择血常规' }))
  await user.click(within(composer).getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  expect(state.requests.filter(r => r.path.endsWith('/actions/sign'))).toHaveLength(1)
  expect(key).toBeTruthy()
  expect(state.requests.filter(r => r.path.includes('/command-receipts?')).map(r => Object.fromEntries(new URL(r.path, 'http://localhost').searchParams))).toEqual([{ operationId: 'clinical-changeset.sign', idempotencyKey: key }])
  expect(screen.queryByRole('button', { name: '签批中…' })).toBeNull()
  expect(screen.queryByRole('region', { name: '待签批住院检查' })).toBeNull()
})

it('旧住院开立私稿只读提示，显式迁入后清除私稿且不直接开立', async () => {
  const key = 'clinmesh.inpatient-order-drafts:v1:' + encodeURIComponent(JSON.stringify([session.user.id, session.actor, admission.patientId, admission.id]))
  sessionStorage.setItem(key, JSON.stringify({ rows: [{ id: '6c243ef5-29c8-4cbf-8a56-fc0a560973b5', pick: { kind: 'service', item: { id: 'service-2', display: '饮食指导', version: 1, priceFen: 100, unit: '次' } }, selected: true, duration: 'temporary', doseText: '' }], successes: [] }))
  const { posts } = mountSingleTrack(), user = userEvent.setup()
  expect(await screen.findByText('发现未提交的本地草稿（1 项）')).toBeDefined()
  expect(posts).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: '迁入' }))
  await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
  expect(screen.queryByText('发现未提交的本地草稿（1 项）')).toBeNull()
  expect(posts).toEqual(['/api/his/v1/clinical-changesets/actions/edit'])
})

it.each([1, 2])('%i 组住院医嘱由人签批，单组原位确认，多组弹汇总且不提前提交', async count => {
  const s = mountSingleTrack(), user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '开立医嘱' }))
  const composer = screen.getByRole('dialog', { name: '开立医嘱' })
  for (let index = 0; index < count; index++) {
    const pick = await within(composer).findByRole('button', { name: '选择饮食指导' })
    await waitFor(() => expect(pick).toHaveProperty('disabled', false)); await user.click(pick)
  }
  await user.click(within(composer).getByRole('button', { name: '完成选择' }))
  await user.click(screen.getByRole('button', { name: `签批 (${count})` }))
  if (count === 1) expect(screen.queryByRole('alertdialog')).toBeNull()
  else expect(await screen.findByRole('alertdialog', { name: '签批确认（2 项）' })).toBeDefined()
  expect(s.posts.filter(path => path.endsWith('/sign'))).toHaveLength(0)
  await user.click(await screen.findByRole('button', { name: '确认签批' }))
  await waitFor(() => expect(s.posts.filter(path => path.endsWith('/sign'))).toHaveLength(1))
})

it.each([
  ['原键重试', 'retry-original-key', false], ['回到草稿', 'return-to-draft', false], ['放弃', 'discard', false], ['同事接手', 'colleague-takeover', true],
] as const)('失败住院医嘱的%s发送原组状态与执行者，失败原因在原位保留', async (label, action, colleague) => {
  const s = mountSingleTrack(), user = userEvent.setup()
  const row = (await screen.findByText('健康教育')).closest('article')!
  await user.click(within(row).getByRole('button', { name: '停嘱' }))
  const before = s.readChangeset()
  if (!before) throw new Error('Missing changeset fixture')
  const attemptActorId = colleague ? 'actor-colleague' : session.actor.actorId
  await s.updateChangeset(clinicalChangesetViewSchema.parse({ ...before, status: 'attention-required', attentionReason: 'group-failed', groups: before.groups.map(group => ({ ...group, status: 'failed', executionBinding: 'internal-command', attemptActorId, executionIdempotencyKey: 'original-execution-key', error: { code: 'INPATIENT_ORDER_VERSION_CONFLICT', message: '医嘱版本已变化' } })) }))
  expect(await screen.findByText('医嘱版本已变化')).toBeDefined()
  await user.click(screen.getByRole('button', { name: label }))
  await waitFor(() => expect(s.recoveries).toHaveLength(1))
  expect(s.recoveries[0]).toEqual({ subjectKind: 'inpatient', subjectId: admission.id, groupId: before.groups[0]!.groupId, expectedGroupStatus: 'failed', expectedAttemptActorId: attemptActorId, action })
})
