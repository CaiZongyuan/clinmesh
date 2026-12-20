import { createHash } from 'node:crypto'
import { packBindingPlanInventorySchema, type PackBindingPlanImpact } from '@clinmesh/contracts/patient-pack-binding'
import type { RepositoryContext } from '../../../kernel/index.ts'
import type { PackBindingPlanImpactPort } from '../ports.ts'

export function readPackBindingPlanImpact(
  provider: PackBindingPlanImpactPort | undefined,
  context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
  query: { readonly patientId: string; readonly packId: string },
): PackBindingPlanImpact {
  if (provider === undefined) return { status: 'unavailable', reason: '计划影响端口未接入' }
  try {
    const inventory = packBindingPlanInventorySchema.parse(provider.listCompletePlans(context, query))
    if (inventory.status === 'unavailable') return inventory
    const plans = [...inventory.plans].sort((a, b) => a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0)
    if (new Set(plans.map(plan => plan.planId)).size !== plans.length
      || plans.some(plan => plan.planId !== plan.responsibility.subjectId)) {
      return { status: 'unavailable', reason: '计划集合重复或责任主体不匹配' }
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({
      workspaceId: context.workspaceId, epoch: context.epoch, patientId: query.patientId, packId: query.packId,
      status: inventory.status, plans,
    })).digest('hex')
    return inventory.status === 'not-installed' ? { status: 'not-installed', plans: [], fingerprint } : { status: 'complete', plans, fingerprint }
  } catch {
    return { status: 'unavailable', reason: '计划影响查询或合同校验失败' }
  }
}
