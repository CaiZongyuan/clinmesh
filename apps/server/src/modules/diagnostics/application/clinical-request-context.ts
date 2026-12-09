import { z } from 'zod'
import type { ActorContext, CommandEffect, CommandTransaction } from '../../../kernel/index.ts'
import {
  frozenCatalogCoverageSchema,
  type BillingInvestigationPort,
} from '../../billing/ports.ts'
import type { DiagnosticsRepository } from '../infra/diagnostics-repository.ts'
import type { DiagnosticsContextPort, DiagnosticsInpatientAdmissionOwner } from '../ports.ts'
import { createDiagnosticsWorkflowError } from './diagnostics-events.ts'

export function inpatientRequestOwnerFromPort(
  contextPort: DiagnosticsContextPort,
  context: ActorContext,
  caseId: string,
): DiagnosticsInpatientAdmissionOwner | undefined {
  return contextPort.readInpatientAdmissionOwner(context, caseId)
}

export function assertInpatientRequestScopeFromPort(
  contextPort: DiagnosticsContextPort,
  context: ActorContext,
  caseId: string,
  roles: readonly string[] = ['inpatient-doctor', 'ward-nurse'],
  mode: 'read' | 'write' = 'write',
): DiagnosticsInpatientAdmissionOwner | undefined {
  const admission = inpatientRequestOwnerFromPort(contextPort, context, caseId)
  if (admission === undefined) return undefined
  if (!roles.includes(context.roleCode)) {
    throw createDiagnosticsWorkflowError(contextPort, 'ROLE_NOT_ALLOWED', '当前科室或病区不负责本次住院检查')
  }
  if (contextPort.assertInpatientSubjectAccess !== undefined) {
    contextPort.assertInpatientSubjectAccess(context, admission.admission_id, mode)
    return admission
  }
  if (
    context.organizationId !== admission.organization_id
    || context.locationId !== admission.ward_id
  ) {
    throw createDiagnosticsWorkflowError(contextPort, 'ROLE_NOT_ALLOWED', '当前科室或病区不负责本次住院检查')
  }
  return admission
}

/** LIS/RIS 报告事务的费用适配；修订不经过首次完成入口。 */
export function recordInpatientInvestigationChargeFromPorts(
  repository: DiagnosticsRepository,
  contextPort: DiagnosticsContextPort,
  billing: BillingInvestigationPort,
  transaction: CommandTransaction,
  context: ActorContext,
  requestId: string,
  now: string,
): CommandEffect[] {
  const basis = repository.findInpatientInvestigationChargeBasis(context, requestId)
  const effects: CommandEffect[] = []
  if (basis === undefined) return effects
  const admission = contextPort.readInpatientAdmissionOwner(context, basis.admission_id)
  if (
    admission === undefined
    || admission.financial_status !== 'open'
    || !['admitted', 'discharge-pending'].includes(admission.status)
  ) {
    throw createDiagnosticsWorkflowError(contextPort, 'WORKFLOW_CONFLICT', '住院已出区或结算，不能追加检查费用')
  }
  const definition = z.object({
    display: z.string().min(1),
    trigger: z.literal('execution-completed'),
    priceFen: z.number().int().nonnegative().safe(),
    insuranceCoverage: frozenCatalogCoverageSchema.optional(),
  }).parse(JSON.parse(basis.charge_definition_json))
  if (definition.priceFen !== basis.price_fen) {
    throw createDiagnosticsWorkflowError(contextPort, 'WORKFLOW_CONFLICT', '住院检查冻结价目不一致')
  }
  billing.recordInpatientInvestigationCharge(
    transaction,
    context,
    {
      admissionId: basis.admission_id,
      organizationId: admission.organization_id,
      kind: basis.request_kind,
      sourceId: requestId,
      serviceDate: new Date(Date.parse(now) + 8 * 3_600_000).toISOString().slice(0, 10),
      amountFen: basis.price_fen,
      virtualTime: now,
      label: definition.display,
      ...(definition.insuranceCoverage === undefined
        ? {}
        : { coverageJson: JSON.stringify(definition.insuranceCoverage) }),
    },
    effects,
  )
  return effects
}
