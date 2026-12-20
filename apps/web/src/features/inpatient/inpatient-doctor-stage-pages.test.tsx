// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import { inpatientDrgSimulationSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientRecordSchema } from '@clinmesh/contracts/inpatient-record'
import { inpatientFinancialSchema } from '@clinmesh/contracts/inpatient-finance'
import type { SessionContext } from '@clinmesh/contracts/his'
import { afterEach, expect, it, vi } from 'vitest'
import { InpatientDrgPanel } from '../billing-drg/inpatient-drg.tsx'
import { InpatientRecord } from './inpatient-record.tsx'
import { cleanupSingleTrack, mountSingleTrack as mountChangeset } from './inpatient-single-track.fixture.tsx'
import { InpatientDischarge, InpatientSettlement } from './inpatient-discharge.tsx'
import { InpatientNumber } from '../../shell/inpatient-number.tsx'
import { InpatientFinancialAdjustments } from '../billing-drg/inpatient-financial-adjustments.tsx'
import { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'

vi.mock('../billing-drg/inpatient-drg-record-checks.tsx', () => ({ InpatientDrgRecordChecksPanel: () => <p>真实病案核对入口</p> }))
vi.mock('../billing-drg/inpatient-drg-review.tsx', () => ({ InpatientDrgReviewPanel: () => <p>真实责任交接入口</p> }))
vi.mock('./inpatient-drg-followup.tsx', () => ({ InpatientDrgFollowupPanel: () => <label>跟进备注<input /></label> }))
vi.mock('./inpatient-drg-agent.tsx', () => ({ InpatientDrgAgentPanel: () => <p>真实耗材建议入口</p> }))

const session: SessionContext = { actor: { actorId: 'doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor', roleCode: 'inpatient-doctor' },
  user: { id: 'doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [] }
const admission = inpatientAdmissionSchema.parse({ id: 'admission-1', patientId: 'patient-1', patientName: '合成医生页面患者', inpatientNumber: 'ZY-001', admissionRoute: 'direct', wardId: 'ward-general', organizationId: 'organization-inpatient', bedId: 'bed-1', status: 'admitted', financialStatus: 'open', recordStatus: 'open', registeredAt: '2026-11-03T09:00:00+08:00', admittedAt: '2026-11-03T09:10:00+08:00', depositFen: 100000, chargesFen: 5000, versionId: '2' })
const grouping = { status: 'grouped', drgCode: 'FM39', mdcCode: 'F', adrgCode: 'FM3', reason: null, steps: [] }
const simulation = inpatientDrgSimulationSchema.parse({ admissionId: admission.id, evaluatedAt: '2026-11-03T10:00:00+08:00', fingerprint: 'a'.repeat(64), rulesId: 'synthetic-rules', rulesVersion: '1', formal: { chargesFen: 5000, items: [] }, committed: { items: [] }, reserved: { items: [] }, draft: { items: [], missing: [] }, coverage: { coveredFen: 5000, estimatedTotalFen: 5000, coveredRatioBp: 10000, note: '合成完整费用' }, grouping: { formal: grouping, projected: { ...grouping, drgCode: 'FM49' }, note: '合成手术比较' }, paymentReference: null, incompleteness: { costMissing: false, paymentReferenceMissing: false } })
const clients: QueryClient[] = []
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); vi.unstubAllGlobals(); sessionStorage.clear() })
function mount(view: (write: ReturnType<typeof useInpatientWriteIntent>) => ReactNode, currentSession = session) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); clients.push(client)
  function Harness() { return view(useInpatientWriteIntent(currentSession, () => client.invalidateQueries({ queryKey: ['inpatient'] }))) }
  return render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>)
}

it('DRG先展示费用与支付参考及计划手术行，再依次承接已发生收费构成与分组核对', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.endsWith('/drg/simulation')) return Response.json(simulation)
    if (path.endsWith('/surgeries')) return Response.json({ admissionId: admission.id, encounterVersion: '2', virtualTime: '2026-11-03T10:00:00+08:00', requests: [], executions: [], inProgress: [] })
    throw new Error(`Unexpected page read ${path}`)
  }))
  mount(write => <InpatientDrgPanel admission={admission} session={session} locale="zh-CN" write={write} reservations={false} />)
  const monitor = await screen.findByRole('region', { name: '费用与支付参考' })
  expect(monitor.textContent).toContain('FM39')
  expect(screen.getByRole('region', { name: '做完计划手术后' }).textContent).toContain('FM49')
  const mix = screen.getByRole('region', { name: '已发生收费构成' })
  const checks = screen.getByText('真实病案核对入口')
  expect(monitor.compareDocumentPosition(mix) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(mix.compareDocumentPosition(checks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

const recordSnapshot = {
  patient: { patientId: admission.patientId, patientVersion: '1', identifier: 'SYN-STAGE-PAGES', name: admission.patientName, gender: 'female', birthDate: '1980-01-01', recordNumber: 'BA-001', admissionCount: 1 },
  stay: { admissionId: admission.id, inpatientNumber: admission.inpatientNumber, admissionRoute: 'direct', registeredAt: admission.registeredAt, admittedAt: admission.admittedAt, initialWardId: admission.wardId, initialOrganizationId: admission.organizationId, dischargeWardId: admission.wardId, dischargeOrganizationId: admission.organizationId, transfers: [], events: [] },
  clinical: { diagnosis: { revision: 0, entries: [] }, operations: [], mainProcedureExecutionId: null },
  fees: { admissionId: admission.id, encounterVersion: admission.versionId, status: admission.status, financialStatus: admission.financialStatus, charges: [{ id: 'charge-1', label: '合成床位费', amountFen: 5000, kind: 'bed', sourceId: 'bed-1', organizationId: admission.organizationId, serviceDate: '2026-11-03', virtualTime: '2026-11-03T10:00:00+08:00', version: 1 }], chargesFen: 5000, depositFen: 100000, balanceFen: -95000, fingerprint: 'b'.repeat(64), transactions: [], categoryNetFen: { bed: 5000 } },
}
const recordRevision = { revision: 1, sourcesHash: 'a'.repeat(64), snapshot: recordSnapshot, actorId: session.actor.actorId, practitionerRoleId: session.actor.practitionerRoleId!, recordedAt: '2026-11-03T15:10:00+08:00' }
function stubRecord(initial: Record<string, unknown>, writes: unknown[] = []) {
  let record = inpatientRecordSchema.parse({ admissionId: admission.id, recordNumber: 'BA-001', sourcesHash: 'a'.repeat(64), snapshot: recordSnapshot, reviews: [], reviewCurrent: false, ...initial })
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/api/auth/context')) return Response.json(session)
    if (path.endsWith('/record/submit')) {
      const body = JSON.parse(String(init?.body)) as { input: { expectedRevision: number; expectedSourcesHash: string; mainProcedureExecutionId: string | null } }
      writes.push(body)
      if (body.input.expectedRevision !== (record.revision?.revision ?? 0) || body.input.expectedSourcesHash !== record.sourcesHash) {
        return Response.json({ error: { code: 'INPATIENT_RECORD_STALE', message: '首页修订或来源已变化，请重新审阅后提交' } }, { status: 409 })
      }
      const nextSnapshot = { ...record.snapshot, clinical: { ...record.snapshot.clinical, mainProcedureExecutionId: body.input.mainProcedureExecutionId,
        operations: record.snapshot.clinical.operations.map(item => ({ ...item, primary: item.id === body.input.mainProcedureExecutionId })) } }
      record = { ...record, snapshot: nextSnapshot, revision: { ...recordRevision, revision: (record.revision?.revision ?? 0) + 1, sourcesHash: record.sourcesHash, snapshot: nextSnapshot } }
      return Response.json({ auditId: 'audit-1', requestId: 'request-1', effects: [], warnings: [], data: record })
    }
    if (path.endsWith('/record')) return Response.json(record)
    throw new Error(`Unexpected record read ${path}`)
  }))
  return { advanceSources: (sourcesHash: string, patch?: Record<string, unknown>) => { record = inpatientRecordSchema.parse({ ...record, sourcesHash, ...patch }) } }
}
const clearedAdmission = { ...admission, status: 'cleared' as const, financialStatus: 'settled' as const }
const settledSnapshot = { ...recordSnapshot, stay: { ...recordSnapshot.stay, departedAt: '2026-11-03T16:00:00+08:00', departureMethod: 'home' as const },
  fees: { ...recordSnapshot.fees, status: 'cleared' as const, financialStatus: 'settled' as const, settlement: { id: 'settlement-1', settledAt: '2026-11-03T16:10:00+08:00', chargesFen: 5000, depositFen: 100000, balanceFen: -95000, fingerprint: 'b'.repeat(64) } } }

it('医生在院病案列出提交首页前的条件，字段直接展示，无已实施操作时结算前不能提交', async () => {
  stubRecord({})
  mount(write => <InpatientRecord admission={admission} session={session} locale="zh-CN" write={write} />)
  const conditions = await screen.findByRole('region', { name: '提交首页前' })
  expect(conditions.textContent).toContain('主诊断')
  expect(conditions.textContent).toContain('离院信息')
  expect(conditions.textContent).toContain('费用')
  expect(screen.queryByRole('region', { name: '病案首页状态' })).toBeNull()
  expect(screen.queryByText('查看病案核心字段')).toBeNull()
  expect(screen.queryByRole('region', { name: '患者基本信息' })).toBeNull()
  const submit = screen.getByRole('button', { name: '提交病案首页' })
  expect(submit.hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('status').textContent).toContain('出院结算后')
})

it('在院已有实际操作时可保存主操作供预分组使用，来源冲突保留输入并要求重新审阅，结算后首次提交仍显示提交病案首页', async () => {
  const writes: unknown[] = []
  const coding = { system: 'urn:clinmesh:classification:icd-9-cm-3-clinical' as const, version: '3.0' as const, code: '36.0700', display: '合成支架置入', category: '介入治疗' as const, releaseId: 'clinmesh-surgery-subset-2026-10-20' as const, sourceUrl: 'https://example.test/source', sourceSha256: 'c'.repeat(64), sourceLocator: 'row-1' }
  const angiography = { id: 'execution-0', admissionId: admission.id, requestId: 'surgery-0', actualProcedure: { id: 'procedure-0', version: 1, coding: { ...coding, code: '88.5500', display: '合成冠脉造影' }, chargeDefinition: { id: 'charge-def-0', priceFen: 80, unit: '次', synthetic: true as const, trigger: 'execution' as const } },
    performedAt: '2026-11-03T15:10:00+08:00', performedBy: 'doctor', practitionerRoleId: 'role-doctor', organizationId: admission.organizationId, note: '合成造影记录', materials: [], procedureVersion: '1', primary: false }
  const operation = { id: 'execution-1', admissionId: admission.id, requestId: 'surgery-1', actualProcedure: { id: 'procedure-1', version: 1, coding, chargeDefinition: { id: 'charge-def-1', priceFen: 100, unit: '次', synthetic: true as const, trigger: 'execution' as const } },
    performedAt: '2026-11-03T15:40:00+08:00', performedBy: 'doctor', practitionerRoleId: 'role-doctor', organizationId: admission.organizationId, note: '合成手术记录', materials: [], procedureVersion: '1', primary: false }
  const { advanceSources } = stubRecord({ snapshot: { ...recordSnapshot, clinical: { ...recordSnapshot.clinical, operations: [angiography, operation] } } }, writes)
  const user = userEvent.setup()
  const mounted = mount(write => <InpatientRecord admission={admission} session={session} locale="zh-CN" write={write} />)
  const submit = await screen.findByRole('button', { name: '提交病案首页' })
  expect(submit.hasAttribute('disabled')).toBe(true)
  const inStaySection = screen.getByRole('region', { name: '在院主操作与预分组' })
  const save = within(inStaySection).getByRole('button', { name: '保存主操作，更新预分组' })
  expect(save.getAttribute('data-agent-confirm')).toBe('保存主操作，更新预分组')
  expect(save.hasAttribute('disabled')).toBe(true)
  const pciRadio = within(inStaySection).getByRole('radio', { name: '36.0700 合成支架置入' })
  await user.click(pciRadio)
  await waitFor(() => expect(save).toHaveProperty('disabled', false))
  // 保存前外部来源推进：首次点击按原捕获指纹发送并 409，重读后禁用保存并在同区展示重新审阅入口。
  advanceSources('b'.repeat(64))
  await user.click(save)
  await waitFor(() => expect(writes).toHaveLength(1))
  const discard = await within(inStaySection).findByRole('button', { name: '放弃原主操作选择，重新审阅来源' })
  expect(save.hasAttribute('disabled')).toBe(true)
  expect(pciRadio.getAttribute('aria-checked')).toBe('true')
  expect(within(screen.getByRole('region', { name: '当前操作' })).queryByRole('button', { name: '放弃原主操作选择，重新审阅来源' })).toBeNull()
  await user.click(discard)
  expect(pciRadio.getAttribute('aria-checked')).toBe('false')
  expect(within(inStaySection).getByRole('radio', { name: '88.5500 合成冠脉造影' }).getAttribute('aria-checked')).toBe('false')
  await user.click(pciRadio)
  await waitFor(() => expect(save).toHaveProperty('disabled', false))
  await user.click(save)
  await waitFor(() => expect(writes).toEqual([
    { input: { expectedRevision: 0, expectedSourcesHash: 'a'.repeat(64), mainProcedureExecutionId: operation.id } },
    { input: { expectedRevision: 0, expectedSourcesHash: 'b'.repeat(64), mainProcedureExecutionId: operation.id } },
  ]))
  // 在院保存后若后续医嘱或离院改变来源，未结算时不弹“病案人员只能审核最新内容”，结算后首次提交按钮仍为“提交病案首页”。
  advanceSources('d'.repeat(64))
  mounted.unmount()
  const inStayAfterChange = mount(write => <InpatientRecord admission={admission} session={session} locale="zh-CN" write={write} />)
  await screen.findByRole('region', { name: '在院主操作与预分组' })
  expect(screen.queryByText('提交后来源有变化')).toBeNull()
  inStayAfterChange.unmount()

  advanceSources('e'.repeat(64), { snapshot: { ...settledSnapshot, clinical: { ...recordSnapshot.clinical, mainProcedureExecutionId: operation.id,
    operations: [angiography, { ...operation, primary: true }] } } })
  mount(write => <InpatientRecord admission={clearedAdmission} session={session} locale="zh-CN" write={write} />)
  const firstSubmit = await screen.findByRole('button', { name: '提交病案首页' })
  expect(firstSubmit.hasAttribute('disabled')).toBe(false)
  expect(screen.queryByText('提交后来源有变化')).toBeNull()
  expect(screen.getByRole('radio', { name: '36.0700 合成支架置入' }).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByText('在院已保存主操作依据')).toBeDefined()
})

it('结算后提交病案首页，提交后显示第 1 次提交并不再给提交按钮', async () => {
  const writes: unknown[] = []
  stubRecord({ snapshot: settledSnapshot }, writes)
  const open = vi.fn()
  mount(write => <InpatientRecord admission={clearedAdmission} session={session} locale="zh-CN" write={write} onOpenStage={open} />)
  const user = userEvent.setup()
  const submit = await screen.findByRole('button', { name: '提交病案首页' })
  await waitFor(() => expect(submit).toHaveProperty('disabled', false))
  expect(screen.queryByRole('region', { name: '提交首页前' })).toBeNull()
  expect(within(screen.getByRole('region', { name: '患者基本信息' })).getByText(admission.patientName)).toBeDefined()
  expect(within(screen.getByRole('region', { name: '病案费用' })).queryByText('合成床位费')).toBeNull()
  await user.click(within(screen.getByRole('region', { name: '病案费用' })).getByRole('button', { name: /费用/ }))
  expect(open).toHaveBeenCalledWith('fees')
  await user.click(submit)
  await waitFor(() => expect(writes).toEqual([{ input: { expectedRevision: 0, expectedSourcesHash: 'a'.repeat(64), mainProcedureExecutionId: null } }]))
  expect(await screen.findByText(/第 1 次提交/)).toBeDefined()
  await waitFor(() => expect(screen.queryByRole('button', { name: /提交病案首页/ })).toBeNull())
  expect(screen.getByRole('region', { name: '当前操作' }).textContent).toContain('等病案人员编码审核')
})

it('被退回时退回理由置顶，可重新提交病案首页', async () => {
  stubRecord({ revision: recordRevision, reviews: [{ id: 'review-1', revision: 1, sourcesHash: 'a'.repeat(64), outcome: 'returned', reason: '次要诊断缺失分级', actorId: 'coder', practitionerRoleId: 'role-coder', recordedAt: '2026-11-04T09:30:00+08:00' }] })
  mount(write => <InpatientRecord admission={clearedAdmission} session={session} locale="zh-CN" write={write} />)
  const returned = await screen.findByText(/次要诊断缺失分级/, { selector: '[role="status"] *, [role="status"]' })
  expect(returned.compareDocumentPosition(screen.getByRole('region', { name: '患者基本信息' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(screen.getByRole('button', { name: '重新提交病案首页' })).toBeDefined()
  expect(screen.queryByText(/修订 1/)).toBeNull()
})

it("医生出院页先说明真实办理状态，保留原开立输入且不代护士填写离院方式", async () => {
  const s = mountChangeset('discharge'), user = userEvent.setup(); await screen.findByRole('region', { name: '开出院医嘱前' }); expect(screen.queryByRole('combobox', { name: '离院方式' })).toBeNull(); expect(screen.queryByText(/计划手术将取消/)).toBeNull(); const note = screen.getByRole('textbox', { name: '出院处理说明' }); await waitFor(() => expect(note).toHaveProperty('disabled', false)); await user.type(note, '合成出院复诊说明'); await user.tab(); await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('合成出院复诊说明')); expect(screen.getByRole('button', { name: '签批 (1)' })).toBeDefined(); expect(s.requests.some(request => request.path.endsWith('/discharge/issue'))).toBe(false);
})

it('真实长病案号显示摘要、可查看全文并复制原始号码', async () => {
  const number = 'MR-019a4ad8-4567-7def-8123-123456789abc'
  const user = userEvent.setup()
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  render(<InpatientNumber locale="zh-CN" number={number} label="病案号" />)
  expect(screen.getByTitle(number).textContent).toBe('病案号 MR-019a…9abc')
  await user.click(screen.getByRole('button', { name: `复制病案号 ${number}` }))
  expect(copy).toHaveBeenCalledWith(number)
  expect(await screen.findByRole('status')).toHaveProperty('textContent', '已复制')
})

it('已知未收口手术按原出院门禁提示先处理，填写说明后也不发送必然失败的命令', async () => {
  const procedure = { id: 'procedure-1', version: 1, coding: { system: 'urn:clinmesh:classification:icd-9-cm-3-clinical', version: '3.0', code: '51.2300', display: '合成胆囊切除术', category: '手术', releaseId: 'clinmesh-surgery-subset-2026-10-20', sourceUrl: 'https://example.test/procedures', sourceSha256: 'a'.repeat(64), sourceLocator: 'synthetic' }, chargeDefinition: { id: 'procedure-price', priceFen: 10000, unit: '次', synthetic: true, trigger: 'execution' as const } }
  const surgery = inpatientSurgerySchema.parse({ admissionId: admission.id, encounterVersion: '2', virtualTime: admission.registeredAt, executions: [], requests: [
    { id: 'request-1', admissionId: admission.id, version: 1, status: 'requested', plannedFor: admission.registeredAt, preopOrderPolicy: 'continue-active', requestedAt: admission.registeredAt, requestedBy: 'doctor', organizationId: admission.organizationId, reason: '合成未实施手术', plannedProcedure: procedure },
    { id: 'request-2', admissionId: admission.id, version: 1, status: 'ready', plannedFor: admission.registeredAt, preopOrderPolicy: 'continue-active', requestedAt: admission.registeredAt, requestedBy: 'doctor', organizationId: admission.organizationId, reason: '合成第二台待实施手术', plannedProcedure: { ...procedure, id: 'procedure-2', coding: { ...procedure.coding, code: '00.6600', display: '合成冠脉造影' } } },
  ] })
  const open = vi.fn()
  const s = mountChangeset('discharge', { activity: { admission, role: 'inpatient-doctor', surgery }, onOpenStage: open })
  const user = userEvent.setup()
  const note = screen.getByRole('textbox', { name: '出院处理说明' })
  await waitFor(() => expect(note).toHaveProperty('disabled', false))
  await user.type(note, '合成出院说明草稿')
  const checklist = screen.getByRole('region', { name: '开出院医嘱前' })
  expect(checklist.textContent).toContain('合成胆囊切除术（51.2300）、合成冠脉造影（00.6600）尚未实施或取消')
  expect(checklist.textContent).toContain('2 项未收口')
  expect(screen.queryByRole('button', { name: '开出院医嘱' })).toBeNull()
  expect(s.requests.some(request => request.path.endsWith('/discharge/issue') || request.path.endsWith('/actions/sign'))).toBe(false)
  await waitFor(() => expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('合成出院说明草稿'))
  await user.click(screen.getByRole('button', { name: '去手术' }))
  expect(open).toHaveBeenCalledWith('surgery')
  expect(screen.getByRole('textbox', { name: '出院处理说明' })).toHaveProperty('value', '合成出院说明草稿')
})

const nursingClinical = inpatientFullClinicalSchema.parse({ admissionId: admission.id, encounterVersion: '2', diagnosis: { revision: 0, entries: [] },
  orders: (['medication', 'service'] as const).map((kind, index) => ({ id: 'order-' + index, admissionId: admission.id, kind, duration: 'long', catalogItemId: 'item-' + index, catalogVersion: 1, display: '合成护理待办' + index, doseText: '1次', doseQuantity: 1, unit: '次', frequencyCode: 'QD', ...(kind === 'medication' ? { routeCode: 'PO' as const } : {}), state: 'verified', version: 1, requestVersion: '1', signedAt: admission.registeredAt, signedBy: 'doctor', organizationId: admission.organizationId })),
  executions: [{ id: 'execution-0', orderId: 'order-0', scheduledFor: admission.registeredAt, status: 'dispensed', version: 1 }, { id: 'execution-1', orderId: 'order-1', scheduledFor: admission.registeredAt, status: 'pending', version: 1 }],
  dispenses: [], charges: [], chargesFen: 0,
})

it('在院护士出院清单同时说明医生出院医嘱和真实给药执行待办', async () => {
  const nurse: SessionContext = { ...session, actor: { ...session.actor, roleCode: 'ward-nurse' } }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ admissionId: admission.id, events: [] })))
  mount(write => <InpatientDischarge admission={admission} session={nurse} locale="zh-CN" write={write} activity={{ admission, role: 'ward-nurse', clinical: nursingClinical }} />, nurse)
  const blockers = screen.getByRole('region', { name: '办理出院还差' })
  expect(blockers.textContent).toContain('住院医生：先开出院医嘱')
  expect(blockers.textContent).toContain('2 条医嘱')
  expect(blockers.textContent).toContain('病区护士完成或取消给药：1 次')
  expect(blockers.textContent).toContain('病区护士完成或取消执行：1 次')
  expect(screen.getByRole('button', { name: '办理出院' }).hasAttribute('disabled')).toBe(true)
})

it('退回终态及已取消任务不阻断护士出院页面，填写说明和离院方式后可办理', async () => {
  const pending = { ...admission, status: 'discharge-pending' as const }
  const nurse: SessionContext = { ...session, actor: { ...session.actor, roleCode: 'ward-nurse', practitionerRoleId: 'role-nurse' } }
  const returned = inpatientFullClinicalSchema.parse({ ...nursingClinical, orders: nursingClinical.orders.map(order => ({ ...order, state: 'returned' })), executions: nursingClinical.executions.map(execution => ({ ...execution, status: 'cancelled' })) })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ admissionId: admission.id, events: [] })))
  mount(write => <InpatientDischarge admission={pending} session={nurse} locale="zh-CN" write={write} activity={{ admission: pending, role: 'ward-nurse', clinical: returned }} />, nurse)
  const user = userEvent.setup()
  await user.type(await screen.findByRole('textbox', { name: '出院处理说明' }), '已核对退回医嘱，无待执行任务')
  await user.click(screen.getByRole('combobox', { name: '离院方式' }))
  await user.click(screen.getByRole('option', { name: '医嘱离院' }))
  expect(screen.getByRole('button', { name: '办理出院' })).toHaveProperty('disabled', false)
  expect(screen.queryByRole('region', { name: '办理出院还差' })).toBeNull()
})

it("医生开出院医嘱的说明提示不混入护士实际离院的停嘱给药门禁", async () => {
  const s = mountChangeset('discharge', { activity: { admission, role: 'inpatient-doctor', clinical: nursingClinical } }); const user = userEvent.setup(); expect(screen.queryByText(/请住院医生停嘱/)).toBeNull(); const active = screen.getByRole('region', { name: '开出院医嘱前' }).textContent; expect(active).toContain('合成护理待办0 1次 每日一次（QD） 口服（po） · 长期'); expect(active).toContain('合成护理待办1 1次 每日一次（QD） · 长期 未停'); expect(active).not.toContain('项未收口'); const note = screen.getByRole('textbox', { name: '出院处理说明' }); await waitFor(() => expect(note).toHaveProperty('disabled', false)); await user.type(note, '合成医生出院说明'); await user.tab(); expect(screen.getByRole('button', { name: '签批 (1)' })).toHaveProperty('disabled', false); expect(s.readChangeset()?.groups[0]?.payload.reason).toBe('合成医生出院说明');
})

it('出院医嘱开立后医嘱未停时提示轮到医生停嘱，并能回到诊断医嘱', async () => {
  const pending = { ...admission, status: 'discharge-pending' as const }
  const open = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ admissionId: admission.id, events: [{ id: 'event-1', kind: 'issue', reason: '合成治疗完成', virtualTime: '2026-11-03T10:05:00+08:00', actorId: 'doctor', practitionerRoleId: 'role-doctor', bedId: 'bed-1' }] })))
  mount(write => <InpatientDischarge admission={pending} session={session} locale="zh-CN" write={write} activity={{ admission: pending, role: 'inpatient-doctor', clinical: nursingClinical }} onOpenStage={open} />)
  expect(screen.getByText('还有 2 条医嘱需要停嘱')).toBeDefined()
  expect(screen.queryByRole('region', { name: '病区护士办理出院还差' })).toBeNull()
  expect(screen.queryByText(/出院医嘱开立后不能撤回/)).toBeNull()
  expect(screen.queryByRole('textbox', { name: '出院处理说明' })).toBeNull()
  const history = await screen.findByRole('region', { name: '出院办理记录' })
  expect(history.textContent).toContain('合成治疗完成')
  expect(history.textContent).not.toMatch(/\d{2}:\d{2}:\d{2}/)
  await userEvent.setup().click(screen.getByRole('button', { name: '去诊断医嘱停嘱' }))
  expect(open).toHaveBeenCalledWith('orders')
})

it('已离院未结算时召回理由点开才出现，确认后按理由召回', async () => {
  const departed = { ...admission, status: 'departed' as const }
  const writes: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/api/auth/context')) return Response.json(session)
    if (path.endsWith('/discharge/recall')) {
      writes.push(JSON.parse(String(init?.body)))
      return Response.json({ auditId: 'audit-1', requestId: 'request-1', effects: [], warnings: [], data: { admission: { ...admission, versionId: '4' } } })
    }
    return Response.json({ admissionId: admission.id, events: [] })
  }))
  mount(write => <InpatientDischarge admission={departed} session={session} locale="zh-CN" write={write} />)
  expect(screen.queryByRole('textbox')).toBeNull()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '召回住院' }))
  await user.type(screen.getByRole('textbox', { name: '召回理由' }), '离院后胸痛复发')
  await user.click(screen.getByRole('button', { name: '确认召回住院' }))
  await waitFor(() => expect(writes).toEqual([{ input: { encounterVersion: '2', reason: '离院后胸痛复发' } }]))
})

const cashier: SessionContext = { ...session, actor: { ...session.actor, roleCode: 'cashier', practitionerRoleId: 'role-cashier' } }
const settledAdmission = { ...admission, status: 'cleared' as const, financialStatus: 'settled' as const }
const bill = inpatientFinancialSchema.parse({ admissionId: admission.id, status: 'cleared', recordStatus: 'open',
  firstSettlement: { id: 'settlement-1', chargesFen: 5000, depositFen: 5000, balanceFen: 0, fingerprint: 'a'.repeat(64), settledAt: '2026-11-03T10:00:00+08:00' },
  charges: [{ chargeId: 'charge-1', label: '合成住院费用', originalFen: 5000, adjustedFen: 0, addedFen: 0, currentFen: 5000 }], adjustments: [], sources: [], refunds: [], payments: [],
  frozenChargesFen: 5000, currentChargesFen: 5000, frozenFundsFen: 5000, currentFundsFen: 5000, remainingRefundFen: 0, remainingCollectFen: 0, reservedFen: 0, reservedCollectFen: 0, fingerprint: 'b'.repeat(64) })

it('结算后按需发起更正，收起保留输入且审阅后仍绑定原费用指纹', async () => {
  const writes: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/api/auth/context')) return Response.json(cashier)
    if (init?.method === 'POST') {
      writes.push(JSON.parse(String(init.body)))
      return Response.json({ auditId: 'audit-adjustment', requestId: 'request-adjustment', effects: [], warnings: [], data: bill })
    }
    if (path.endsWith('/financial-adjustments')) return Response.json(bill)
    throw new Error(`Unexpected financial read ${path}`)
  }))
  mount(write => <InpatientFinancialAdjustments admission={settledAdmission} session={cashier} locale="zh-CN" write={write} />, cashier)
  expect((await screen.findByRole('region', { name: '财务更正状态' })).textContent).toContain('当前无待收退金额')
  const start = screen.getByText('发起财务更正', { selector: 'summary' })
  expect(start.closest('details')).toHaveProperty('open', false)
  const user = userEvent.setup()
  await user.click(start)
  await user.type(screen.getByRole('textbox', { name: '更正金额（元）' }), '10')
  await user.type(screen.getByRole('textbox', { name: '财务更正原因' }), '合成重复计费更正')
  await user.click(start); await user.click(start)
  expect(screen.getByRole('textbox', { name: '更正金额（元）' })).toHaveProperty('value', '10')
  await user.click(screen.getByRole('button', { name: '审阅财务更正' }))
  expect(writes).toEqual([])
  const submitAdjust = screen.getByRole('button', { name: '提交财务更正' })
  expect(submitAdjust.getAttribute('data-agent-confirm')).toBe('提交财务更正')
  await user.click(submitAdjust)
  await waitFor(() => expect(writes).toEqual([{ input: { chargeId: 'charge-1', direction: 'decrease', amountFen: 1000, expectedFingerprint: bill.fingerprint, reason: '合成重复计费更正' } }]))
})

it('未知后续退款不藏入历史，并按原退款版本查询', async () => {
  const unknownBill = inpatientFinancialSchema.parse({ ...bill, reservedFen: 1000, refunds: [{ refundId: 'refund-1', sourceKind: 'inpatient-deposit', sourceId: 'deposit-1', basisId: 'adjustment-1', ownerKind: 'inpatient', ownerId: admission.id, amountFen: 1000,
    initialOutcome: 'ambiguous', outcome: 'ambiguous', correlationId: 'synthetic-correlation', createdAt: '2026-11-03T10:00:00+08:00', resolvedAt: null, version: 3 }] })
  const writes: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/api/auth/context')) return Response.json(cashier)
    if (init?.method === 'POST') {
      writes.push(JSON.parse(String(init.body)))
      return Response.json({ auditId: 'audit-refund', requestId: 'request-refund', effects: [], warnings: [], data: unknownBill })
    }
    if (path.endsWith('/financial-adjustments')) return Response.json(unknownBill)
    throw new Error(`Unexpected recovery read ${path}`)
  }))
  mount(write => <InpatientFinancialAdjustments admission={settledAdmission} session={cashier} locale="zh-CN" write={write} />, cashier)
  const recover = await screen.findByRole('button', { name: '查询原后续退款结果' })
  expect(recover.getAttribute('data-agent-confirm')).toBe('查询原后续退款结果')
  expect(recover.closest('details')).toBeNull()
  expect(screen.getByRole('region', { name: '财务更正状态' }).textContent).toContain('资金结果未知')
  expect(screen.getByText('查看更正与收退款记录', { selector: 'summary' }).closest('details')?.open).toBe(false)
  expect(screen.queryByText('当前无待收退金额，可按需发起财务更正。')).toBeNull()
  await userEvent.setup().click(recover)
  await waitFor(() => expect(writes).toEqual([{ input: { refundId: 'refund-1', expectedRefundVersion: 3 } }]))
})

it('未知后续补收的恢复按钮标记 data-agent-confirm', async () => {
  const unknownPaymentBill = inpatientFinancialSchema.parse({
    ...bill,
    payments: [{
      paymentId: 'pay-adj-1',
      admissionId: admission.id,
      adjustmentId: 'adjustment-1',
      kind: 'supplement',
      amountFen: 1000,
      tenders: [{ method: 'cash', amountFen: 1000 }],
      initialOutcome: 'ambiguous',
      outcome: 'ambiguous',
      correlationId: 'synthetic-pay-correlation',
      createdAt: '2026-11-03T10:05:00+08:00',
      resolvedAt: null,
      version: 2,
    }],
  })
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.endsWith('/api/auth/context')) return Response.json(cashier)
    if (path.endsWith('/financial-adjustments')) return Response.json(unknownPaymentBill)
    throw new Error(`Unexpected recovery read ${path}`)
  }))
  mount(write => <InpatientFinancialAdjustments admission={settledAdmission} session={cashier} locale="zh-CN" write={write} />, cashier)
  const recoverPayment = await screen.findByRole('button', { name: '查询原补收结果' })
  expect(recoverPayment.getAttribute('data-agent-confirm')).toBe('查询原补收结果')
})

it('无须补交时只展示实际结算步骤，不重复提示或把收款标为完成', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.endsWith('/payments')) return Response.json({ admissionId: admission.id, payments: [], refunds: [], sources: [], depositFen: 100000, supplementFen: 0, pendingCount: 0, refundedFen: 0, remainingFen: -95000 })
    if (path.includes('/insurance')) return Response.json({ error: { code: 'UNAVAILABLE', message: '合成医保暂不可用' } }, { status: 503 })
    throw new Error(`Unexpected settlement read ${path}`)
  }))
  mount(write => <InpatientSettlement admission={{ ...admission, status: 'departed' }} session={cashier} locale="zh-CN" write={write} />, cashier)
  await screen.findByText('无需补交，直接预览结算。')
  const steps = within(screen.getByRole('list', { name: '出院结算进度' })).getAllByRole('listitem')
  expect(steps).toHaveLength(3)
  expect(steps[0]?.textContent).toContain('预览结算')
  expect(steps.some(step => step.textContent?.includes('收款') || step.getAttribute('data-status') === 'completed')).toBe(false)
  expect(screen.getAllByText(/无需补交/)).toHaveLength(1)
})

afterEach(cleanupSingleTrack)
