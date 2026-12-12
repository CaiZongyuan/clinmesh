import { agentActionProposalSchema, type AgentActionProposal } from '@clinmesh/contracts/agent-actions'

export function pendingInpatientAction({ admissionId, ...fields }: {
  admissionId: string
} & Pick<AgentActionProposal, 'patientId' | 'proposalId' | 'allowedRoles' | 'executionIdempotencyKey'>) {
  return agentActionProposalSchema.parse({
    ...fields, operationId: 'inpatient.drg.review.todo.act', commandOperation: 'inpatient.drg.review.todo.act',
    operationSummary: '复查术后待办', ownerModule: 'drg-cn', approvalMode: 'batch',
    status: 'pending', subjectKind: 'inpatient', subjectId: admissionId,
    input: { admissionId, todoId: 'todo-1', action: 'recheck' }, expectedVersions: {},
    proposedByActorId: 'agent-1', delegatedPractitionerRoleId: 'role-doctor', agentGrantId: 'grant-1', delegatingActorId: null,
    delegatedSessionId: null, rationale: '核对最新资料', decidedByActorId: null, decidedByPractitionerRoleId: null,
    decidedAt: null, decisionNote: null, executionActorId: null, receipt: null,
    error: null, createdAt: '2026-08-24T01:00:00Z', updatedAt: '2026-08-24T01:00:00Z',
  })
}
