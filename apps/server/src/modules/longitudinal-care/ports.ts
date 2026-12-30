import { createPortToken, type ActorContext, type CommandResponse } from '../../kernel/index.ts'
import type { closureChangesetSchema, closureCommandSchema, closureDraftSchema, closureResultSchema } from '@clinmesh/contracts/longitudinal-care'
import type { z } from 'zod'
import type { PlanCandidate, PlanDraft, PlanSource } from '@clinmesh/contracts/care-plan'
import type { CareWorkItem, WorkItemPatientReplyInput, WorkItemTriageResult } from '@clinmesh/contracts/care-work-item'
import type { CommandEffect } from '../../kernel/index.ts'

export interface LongitudinalScopeLookupPort {
  findClosurePatientId(scope: { workspaceId: string; epoch: string }, closureId: string): string | undefined
  findWorkItemPatientId(scope: { workspaceId: string; epoch: string }, workItemId: string): string | undefined
  findWorkItemSubject(scope: { workspaceId: string; epoch: string }, workItemId: string): {
    readonly subjectKind: 'care-plan' | 'diagnostic-closure' | 'patient'
    readonly subjectId: string
    readonly patientId: string
  } | undefined
  findWorkItemIdByOutreachAttempt(scope: { workspaceId: string; epoch: string }, attemptId: string): string | undefined
}

export const LONGITUDINAL_SCOPE_LOOKUP_PORT = createPortToken<LongitudinalScopeLookupPort>('longitudinal-care.scope-lookup', {
  owner: 'longitudinal-care',
  description: '只读解析随访工作项所属患者，用于智能体会话患者作用域校验',
})

export interface CareWorkItemPort {
  assertAutomaticOutreachEligible(
    scope: { workspaceId: string; epoch: string; scenarioRunId?: string },
    workItemId: string,
  ): {
    readonly mode: 'manual-pending-contact' | 'external-port'
    readonly canAutoDispatch: boolean
    readonly workItem: CareWorkItem
  }
  recordPatientReplyInTransaction(
    actor: ActorContext,
    input: WorkItemPatientReplyInput,
  ): {
    readonly workItem: CareWorkItem
    readonly reportedFactIds: readonly string[]
    readonly triageResult: WorkItemTriageResult
  }
  recordPatientReply(
    scope: { workspaceId: string; epoch: string; scenarioRunId?: string },
    input: WorkItemPatientReplyInput,
    idempotencyKey: string,
  ): {
    readonly workItem: CareWorkItem
    readonly reportedFactIds: readonly string[]
    readonly triageResult: WorkItemTriageResult
  }
}

export const CARE_WORK_ITEM_PORT = createPortToken<CareWorkItemPort>('longitudinal-care.work-items', {
  owner: 'longitudinal-care',
  description: '随访工作项自动触达安全复核与受控事务患者回复分档端口',
})

export interface PlanActions {
  candidates(actor: ActorContext, source: PlanSource, patientId: string): PlanCandidate[]
  authorize(actor: ActorContext, source: PlanSource, patientId: string): void
  validate(actor: ActorContext, source: PlanSource, draft: PlanDraft): Record<string, string>
  apply(actor: ActorContext, source: PlanSource, draft: PlanDraft): { planIds: string[]; effects: CommandEffect[] }
}
export const PLAN_ACTION_PORT = createPortToken<PlanActions>('longitudinal-care.plan-actions', {
  owner: 'longitudinal-care', description: '在签批事务中逐项重验来源、锁版并生效计划',
})

export interface ClosureChangesets {
  hasPlanDraft(actor: ActorContext): boolean
  open(actor: ActorContext, id: string, patient: string): void
  read(actor: ActorContext, id: string): z.infer<typeof closureChangesetSchema> | undefined
  stage(actor: ActorContext, id: string, input: z.infer<typeof closureCommandSchema>, key: string): z.infer<typeof closureChangesetSchema>
  close(actor: ActorContext, id: string, cancelled: boolean): void
  closeCarePlan(actor: ActorContext, planId: string, cancelled: boolean): void
  attachReceipt(actor: ActorContext, changesetId: string, key: string, receipt: { auditId: string; requestId: string }): void
}
export interface ClosureActionPort {
  execute(actor: ActorContext, closureId: string, input: z.infer<typeof closureCommandSchema>, idempotencyKey: string): CommandResponse<z.infer<typeof closureResultSchema>>
  connect(store: ClosureChangesets): () => void
  canPropose(actor: ActorContext, id: string, draft: z.infer<typeof closureDraftSchema>): boolean
}
export const CLOSURE_ACTION_PORT = createPortToken<ClosureActionPort>('longitudinal-care.actions', { owner: 'longitudinal-care', description: '同事务闭环待签批变更参与者' })

export type ClosureQuery = { patientId?: string | undefined; closureId?: never } | { closureId: string; patientId?: never }

export const CLOSURE_RESOLUTION_PORT = createPortToken<{
  assertResolvable(actor: ActorContext, input: { closureId: string; resolution: string; resolutionNote?: string }): void
}>('longitudinal-care.closure-resolution', {
  owner: 'longitudinal-care', description: '按当前闭环全部报告版本与处置依据校验结束资格',
})

export class ReviewError extends Error {
  readonly code: 'ROLE_NOT_ALLOWED' | 'WORKFLOW_CONFLICT'
  constructor(readonly status: 403 | 409) {
    super(status === 403 ? '无权复核该闭环' : '报告版本或复核依据已失效，请重新读取')
    this.code = status === 403 ? 'ROLE_NOT_ALLOWED' : 'WORKFLOW_CONFLICT'
  }
}

export const CLOSURE_ITEMS_PORT = createPortToken<{
  list(actor: ActorContext): Array<{ kind: 'closure-review'; practitionerRoleId: string; target: { reference: string; revision: number } }>
  canAct(actor: ActorContext, item: { target: { reference: string; revision: number } }): boolean
}>('longitudinal-care.review-items', {
  owner: 'longitudinal-care', description: '当前医生待本人核对的报告版本',
})

export const CLOSURE_REVIEW_PORT = createPortToken<{
  requireReviewed(actor: ActorContext, input: {
    closureId: string; patientId: string; reports: readonly { reportId: string; reportVersion: number }[]
  }): {
    pendingRequestIds: string[]
    reviews: Array<{ reportId: string; reportVersion: number; reviewedByRoleId: string; reviewedAt: string }>
  }
}>('longitudinal-care.review-evidence', {
  owner: 'longitudinal-care', description: '在调用方事务内核对签批医生本人逐版复核依据及待回项目',
})
