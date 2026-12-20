import { expect, it } from 'vitest'
import { signedOrders } from './journey-handoff.ts'
import { checkProfile, journeyOptions, workspaces } from './dev-journey.ts'

it('岗位演示只允许固定回环地址和数字端口，拒绝 URL、口令参数和无头手动登录', () => {
  expect(journeyOptions([])).toEqual({ origin: 'http://127.0.0.1:51868', manual: false, headless: false, payment: 'success' })
  expect(journeyOptions(['--port=51888', '--manual'])).toMatchObject({ origin: 'http://127.0.0.1:51888', manual: true })
  for (const argument of ['--port=0', '--port=65536', '--port=51868@remote', 'https://example.org', '--password=bad']) {
    expect(() => journeyOptions([argument])).toThrow()
  }
  expect(() => journeyOptions(['--headless', '--manual'])).toThrow()
  expect(new Set(workspaces.map(item => item.role)).size).toBe(7)
  expect(workspaces.map(item => item.path)).toEqual([
    '/scenario-data', '/registration', '/triage', '/consultation', '/billing', '/pharmacy', '/care-operations',
  ])
})

it('管理员核验当前运行的全院沙盒，拒绝不完整、待重启或降级的装配', () => {
  const active = {
    desiredProfile: { worldMode: 'sandbox', capabilityScope: 'full-hospital' },
    pendingRestart: false, safeMode: false, bootedModuleHostModules: ['outpatient', 'billing', 'pharmacy', 'clinical-proposal', 'longitudinal-care', 'case-simulation'],
  }
  expect(() => checkProfile(active)).not.toThrow()
  for (const override of [{ desiredProfile: { ...active.desiredProfile, worldMode: 'live' } },
    { desiredProfile: { ...active.desiredProfile, capabilityScope: 'specialist-lite' } },
    { pendingRestart: true }, { safeMode: true }, { bootedModuleHostModules: ['outpatient'] }]) {
    expect(() => checkProfile({ ...active, ...override })).toThrow()
  }
})

it('支付分支仅允许明确的合成规则，逐岗模式不接受自动收款规则', () => {
  expect(journeyOptions(['--payment=ambiguous']).payment).toBe('ambiguous')
  expect(journeyOptions(['--payment=decline']).payment).toBe('decline')
  expect(() => journeyOptions(['--manual', '--payment=decline'])).toThrow()
  expect(() => journeyOptions(['--payment=other'])).toThrow()
})

it('只从本患者本次门诊已提交的医技批次原回执取得申请，拒绝身份冲突与缺失回执', () => {
  const visit = { outpatientCaseId: 'visit', patientId: 'patient' }
  const changeset = { subjectKind: 'outpatient', subjectId: 'visit', patientId: 'patient' } as const
  const group = {
    groupKind: 'investigation-batch', status: 'committed', investigationKind: 'laboratory',
    receipt: { data: { requests: [{ id: 'test-1' }, { id: 'test-2' }] } },
  } as const
  const signed = { changeset, groups: [group] }
  expect(signedOrders(signed, visit).map(item => item.id)).toEqual(['test-1', 'test-2'])
  expect(signedOrders(signed, { ...visit, outpatientCaseId: 'other' })).toEqual([])
  expect(signedOrders({ changeset, groups: [{ ...group, status: 'ambiguous' }] }, visit)).toEqual([])
  expect(signedOrders({ changeset, groups: [{ ...group, investigationKind: null }] }, visit)).toEqual([])
  expect(() => signedOrders(signed, { ...visit, patientId: 'other' })).toThrow()
  expect(() => signedOrders({ changeset, groups: [{ ...group, receipt: null }] }, visit)).toThrow()
})
