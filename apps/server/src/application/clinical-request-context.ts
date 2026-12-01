import type { ClinMeshDatabase } from '../infrastructure/sqlite/database.ts'
import {
  DiagnosticsRepository,
  assertInpatientRequestScopeFromPort,
  inpatientRequestOwnerFromPort,
  recordInpatientInvestigationChargeFromPorts,
} from '../modules/diagnostics/index.ts'
import type { ActorContext, CommandTransaction } from './command-executor.ts'
import {
  createDiagnosticsBillingAdapter,
  createDiagnosticsContextAdapter,
} from './diagnostics-context-adapter.ts'
import type { InpatientEffects } from './inpatient-billing.ts'

export function inpatientRequestOwner(database: ClinMeshDatabase, context: ActorContext, caseId: string) {
  return inpatientRequestOwnerFromPort(createDiagnosticsContextAdapter(database), context, caseId)
}

export function assertInpatientRequestScope(
  database: ClinMeshDatabase,
  context: ActorContext,
  caseId: string,
  roles: readonly string[] = ['inpatient-doctor', 'ward-nurse'],
) {
  return assertInpatientRequestScopeFromPort(createDiagnosticsContextAdapter(database), context, caseId, roles)
}

export function assertOutpatientOrderPrerequisites(
  database: ClinMeshDatabase,
  context: ActorContext,
  caseId: string,
): void {
  createDiagnosticsContextAdapter(database).assertOutpatientOrderPrerequisites(context, caseId)
}

export function recordInpatientInvestigationCharge(
  database: ClinMeshDatabase,
  transaction: CommandTransaction,
  context: ActorContext,
  requestId: string,
  now: string,
): InpatientEffects {
  return recordInpatientInvestigationChargeFromPorts(
    new DiagnosticsRepository(database),
    createDiagnosticsContextAdapter(database),
    createDiagnosticsBillingAdapter(database, transaction.fhir),
    transaction,
    context,
    requestId,
    now,
  )
}
