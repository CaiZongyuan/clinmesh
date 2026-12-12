import { expect, it } from 'vitest'
import { readPackBindingPlanImpact } from '../src/modules/clinical-evidence/application/pack-binding-plan-impact.ts'
import type { PackBindingPlanImpactPort } from '../src/modules/clinical-evidence/ports.ts'

const scope = { workspaceId: 'synthetic-workspace', epoch: 'synthetic-epoch' }
const query = { patientId: 'synthetic-patient', packId: 'coronary-cad' }
const plan = { planId: 'synthetic-plan', status: 'active' as const, version: '1', packVersion: '1.0.0', responsibility: { subjectKind: 'care-plan' as const, subjectId: 'synthetic-plan', organizationId: 'synthetic-department' } }
it('计划端口缺失或查询不可用不等于无计划；显式未安装与完整空集合均带可核验且隔离范围的指纹', () => {
  expect(readPackBindingPlanImpact(undefined, scope, query)).toEqual({ status: 'unavailable', reason: '计划影响端口未接入' })
  const unavailable: PackBindingPlanImpactPort = { listCompletePlans: () => ({ status: 'unavailable', reason: '上游查询失败' }), assertPlanWrite: () => undefined }
  expect(readPackBindingPlanImpact(unavailable, scope, query)).toEqual({ status: 'unavailable', reason: '上游查询失败' })
  const absent: PackBindingPlanImpactPort = { ...unavailable, listCompletePlans: () => ({ status: 'not-installed', plans: [] }) }
  const empty: PackBindingPlanImpactPort = { ...unavailable, listCompletePlans: () => ({ status: 'complete', plans: [] }) }
  const a = readPackBindingPlanImpact(absent, scope, query)
  const b = readPackBindingPlanImpact(empty, scope, query)
  expect(a).toMatchObject({ status: 'not-installed', plans: [], fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) })
  expect(b).toMatchObject({ status: 'complete', plans: [], fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) })
  expect(a).not.toEqual(b)
  expect(readPackBindingPlanImpact(absent, { ...scope, epoch: 'other' }, query)).not.toEqual(a)
})
it('完整集合顺序不影响指纹，计划版本、包版本、责任范围、患者及集合变化均改变指纹；重复或不完整数据拒绝作无影响结论', () => {
  const provider = (plans: typeof plan[]): PackBindingPlanImpactPort => ({ listCompletePlans: () => ({ status: 'complete', plans }), assertPlanWrite: () => undefined })
  const second = { ...plan, planId: 'second', responsibility: { ...plan.responsibility, subjectId: 'second' } }
  const baseline = readPackBindingPlanImpact(provider([plan, second]), scope, query)
  expect(readPackBindingPlanImpact(provider([second, plan]), scope, query)).toEqual(baseline)
  for (const plans of [[plan], [{ ...plan, version: '2' }, second], [{ ...plan, packVersion: '2.0.0' }, second], [{ ...plan, responsibility: { ...plan.responsibility, organizationId: 'other' } }, second]]) {
    expect(readPackBindingPlanImpact(provider(plans), scope, query)).not.toEqual(baseline)
  }
  expect(readPackBindingPlanImpact(provider([plan, second]), scope, { ...query, patientId: 'other' })).not.toEqual(baseline)
  expect(readPackBindingPlanImpact(provider([plan, plan]), scope, query)).toMatchObject({ status: 'unavailable' })
  const malformed: PackBindingPlanImpactPort = { ...provider([]), listCompletePlans: () => ({ status: 'complete', plans: [], hasMore: true }) }
  expect(readPackBindingPlanImpact(malformed, scope, query)).toMatchObject({ status: 'unavailable' })
  const failed: PackBindingPlanImpactPort = { ...provider([]), listCompletePlans: () => { throw new Error('synthetic query failure') } }
  expect(readPackBindingPlanImpact(failed, scope, query)).toMatchObject({ status: 'unavailable' })
})
