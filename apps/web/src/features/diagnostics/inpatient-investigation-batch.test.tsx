// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it } from 'vitest'
import { clinicalChangesetViewSchema } from '@clinmesh/contracts/clinical-proposal'
import { admission, cleanupSingleTrack, mountSingleTrack, session } from '../inpatient/inpatient-single-track.fixture.tsx'
import { investigationDraftKey } from './inpatient-investigation-drafts.ts'
import { signOut } from '../../shell/api-client.ts'

afterEach(cleanupSingleTrack)
const lab = { id: 'lab-1', kind: 'laboratory', display: '血常规', version: 2, available: true, priceFen: 100, indicationCodes: ['fever'] }
const exam = (index: number) => ({ id: `exam-${index}`, kind: 'examination', display: `功能检查${index}`, version: 1, available: true, priceFen: 100, indicationCodes: [] })
async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: '开立住院检查' }))
  return screen.getByRole('dialog', { name: '开立住院检查' })
}
async function pick(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, name: string) {
  const button = await within(dialog).findByRole('button', { name: `选择${name}` })
  await waitFor(() => expect(button).toHaveProperty('disabled', false)); await user.click(button)
}
function legacyRow(index = 1) { return { id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, item: lab, indicationCode: 'fever', indication: '', selected: true } }

it('住院两项功能检查各自保存指征，关闭后原位显示且没有直接开立请求', async () => {
  const s = mountSingleTrack('investigations', { catalogItems: [exam(1), exam(2)] }), user = userEvent.setup(), dialog = await open(user)
  await user.click(within(dialog).getByRole('button', { name: '功能检查' }))
  await pick(user, dialog, '功能检查1'); await pick(user, dialog, '功能检查2')
  const fields = within(dialog).getAllByRole('textbox', { name: '检查指征' })
  await user.type(fields[0]!, '胸痛待查'); await user.type(fields[1]!, '术前评估')
  await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  await waitFor(() => expect(s.readChangeset()?.groups.map(group => group.payload.indication)).toEqual(expect.arrayContaining(['胸痛待查', '术前评估'])))
  expect(screen.getByRole('button', { name: '签批 (2)' })).toBeDefined()
  expect(s.requests.some(request => request.path.endsWith('/investigations/issue'))).toBe(false)
})

it('检查质控提示由签批汇总承接，填写放行说明后才可提交覆盖', async () => {
  let s: ReturnType<typeof mountSingleTrack>
  s = mountSingleTrack('investigations', { catalogItems: [exam(1)], onRequest: path => {
    if (!path.endsWith('/preview-sign')) return undefined
    const changeset = s.readChangeset(); if (!changeset) throw new Error('Missing changeset')
    return Response.json({ changesetId: changeset.changesetId, subjectKind: 'inpatient', subjectId: admission.id, rev: changeset.rev, selectedGroupIds: changeset.groups.map(group => group.groupId), payloadDigest: 'a'.repeat(64), expectedVersions: { [`Encounter/${admission.id}`]: '2' }, canSign: true, degraded: false, degradedMessage: null, requiresSummaryConfirmation: true, unadoptedAgentDraftCount: 0, checkedAt: '2026-08-24T01:00:00Z', groups: changeset.groups.map(group => ({ groupId: group.groupId, groupKind: group.groupKind, orderAction: group.orderAction, investigationKind: null, stepNo: 5, executionBinding: 'internal-command', catalogOperationId: 'inpatient.investigation.issue', commandOperation: 'inpatient.investigation.issue', payloadSha256: 'b'.repeat(64), status: 'warning', issues: [{ severity: 'warning', code: 'INVESTIGATION_WITHOUT_INDICATION', message: '请核对检查指征', fieldPath: 'inpatientOrder.indication', overridable: true, source: 'cds' }], unadoptedAgentDraftCount: 0 })) })
  } })
  const user = userEvent.setup(), dialog = await open(user); await user.click(within(dialog).getByRole('button', { name: '功能检查' })); await pick(user, dialog, '功能检查1')
  await user.click(within(dialog).getByRole('button', { name: '完成选择' })); await user.click(screen.getByRole('button', { name: '签批 (1)' }))
  const summary = await screen.findByRole('alertdialog', { name: '签批确认（1 项）' })
  expect(within(summary).getByText('请核对检查指征')).toBeDefined()
  const submit = within(summary).getByRole('button', { name: '确认签批' }); expect(submit).toHaveProperty('disabled', true)
  await user.type(within(summary).getByRole('textbox', { name: '临床放行说明' }), '已评估并安排复查')
  expect(submit).toHaveProperty('disabled', false); await user.click(submit)
  const request = s.requests.find(request => request.path.endsWith('/actions/sign'))
  expect(JSON.parse(String(request?.init?.body)).input.groupOverrides).toMatchObject([{ groupId: s.readChangeset()?.groups[0]?.groupId, override: { acknowledgedAlerts: ['INVESTIGATION_WITHOUT_INDICATION'], note: '已评估并安排复查' } }])
})

it('关闭、重挂和退出登录保留服务端检查草稿，当前患者与就诊隔离', async () => {
  const s = mountSingleTrack('investigations'), user = userEvent.setup(), dialog = await open(user); await pick(user, dialog, '血常规')
  await user.click(within(dialog).getByRole('button', { name: '完成选择' })); const saved = s.readChangeset(); await signOut(); s.unmount()
  const other = mountSingleTrack('investigations', { admission: { ...admission, id: 'other-stay', patientId: 'other-patient' } })
  await screen.findByRole('button', { name: '开立住院检查' }); expect(screen.queryByRole('region', { name: '待签批住院检查' })).toBeNull(); other.unmount()
  mountSingleTrack('investigations', { changeset: saved }); expect(await screen.findByRole('region', { name: '待签批住院检查' })).toBeDefined()
  expect(Object.keys(sessionStorage).filter(key => key.startsWith('clinmesh.inpatient-investigation-drafts:'))).toEqual([])
})

it('检查旧私稿只在人工迁入后删除，逐项形成独立医嘱组', async () => {
  const key = investigationDraftKey(session, admission)
  sessionStorage.setItem(key, JSON.stringify({ rows: [legacyRow(1), legacyRow(2)], successes: [] }))
  const s = mountSingleTrack('investigations'), user = userEvent.setup()
  expect(await screen.findByText('发现未提交的本地草稿（2 项）')).toBeDefined(); expect(s.posts).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: '迁入' }))
  await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
  expect(s.readChangeset()?.groups).toHaveLength(2)
  expect(s.readChangeset()?.groups.every(group => group.orderAction === 'investigation-issue' && group.payload.catalogVersion === 2)).toBe(true)
})

it('旧私稿存在未知尝试时保留原文，迁入与丢弃均不可绕过原回执恢复', async () => {
  const key = investigationDraftKey(session, admission), row = legacyRow()
  const raw = JSON.stringify({ rows: [{ ...row, attempt: { idempotencyKey: '99999999-9999-4999-8999-999999999999', input: { admissionId: admission.id, encounterVersion: admission.versionId, catalogVersion: 2, selection: { kind: 'laboratory', catalogItemId: lab.id, indicationCode: 'fever' } } } }], successes: [] })
  sessionStorage.setItem(key, raw)
  const s = mountSingleTrack('investigations')
  expect(await screen.findByText('请先恢复原住院操作，再迁入未提交草稿。')).toBeDefined()
  expect(screen.getByRole('button', { name: '迁入' })).toHaveProperty('disabled', true)
  expect(screen.getByRole('button', { name: '丢弃' })).toHaveProperty('disabled', true)
  expect(sessionStorage.getItem(key)).toBe(raw); expect(s.posts).toHaveLength(0)
})

it('旧检查未知尝试没有全局意图时仍可查询原回执并清稿，不重新开立', async () => {
  const key = investigationDraftKey(session, admission), row = legacyRow(), originalKey = '99999999-9999-4999-8999-999999999999'
  sessionStorage.setItem(key, JSON.stringify({ rows: [{ ...row, attempt: { idempotencyKey: originalKey, input: { admissionId: admission.id, encounterVersion: admission.versionId, catalogVersion: 2, selection: { kind: 'laboratory', catalogItemId: lab.id, indicationCode: 'fever' } } } }], successes: [] }))
  const s = mountSingleTrack('investigations', { onRequest: path => path.startsWith('/api/his/v1/command-receipts?') ? Response.json({ operationId: 'inpatient.investigation.issue', idempotencyKey: originalKey, status: 'completed', response: { auditId: 'audit-original', requestId: 'request-original', effects: [], warnings: [], data: { admissionId: admission.id, laboratoryRequests: [], examinationRequests: [], imagingRequests: [], sent: [] } } }) : undefined }), user = userEvent.setup()
  const recover = await screen.findByRole('button', { name: '恢复原操作：血常规' })
  await waitFor(() => expect(recover).toHaveProperty('disabled', false)); await user.click(recover)
  await waitFor(() => expect(screen.queryByRole('region', { name: '本地草稿迁入' })).toBeNull())
  const lookups = s.requests.filter(request => request.path.startsWith('/api/his/v1/command-receipts?'))
  expect(lookups).toHaveLength(1)
  expect(new URL(lookups[0]!.path, 'http://localhost').searchParams.get('idempotencyKey')).toBe(originalKey)
  expect(s.requests.filter(request => request.init?.method === 'POST')).toHaveLength(0)
})

it('丢弃旧私稿不二次确认，不产生临床写入且横幅随即消失', async () => {
  const key = investigationDraftKey(session, admission); sessionStorage.setItem(key, JSON.stringify({ rows: [legacyRow()], successes: [] }))
  const s = mountSingleTrack('investigations'), user = userEvent.setup(); await screen.findByText('发现未提交的本地草稿（1 项）')
  await user.click(screen.getByRole('button', { name: '丢弃' }))
  expect(sessionStorage.getItem(key)).toBeNull(); expect(screen.queryByRole('dialog')).toBeNull(); expect(s.posts).toHaveLength(0)
})

it('失败检查组回到草稿按原组恢复，不克隆开立清单或直接发送检查', async () => {
  const s = mountSingleTrack('investigations'), user = userEvent.setup(), dialog = await open(user); await pick(user, dialog, '血常规'); await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  const saved = s.readChangeset(); if (!saved) throw new Error('Missing changeset')
  await s.updateChangeset(clinicalChangesetViewSchema.parse({ ...saved, status: 'attention-required', attentionReason: 'group-failed', groups: saved.groups.map(group => ({ ...group, status: 'failed', executionBinding: 'internal-command', executionIdempotencyKey: 'original-check-key', attemptActorId: session.actor.actorId, error: { code: 'INPATIENT_INVESTIGATION_CATALOG_CONFLICT', message: '检查目录版本已变化' } })) }))
  await user.click(await screen.findByRole('button', { name: '回到草稿' }))
  expect(s.recoveries[0]).toMatchObject({ groupId: saved.groups[0]!.groupId, action: 'return-to-draft', expectedGroupStatus: 'failed' })
  expect(s.requests.some(request => request.path.endsWith('/investigations/issue'))).toBe(false)
})

it('未定价项目不可选择，实验室适应证显示中文，检查指征独立保留', async () => {
  const s = mountSingleTrack('investigations', { catalogItems: [lab, { ...lab, id: 'unpriced', display: '未定价检验', available: false, priceFen: undefined, unavailableReason: 'unpriced' }, exam(1)] }), user = userEvent.setup(), dialog = await open(user)
  expect(within(dialog).queryByRole('button', { name: '选择未定价检验' })).toBeNull()
  await pick(user, dialog, '血常规'); expect(within(dialog).getByRole('combobox', { name: '检验适应证' }).textContent).toContain('发热')
  await user.click(within(dialog).getByRole('button', { name: '功能检查' })); await pick(user, dialog, '功能检查1')
  await user.type(within(dialog).getByRole('textbox', { name: '检查指征' }), '胸痛待查')
  await user.click(within(dialog).getByRole('button', { name: '检验' })); await user.click(within(dialog).getByRole('button', { name: '功能检查' }))
  expect(within(dialog).getByRole('textbox', { name: '检查指征' })).toHaveProperty('value', '胸痛待查')
  expect(s.readChangeset()?.groups).toHaveLength(2)
})

it('大型目录默认聚焦组合，分类整批加入按项目来源去重，术前常规可切换', async () => {
  const items = Array.from({ length: 12 }, (_, index) => ({ ...lab, id: `lab-${index}`, display: `检验${index}`, isPanel: index === 0, assayKeys: [`assay-${index}`], memberCount: 1, laboratoryCategory: index > 8 ? 'preop-routine' : 'biochemistry' }))
  const s = mountSingleTrack('investigations', { catalogItems: items }), user = userEvent.setup(), dialog = await open(user)
  expect(within(dialog).getByRole('button', { name: '常用组合' }).getAttribute('aria-pressed')).toBe('true')
  expect(within(dialog).queryByRole('button', { name: '选择检验1' })).toBeNull()
  await user.click(within(dialog).getByRole('button', { name: '加入本类可开项目（1）' }))
  await user.click(within(dialog).getByRole('button', { name: '术前常规单项' }))
  await user.click(within(dialog).getByRole('button', { name: '加入本类可开项目（3）' }))
  await waitFor(() => expect(s.readChangeset()?.groups).toHaveLength(4))
  expect(within(dialog).queryByRole('button', { name: '加入本类可开项目（3）' })).toBeNull()
})

it('分类超过一次编辑容量时分批保存全部项目，不截断服务端待签批内容', async () => {
  const items = Array.from({ length: 21 }, (_, index) => ({ ...lab, id: `lab-${index}`, display: `检验${index}` }))
  const s = mountSingleTrack('investigations', { catalogItems: items }), user = userEvent.setup(), dialog = await open(user)
  await user.click(within(dialog).getByRole('button', { name: '加入本类可开项目（21）' }))
  await waitFor(() => expect(s.readChangeset()?.groups).toHaveLength(21))
  const edits = s.requests.filter(request => request.path.endsWith('/actions/edit')).map(request => JSON.parse(String(request.init?.body)).input.edits.length)
  expect(edits).toEqual([16, 5])
  expect(s.requests.some(request => request.path.endsWith('/investigations/issue'))).toBe(false)
})

it('重叠组合与子项目整类加入只保留无重复检验项目，避免重复开立', async () => {
  const items = [{ ...lab, id: 'panel', display: '组合', isPanel: true, assayKeys: ['a', 'b'] }, { ...lab, id: 'single-a', display: '单项甲', assayKeys: ['a'] }, { ...lab, id: 'single-b', display: '单项乙', assayKeys: ['b'] }, { ...lab, id: 'single-c', display: '单项丙', assayKeys: ['c'] }]
  const s = mountSingleTrack('investigations', { catalogItems: items }), user = userEvent.setup(), dialog = await open(user)
  await user.click(within(dialog).getByRole('button', { name: '加入本类可开项目（2）' }))
  await waitFor(() => expect(s.readChangeset()?.groups).toHaveLength(2))
  expect(s.readChangeset()?.groups.map(group => group.payload.catalogItemId)).toEqual(['panel', 'single-c'])
})

it('服务端资料刷新不抢占正在输入的检查指征焦点', async () => {
  const s = mountSingleTrack('investigations', { catalogItems: [exam(1)] }), user = userEvent.setup(), dialog = await open(user)
  await user.click(within(dialog).getByRole('button', { name: '功能检查' })); await pick(user, dialog, '功能检查1'); await user.click(within(dialog).getByRole('button', { name: '完成选择' }))
  const field = screen.getByRole('textbox', { name: '检查指征' }); await user.type(field, '正在核对')
  const saved = s.readChangeset(); if (!saved) throw new Error('Missing changeset'); await s.updateChangeset({ ...saved, rev: saved.rev + 1 })
  expect(document.activeElement).toBe(field); expect(field).toHaveProperty('value', '正在核对')
})

it('多项默认适应证含临床评估时自动预填，不含临床评估的受限多项保持待选', async () => {
  const defaultLab = { ...lab, id: 'lab-default', display: '默认多项检验', indicationCodes: ['clinical-evaluation', 'acute-rule-out', 'follow-up-recheck', 'medication-safety-monitoring', 'infection-screening'] }
  const restrictedLab = { ...lab, id: 'lab-restricted', display: '受限多项检验', indicationCodes: ['fever', 'postoperative-monitoring'] }
  const s = mountSingleTrack('investigations', { catalogItems: [defaultLab, restrictedLab] }), user = userEvent.setup(), dialog = await open(user)
  await pick(user, dialog, '默认多项检验')
  await pick(user, dialog, '受限多项检验')
  await waitFor(() => expect(s.readChangeset()?.groups).toHaveLength(2))
  const byId = new Map(s.readChangeset()!.groups.map(group => [group.payload.catalogItemId, group.payload.indicationCode]))
  expect(byId.get('lab-default')).toBe('clinical-evaluation')
  expect(byId.get('lab-restricted')).toBeUndefined()
})
