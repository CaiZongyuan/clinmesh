import type {
  ExportTrajectoryRequest,
  StagedDraftEditDiffInput,
  StagedDraftEditDiffRecord,
  TrajectoryDetail,
  TrajectoryListResponse,
  TrajectoryRuntimeMetrics,
} from '@clinmesh/contracts/clinical-trajectory'
import type {
  ExportPatientRecordRequest,
  PatientRecordListResponse,
  PatientRecordSnapshotDetail,
} from '@clinmesh/contracts/patient-record'
import { createPortToken } from '../../kernel/index.ts'

export interface ClinicalDataActorContext {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly practitionerId?: string | undefined
  readonly practitionerRoleId?: string | undefined
}

export interface ClinicalScopeRef {
  readonly workspaceId: string
  readonly epoch: string
}

export interface ClinicalScopeOwnershipResult {
  readonly patientExists: boolean
  readonly encounterExists: boolean
  readonly encounterPatientId?: string | undefined
}

export interface ClinicalPatientScopeRecord {
  readonly patientId: string
  readonly encounterIds: readonly string[]
  readonly caseIds: readonly string[]
  readonly scenarioRunIds: readonly string[]
  readonly admissionIds: readonly string[]
}

export interface ClinicalFhirResourceRecord {
  readonly resourceType: string
  readonly resourceId: string
  readonly versionId: number
  readonly lastUpdated: string
  readonly content: Record<string, unknown>
}

export interface ClinicalConsultationTurnRecord {
  readonly turnId: string
  readonly caseId: string
  readonly encounterId?: string | undefined
  readonly patientId?: string | undefined
  readonly sequence: number
  readonly speaker: 'doctor' | 'patient'
  readonly kind: 'text' | 'report-card'
  readonly source: string
  readonly messageText: string
  readonly reportReference?: string | undefined
  readonly actorId?: string | undefined
  readonly recordedAt: string
}

export interface ClinicalMediaStudyRefRecord {
  readonly mediaId: string
  readonly studyId: string
  readonly requestId: string
  readonly caseId: string
  readonly encounterId?: string | undefined
  readonly patientId?: string | undefined
  readonly modality: string
  readonly examCode: string
  readonly sha256: string
  readonly byteLength: number
  readonly performedAt: string
}

export interface ClinicalActionTraceRecord {
  readonly scenarioRunId: string
  readonly traceId: string
  readonly sequence: number
  readonly actorId: string
  readonly operation: string
  readonly outcome: string
  readonly effect: Record<string, unknown>
  readonly virtualTimestamp: string
  readonly requestId?: string | undefined
}

export interface ClinicalAuditEventRecord {
  readonly auditId: string
  readonly sequence: number
  readonly realTimestamp: string
  readonly actorId: string
  readonly practitionerId?: string | undefined
  readonly practitionerRoleId?: string | undefined
  readonly roleCode: string
  readonly scenarioRunId: string
  readonly operation: string
  readonly outcome: string
  readonly requestHash: string
}

export interface ClinicalModelUsageRecord {
  readonly attemptId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly caseId?: string | undefined
  readonly feature: string
  readonly provider: string
  readonly requestedModel: string
  readonly actualModel?: string | undefined
  readonly status: string
  readonly startedAt: string
  readonly promptTokens?: number | undefined
  readonly completionTokens?: number | undefined
  readonly latencyMs?: number | undefined
  readonly ttftMs?: number | undefined
}

export interface ClinicalAgentToolCallRecord {
  readonly sessionId: string
  readonly callId: string
  readonly contextId?: string | undefined
  readonly scenarioRunId?: string | undefined
  readonly operationId: string
  readonly requestId?: string | undefined
  readonly auditId?: string | undefined
  readonly traceId?: string | undefined
  readonly proposalId?: string | undefined
  readonly status: string
  readonly actorId?: string | undefined
  readonly roleCode?: string | undefined
  readonly startedAt: string
  readonly completedAt?: string | undefined
  readonly result?: Record<string, unknown> | undefined
}

export interface ClinicalAgentProposalRecord {
  readonly proposalId: string
  readonly contextId?: string | undefined
  readonly sessionId: string
  readonly callId: string
  readonly operationId: string
  readonly planHash: string
  readonly proposal: Record<string, unknown>
  readonly status: string
  readonly actorId?: string | undefined
  readonly createdAt: string
}

export interface ClinicalAgentApprovalRecord {
  readonly decisionId: string
  readonly proposalId: string
  readonly sessionId?: string | undefined
  readonly callId?: string | undefined
  readonly humanActorId: string
  readonly decision: 'approved' | 'rejected'
  readonly commandRequestId?: string | undefined
  readonly reason?: string | undefined
  readonly decidedAt: string
}

export interface ClinicalPiSessionEntryRecord {
  readonly sessionId: string
  readonly entryId: string
  readonly kind: 'communication' | 'tool-call' | 'tool-result' | 'proposal' | 'approval'
  readonly timestamp: string
  readonly actorType: 'human' | 'agent' | 'system'
  readonly actorId: string
  readonly roleCode?: string | undefined
  readonly encounterId?: string | undefined
  readonly patientId?: string | undefined
  readonly callId?: string | undefined
  readonly toolName?: string | undefined
  readonly summary?: string | undefined
  readonly payload?: Record<string, unknown> | undefined
  readonly runtime?: TrajectoryRuntimeMetrics | undefined
}

export interface ClinicalPiSessionReadResult {
  readonly entries: readonly ClinicalPiSessionEntryRecord[]
  readonly cotBlocksStripped: number
}

/**
 * Strictly read-only cross-module projection port implemented in
 * `apps/server/src/composition/clinical-data-adapter.ts`.
 * Never writes SQLite, never accesses `scenario_hidden_fact`, `synthetic_case_truth`,
 * `imaging_case_binding`, `pathology_case_binding`, or raw pixel files.
 */
export interface ClinicalDataReadPort {
  verifyClinicalScopeOwnership(
    scope: ClinicalScopeRef,
    filter: {
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
    },
  ): ClinicalScopeOwnershipResult
  resolvePatientScope(
    scope: ClinicalScopeRef,
    patientId: string,
    encounterId?: string,
  ): ClinicalPatientScopeRecord | undefined
  resolveRunIdForScope(
    scope: ClinicalScopeRef,
    filter: {
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): string | undefined
  readPatientFhirResources(
    scope: ClinicalScopeRef,
    patientId: string,
    encounterId?: string,
  ): readonly ClinicalFhirResourceRecord[]
  readConsultationTurns(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly sessionId?: string | undefined
      readonly caseIds?: readonly string[] | undefined
    },
  ): readonly ClinicalConsultationTurnRecord[]
  readMediaStudyRefs(
    scope: ClinicalScopeRef,
    filter: {
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly caseIds?: readonly string[] | undefined
    },
  ): readonly ClinicalMediaStudyRefRecord[]
  readActionTraces(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): readonly ClinicalActionTraceRecord[]
  readAuditEvents(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly scenarioRunIds?: readonly string[] | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): readonly ClinicalAuditEventRecord[]
  readAgentToolCalls(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly sessionId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): readonly ClinicalAgentToolCallRecord[]
  readAgentProposals(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly sessionId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): readonly ClinicalAgentProposalRecord[]
  readAgentApprovals(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly sessionId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): readonly ClinicalAgentApprovalRecord[]
  readModelUsageAttempts(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly caseIds?: readonly string[] | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): readonly ClinicalModelUsageRecord[]
  readPiSessionEntries(
    scope: ClinicalScopeRef,
    filter: {
      readonly runId?: string | undefined
      readonly sessionId?: string | undefined
      readonly encounterId?: string | undefined
      readonly patientId?: string | undefined
    },
  ): ClinicalPiSessionReadResult
}

export interface ClinicalDataPort {
  recordStagedDraftEditDiff(
    actor: ClinicalDataActorContext,
    input: StagedDraftEditDiffInput,
  ): StagedDraftEditDiffRecord
  listPatientRecords(
    actor: ClinicalDataActorContext,
    filter?: {
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly sourceEpoch?: string | undefined
    },
  ): PatientRecordListResponse
  exportPatientRecord(
    actor: ClinicalDataActorContext,
    input: ExportPatientRecordRequest,
  ): Promise<PatientRecordSnapshotDetail>
  inspectPatientRecord(
    actor: ClinicalDataActorContext,
    exportId: string,
  ): Promise<PatientRecordSnapshotDetail>
  listTrajectories(
    actor: ClinicalDataActorContext,
    filter?: {
      readonly runId?: string | undefined
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly sourceEpoch?: string | undefined
    },
  ): TrajectoryListResponse
  exportTrajectory(
    actor: ClinicalDataActorContext,
    input: ExportTrajectoryRequest,
  ): Promise<TrajectoryDetail>
  inspectTrajectory(
    actor: ClinicalDataActorContext,
    exportId: string,
  ): Promise<TrajectoryDetail>
}

export const CLINICAL_DATA_PORT = createPortToken<ClinicalDataPort>('clinical-data.service', {
  owner: 'clinical-data',
  description: 'Patient Record Snapshot v1 and lightweight Collaboration Trajectory v1 projector',
})
