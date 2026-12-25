// @vitest-environment jsdom
import { doctorCaseDetailSchema, type SessionContext } from '@clinmesh/contracts/his'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { InvestigationOverview, investigationStage } from './investigation-overview.tsx'

const session: SessionContext = {
  actor: { actorId: 'actor-doctor', workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor',
    practitionerId: 'practitioner-doctor', organizationId: 'organization-outpatient', locationId: 'location-outpatient', roleCode: 'outpatient-doctor' },
  user: { id: 'account-doctor', name: '合成医生', email: 'doctor@demo.clinmesh.local' }, availableRoles: [],
}
const context = { session, caseId: 'case-1', patientId: 'patient-1', encounterId: 'encounter-1', patientName: '合成检查患者', onChanged: () => undefined }
const range = { low: 0, high: 10, text: '0–10' }, unit = { code: 'mg/L', display: 'mg/L', system: 'http://unitsofmeasure.org' }
const billing = (status: 'pending' | 'paid') => ({ chargeItemId: `charge-${status}`, insuranceFen: 0, paidFen: status === 'paid' ? 1000 : 0, remainingFen: status === 'paid' ? 0 : 1000,
  price: { currency: 'CNY', effectiveOn: '2026-01-01', id: 'price-synthetic', priceFen: 1000, source: 'synthetic-price', unit: '项', version: 1 }, quantity: 1, status })
function lab(id: string, name: string, { status = 'reported', values = [] as { value: number; critical?: boolean }[], issuedAt = '2026-10-10T10:00:00+08:00', extra = {} } = {}) {
  return { id, catalogItemId: `service-${id}`, indicationCode: 'clinical-evaluation',
    referenceConcept: { id: `reference-${id}`, code: `SYN-${id}`, display: name, system: 'urn:synthetic', version: '1', sourceLocator: 'synthetic:test' },
    previousReports: [], serviceRequestId: `service-request-${id}`, serviceRequestVersion: '1', taskId: `task-${id}`, taskVersion: '1', status, version: 1, ...extra,
    ...(values.length === 0 ? {} : { report: { conclusion: `${name}结论`, diagnosticReportId: `report-${id}`, diagnosticReportVersion: '1', issuedAt, revisionNumber: 1,
      specimenId: 'synthetic-specimen', status: 'final', ...(status === 'acknowledged' ? { acknowledgement: { id: `ack-${id}`, acknowledgedAt: issuedAt, acknowledgedBy: 'practitioner-doctor' } } : {}),
      results: values.map(({ value, critical }, index) => ({ code: `SYN-${index}`, display: `合成指标${index}`, interpretation: value > 10 ? 'high' : 'normal',
        observationId: `observation-${id}-${index}`, referenceRange: range, unit, value, ...(critical ? { critical } : {}) })) } }) }
}
const imagingService = { id: 'service-imaging', code: 'SYN-DX', name: '合成胸片', version: 1, bodySite: '胸部', department: '放射科', examCode: 'chest-radiograph',
  method: 'X线摄影', modality: 'DX', applicability: '合成病例检查', reportSections: ['technique', 'findings', 'impression'] }
function imaging(status: 'reported' | 'issued' | 'acknowledged', extra = {}) {
  return { id: `imaging-${status}`, previousReports: [], serviceRequestId: `service-request-imaging-${status}`, serviceRequestVersion: '1', status, taskId: `task-imaging-${status}`, taskVersion: '1', version: 1,
    service: imagingService, indication: '合成病例核对', ...extra,
    ...(status === 'issued' ? {} : { report: { diagnosticReportId: `report-imaging-${status}`, diagnosticReportVersion: '1', examinedAt: '2026-10-10T08:00:00+08:00',
      findings: '合成所见', impression: '合成印象', issuedAt: '2026-10-10T08:00:00+08:00', revisionNumber: 1, status: 'final', studyId: 'study-1', technique: '合成技术', ...(status === 'acknowledged' ? { acknowledgement: { id: 'ack-img', acknowledgedAt: '2026-10-10T08:00:00+08:00', acknowledgedBy: 'practitioner-doctor' } } : {}) } }) }
}
function detail(laboratory: unknown[], imagingRequests: unknown[] = []) {
  return doctorCaseDetailSchema.parse({ registrationNumber: null, allergies: [], caseId: 'case-1', consultation: { turns: [], version: 1 },
    encounter: { id: 'encounter-1', versionId: '1', status: 'in-progress' },
    patient: { id: 'patient-1', identifier: 'SYN-1', name: '合成检查患者', synthetic: true, versionId: '1' },
    presentation: null, priorFacts: [], status: 'first-visit', taskId: 'case-task', taskVersion: '1',
    laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: laboratory },
    imagingRequests: { draftVersion: 0, requests: imagingRequests } })
}
function mount(value: ReturnType<typeof detail>, readOnly = false) {
  const onRead = vi.fn()
  render(<InvestigationOverview context={context} detail={value} locale="zh-CN" onRead={onRead} readOnly={readOnly} />)
  return onRead
}
beforeEach(() => { sessionStorage.clear() })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('报告回来后待阅清单按危急值、异常、未见异常、无标签排序，同级按报告时间，汇总按份计数', async () => {
  const value = detail([
    lab('normal', '合成肝功能', { values: [{ value: 5 }], issuedAt: '2026-10-10T09:00:00+08:00' }),
    lab('abnormal-late', '合成肾功能', { values: [{ value: 12 }, { value: 13 }, { value: 4 }], issuedAt: '2026-10-10T11:00:00+08:00' }),
    lab('abnormal-early', '合成血常规', { values: [{ value: 11 }], issuedAt: '2026-10-10T10:00:00+08:00' }),
    lab('critical', '合成肌钙蛋白', { values: [{ value: 30, critical: true }, { value: 12 }], issuedAt: '2026-10-10T12:00:00+08:00' }),
    lab('read', '合成血脂', { status: 'acknowledged', values: [{ value: 40, critical: true }] }),
    lab('pending', '合成凝血', { status: 'issued', extra: { billing: billing('pending') } }),
  ], [imaging('reported')])
  expect(investigationStage(value)).toBe('review')
  const onRead = mount(value), user = userEvent.setup()
  const reports = screen.getByRole('region', { name: '报告 6 份 · 待查看 5' })
  expect(within(reports).getByText('危急值 1 份')).toBeTruthy()
  expect(within(reports).getByText('异常 2 份')).toBeTruthy()
  expect(within(reports).getAllByText('待查看')).toHaveLength(5)
  const rows = within(reports).getAllByRole('listitem').map(item => item.textContent)
  expect(rows.map(text => text?.match(/合成(肌钙蛋白|血常规|肾功能|肝功能|胸片|血脂)/)?.[0])).toEqual(['合成肌钙蛋白', '合成血常规', '合成肾功能', '合成肝功能', '合成胸片', '合成血脂'])
  expect(rows[0]).toContain('危急值')
  expect(rows[1]).toContain('异常 1 项')
  expect(rows[2]).toContain('异常 2 项')
  expect(rows[3]).toContain('未见异常')
  expect(rows[4]).not.toMatch(/危急值|异常|未见异常/)
  expect(rows[5]).toContain('已复核')
  // 报告行只给入口，不显示指标数值、放行与费用，也不提供确认已阅。
  expect(reports.textContent).not.toMatch(/mg\/L|合成指标|放行|缴费|确认已阅/)
  await user.click(within(reports).getByRole('button', { name: '阅读：合成肌钙蛋白' }))
  await user.click(within(reports).getByRole('button', { name: '阅读：合成肾功能' }))
  await user.click(within(reports).getByRole('button', { name: '阅读：合成血脂' }))
  expect(onRead.mock.calls).toEqual([['laboratory:critical'], ['laboratory:abnormal-late'], ['laboratory:read']])
  const pending = screen.getByRole('region', { name: '未完成 1 项' })
  expect(pending.textContent).toContain('待缴费')
  expect(pending.textContent).toContain('合成凝血')
})

it('全部已阅时首屏为已阅清单，没有报告时只列未完成申请', () => {
  const done = detail([lab('read', '合成血脂', { status: 'acknowledged', values: [{ value: 4 }] })], [imaging('acknowledged')])
  expect(investigationStage(done)).toBe('done')
  mount(done)
  const reports = screen.getByRole('region', { name: '报告 2 份 · 待查看 0' })
  expect(within(reports).getAllByText('已复核')).toHaveLength(2)
  expect(within(reports).getAllByRole('button', { name: /^阅读：/ })).toHaveLength(2)
  expect(within(reports).queryByRole('button', { name: /^查看：/ })).toBeNull()
  cleanup()
  const ordering = detail([lab('paid', '合成血常规', { status: 'in-progress', extra: { billing: billing('paid') } }), lab('unpaid', '合成凝血', { status: 'issued', extra: { billing: billing('pending') } })])
  expect(investigationStage(ordering)).toBe('order')
  expect(investigationStage(detail([]))).toBe('order')
  mount(ordering)
  expect(screen.queryByRole('region', { name: /报告/ })).toBeNull()
  const pending = screen.getByRole('region', { name: '未完成 2 项' })
  expect(within(pending).getByText('检查中')).toBeTruthy()
  expect(within(pending).getByText('待缴费')).toBeTruthy()
})

it('行内只出现当前允许的取消或重试，不再有集中取消／重试控制台', () => {
  mount(detail([
    lab('failed', '合成失败检验', { status: 'generation-failed', extra: { generationError: { code: 'AI_TIMEOUT', message: 'Synthetic timeout' } } }),
    lab('unsupported', '合成无底账检验', { status: 'generation-failed', extra: { generationError: { code: 'INVESTIGATION_UNSUPPORTED', message: 'Synthetic unsupported' } } }),
    lab('accepted', '合成已受理检验', { status: 'accepted' }),
  ], [imaging('issued', { billing: { ...billing('pending'), insuranceFen: 100 } })]))
  const pending = screen.getByRole('region', { name: '未完成 4 项' })
  expect(within(pending).getAllByText('未出结果')).toHaveLength(2)
  expect(within(pending).getByRole('button', { name: '取消申请：合成失败检验' })).toBeTruthy()
  expect(within(pending).getByRole('button', { name: '重试：合成失败检验' })).toBeTruthy()
  expect(within(pending).getByRole('button', { name: '取消申请：合成无底账检验' })).toBeTruthy()
  expect(within(pending).queryByRole('button', { name: '重试：合成无底账检验' })).toBeNull()
  expect(within(pending).queryByRole('button', { name: /合成已受理检验$/ })).toBeNull()
  // 有效医保待遇未撤销时不能取消。
  expect(within(pending).queryByRole('button', { name: /合成胸片$/ })).toBeNull()
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: /集中|全选本页|上一页|下一页/ })).toBeNull()
})

it('就诊只读时不提供行内取消或重试', () => {
  mount(detail([lab('failed', '合成失败检验', { status: 'generation-failed', extra: { generationError: { code: 'AI_TIMEOUT', message: 'Synthetic timeout' } } })]), true)
  expect(screen.getByText('未出结果')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /合成失败检验$/ })).toBeNull()
})

it('存在多类报告或申请时提供按类别筛选胶囊，单类时不显示多余筛选条', async () => {
  const singleKind = detail([lab('normal', '合成肝功能', { values: [{ value: 5 }] })])
  mount(singleKind)
  expect(screen.queryByRole('group', { name: '按类别筛选报告' })).toBeNull()
  cleanup()

  const mixed = detail([
    lab('critical', '合成肌钙蛋白', { values: [{ value: 30, critical: true }], issuedAt: '2026-10-10T12:00:00+08:00' }),
    lab('pending', '合成凝血', { status: 'issued', extra: { billing: billing('pending') } }),
  ], [imaging('reported')])
  mount(mixed)
  const user = userEvent.setup()
  const filterBar = screen.getByRole('group', { name: '按类别筛选报告' })
  expect(within(filterBar).getByRole('button', { name: /全部/ }).getAttribute('aria-pressed')).toBe('true')
  expect(within(filterBar).getByRole('button', { name: /检验/ })).toBeTruthy()
  expect(within(filterBar).getByRole('button', { name: /放射检查/ })).toBeTruthy()
  expect(within(filterBar).queryByRole('button', { name: /病理会诊/ })).toBeNull()

  await user.click(within(filterBar).getByRole('button', { name: /放射检查/ }))
  const radReports = screen.getByRole('region', { name: '报告 1 份 · 待查看 1' })
  expect(within(radReports).getByText('合成胸片')).toBeTruthy()
  expect(within(radReports).queryByText('合成肌钙蛋白')).toBeNull()
  expect(screen.queryByRole('region', { name: /未完成/ })).toBeNull()

  await user.click(within(filterBar).getByRole('button', { name: /检验/ }))
  const labReports = screen.getByRole('region', { name: '报告 1 份 · 待查看 1' })
  expect(within(labReports).getByText('合成肌钙蛋白')).toBeTruthy()
  expect(within(labReports).queryByText('合成胸片')).toBeNull()
  expect(screen.getByRole('region', { name: '未完成 1 项' })).toBeTruthy()
})
