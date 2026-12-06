import {
  buildDefaultDataUsagePolicy,
  type DataNature,
} from '@clinmesh/contracts/data-policy'
import {
  clinMeshAssetManifestSchema,
  type AssetVersionRef,
  type DataClassification,
  type DeidentificationAttestation,
} from '@clinmesh/contracts/data-foundation'
import {
  COLLABORATION_TRAJECTORY_SCHEMA_VERSION,
  collaborationTrajectoryManifestSchema,
  trajectoryEventSchema,
  type CollaborationTrajectoryManifest,
  type ExportTrajectoryRequest,
  type StagedDraftEditDiffRecord,
  type TrajectoryCounts,
  type TrajectoryEvent,
  type TrajectoryEventKind,
  type TrajectoryPayloadFile,
  type TrajectoryRedactionReport,
  type TrajectoryRuntimeMetrics,
} from '@clinmesh/contracts/clinical-trajectory'
import type { ClinicalSnapshotFileFormat } from '@clinmesh/contracts/patient-record'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { BlobStorePort } from '@clinmesh/data-foundation/storage'
import { ClinicalDataError } from '../domain/errors.ts'
import {
  canonicalHash,
  canonicalJsonStringify,
  createEmptyDirectIdentifierCorpus,
  createEmptyRedactionStats,
  deidentifyClinicalRecord,
  deidentifyText,
  extractDirectIdentifiersFromFhirPatient,
  mergeDirectIdentifierCorpora,
  mergeRedactionStats,
  sanitizeAssetIdSegment,
  scrubClinicalPayload,
  type DirectIdentifierCorpus,
} from '../domain/redaction.ts'
import { writeTrajectoryEventsParquetBytes } from '../infra/parquet-writer.ts'
import type {
  ClinicalDataActorContext,
  ClinicalDataReadPort,
  ClinicalModelUsageRecord,
} from '../ports.ts'

const KIND_TIE_BREAK_ORDER: Readonly<Record<TrajectoryEventKind, number>> = {
  communication: 10,
  'tool-call': 20,
  'tool-result': 30,
  proposal: 40,
  'draft-edit': 50,
  approval: 60,
  command: 70,
  'state-change': 80,
  'report-ack': 85,
  evaluation: 90,
}

interface UnsequencedTrajectoryEvent {
  readonly eventId: string
  readonly runId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly patientId?: string | undefined
  readonly episodeId?: string | undefined
  readonly encounterId?: string | undefined
  readonly kind: TrajectoryEventKind
  readonly occurredAt: string
  readonly recordedAt: string
  readonly actor: {
    readonly type: 'human' | 'agent' | 'patient' | 'system'
    readonly id: string
    readonly roleCode?: string | undefined
    readonly label?: string | undefined
  }
  readonly initiatorRef?: string | undefined
  readonly executorRef?: string | undefined
  readonly approverRef?: string | undefined
  readonly inputRefs: readonly string[]
  readonly outputRefs: readonly string[]
  readonly parentEventId?: string | undefined
  readonly correlationId?: string | undefined
  readonly summary?: string | undefined
  readonly payload?: Record<string, unknown> | undefined
  readonly runtime?: TrajectoryRuntimeMetrics | undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeIsoTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw !== 'string') return fallbackIso
  const trimmed = raw.trim()
  if (trimmed.length === 0) return fallbackIso
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T00:00:00.000Z`
  }
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed)) return fallbackIso
  return new Date(parsed).toISOString()
}

function classifyActionTraceKind(operation: string): TrajectoryEventKind {
  const lower = operation.toLowerCase()
  if (lower.includes('acknowledge') || lower.includes('report.ack')) return 'report-ack'
  if (lower.includes('evaluate') || lower.includes('score')) return 'evaluation'
  return 'command'
}

function extractEffectRefs(effect: Record<string, unknown>): string[] {
  const refs: string[] = []
  const collectRef = (value: unknown): void => {
    if (typeof value === 'string' && value.includes('/') && value.length <= 256) {
      refs.push(value)
    } else if (Array.isArray(value)) {
      for (const item of value) collectRef(item)
    } else if (isPlainObject(value)) {
      if (typeof value.reference === 'string') refs.push(value.reference)
      if (typeof value.resourceRef === 'string') refs.push(value.resourceRef)
      if (Array.isArray(value.effects)) collectRef(value.effects)
    }
  }
  collectRef(effect)
  return [...new Set(refs)].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function toRuntimeMetrics(usage: ClinicalModelUsageRecord): TrajectoryRuntimeMetrics {
  return {
    ...(usage.actualModel !== undefined
      ? { modelVersion: usage.actualModel }
      : { modelVersion: usage.requestedModel }),
    provider: usage.provider,
    ...(usage.promptTokens !== undefined ? { promptTokens: usage.promptTokens } : {}),
    ...(usage.completionTokens !== undefined ? { completionTokens: usage.completionTokens } : {}),
    ...(usage.latencyMs !== undefined ? { latencyMs: usage.latencyMs } : {}),
    ...(usage.ttftMs !== undefined ? { ttftMs: usage.ttftMs } : {}),
  }
}

export interface ProjectedTrajectoryPackage {
  readonly assetId: string
  readonly assetVersion: string
  readonly blobKey: string
  readonly contentHash: string
  readonly runId: string
  readonly manifest: CollaborationTrajectoryManifest
  readonly events: readonly TrajectoryEvent[]
}

export interface TrajectoryProjectorDeps {
  readonly readPort: ClinicalDataReadPort
  readonly blobStore: BlobStorePort
  readonly catalogStore?: DataCatalogStore | undefined
  readonly assertSnapshotSlotAvailable?: (
    assetId: string,
    assetVersion: string,
    workspaceId: string,
    contentHash: string,
  ) => void
  readonly listDraftEditDiffs: (filter: {
    readonly workspaceId: string
    readonly epoch: string
    readonly encounterId?: string | undefined
    readonly patientId?: string | undefined
    readonly sessionId?: string | undefined
  }) => readonly StagedDraftEditDiffRecord[]
  readonly now?: (() => Date) | undefined
}

export class TrajectoryProjector {
  readonly #readPort: ClinicalDataReadPort
  readonly #blobStore: BlobStorePort
  readonly #catalogStore: DataCatalogStore | undefined
  readonly #assertSnapshotSlotAvailable: TrajectoryProjectorDeps['assertSnapshotSlotAvailable']
  readonly #listDraftEditDiffs: TrajectoryProjectorDeps['listDraftEditDiffs']
  readonly #now: () => Date

  constructor(deps: TrajectoryProjectorDeps) {
    this.#readPort = deps.readPort
    this.#blobStore = deps.blobStore
    this.#catalogStore = deps.catalogStore
    this.#assertSnapshotSlotAvailable = deps.assertSnapshotSlotAvailable
    this.#listDraftEditDiffs = deps.listDraftEditDiffs
    this.#now = deps.now ?? (() => new Date())
  }

  async projectAndPublish(
    actor: ClinicalDataActorContext,
    input: ExportTrajectoryRequest,
    linkedPatientRecordRef?: AssetVersionRef,
  ): Promise<ProjectedTrajectoryPackage> {
    const sourceEpoch = input.epoch ?? actor.epoch
    const scope = { workspaceId: actor.workspaceId, epoch: sourceEpoch }
    const createdAt = this.#now().toISOString()

    const nature: DataNature = input.nature ?? 'simulated'
    const classification: DataClassification = input.classification ?? 'synthetic'
    const requiresDeidentification =
      classification === 'public-deidentified' || classification === 'controlled-deidentified'

    let deidentificationAttestation: DeidentificationAttestation | undefined
    if (requiresDeidentification || nature === 'observed') {
      if (!requiresDeidentification) {
        throw new ClinicalDataError(
          'DEIDENTIFICATION_ATTESTATION_REQUIRED',
          '导出 observed 协同轨迹必须指定 public-deidentified 或 controlled-deidentified 分类并提供去标识化声明。',
          400,
        )
      }
      if (input.deidentification === undefined || input.deidentification.noDirectIdentifiers !== true) {
        throw new ClinicalDataError(
          'DEIDENTIFICATION_ATTESTATION_REQUIRED',
          '去标识化分类导出必须由调用方显式提供 deidentification 且 noDirectIdentifiers 为 true。',
          400,
        )
      }
      deidentificationAttestation = {
        attestedBy: input.deidentification.attestedBy ?? actor.actorId,
        attestedAt: createdAt,
        method: input.deidentification.method,
        noDirectIdentifiers: true,
        ...(input.deidentification.notes !== undefined ? { notes: input.deidentification.notes } : {}),
      }
    }

    const usagePolicy = buildDefaultDataUsagePolicy({ classification, nature })

    const patientScope = input.patientId !== undefined
      ? this.#readPort.resolvePatientScope(scope, input.patientId, input.encounterId)
      : undefined

    const resolvedDbRunId = input.runId
      ?? (input.patientId === undefined
        ? this.#readPort.resolveRunIdForScope(scope, {
            encounterId: input.encounterId,
            patientId: input.patientId,
            sessionId: input.sessionId,
          })
        : (patientScope?.scenarioRunIds.length === 1
            ? patientScope.scenarioRunIds[0]
            : undefined))

    const resolvedRunId = resolvedDbRunId
      ?? patientScope?.scenarioRunIds[0]
      ?? (input.encounterId !== undefined ? `encounter-${input.encounterId}` : undefined)
      ?? (input.sessionId !== undefined ? `session-${input.sessionId}` : undefined)
      ?? `patient-${input.patientId ?? 'workspace'}`

    // Gather all authoritative read sources on demand using only real DB-resolved runId & entity scoping
    const consultationTurns = this.#readPort.readConsultationTurns(scope, {
      runId: resolvedDbRunId,
      patientId: input.patientId,
      encounterId: input.encounterId,
      sessionId: input.sessionId,
      caseIds: patientScope?.caseIds,
    })

    const piReadResult = this.#readPort.readPiSessionEntries(scope, {
      runId: resolvedDbRunId,
      sessionId: input.sessionId,
      encounterId: input.encounterId,
      patientId: input.patientId,
    })
    const piEntries = piReadResult.entries

    const toolCalls = this.#readPort.readAgentToolCalls(scope, {
      runId: resolvedDbRunId,
      sessionId: input.sessionId,
      encounterId: input.encounterId,
      patientId: input.patientId,
    })

    const proposals = this.#readPort.readAgentProposals(scope, {
      runId: resolvedDbRunId,
      sessionId: input.sessionId,
      encounterId: input.encounterId,
      patientId: input.patientId,
    })

    const approvals = this.#readPort.readAgentApprovals(scope, {
      runId: resolvedDbRunId,
      sessionId: input.sessionId,
      encounterId: input.encounterId,
      patientId: input.patientId,
    })

    const draftEdits = this.#listDraftEditDiffs({
      workspaceId: actor.workspaceId,
      epoch: sourceEpoch,
      encounterId: input.encounterId,
      patientId: input.patientId,
      sessionId: input.sessionId,
    })

    const actionTraces = this.#readPort.readActionTraces(scope, {
      runId: resolvedDbRunId,
      encounterId: input.encounterId,
      patientId: input.patientId,
      sessionId: input.sessionId,
    })

    const auditEvents = this.#readPort.readAuditEvents(scope, {
      runId: resolvedDbRunId,
      scenarioRunIds: patientScope?.scenarioRunIds,
      encounterId: input.encounterId,
      patientId: input.patientId,
      sessionId: input.sessionId,
    })

    const modelUsageAttempts = this.#readPort.readModelUsageAttempts(scope, {
      runId: resolvedDbRunId,
      caseIds: patientScope?.caseIds,
      encounterId: input.encounterId,
      patientId: input.patientId,
      sessionId: input.sessionId,
    })

    // Collect direct identifiers from involved Patient FHIR resources when de-identifying
    let directIdentifierCorpus: DirectIdentifierCorpus = createEmptyDirectIdentifierCorpus()
    if (requiresDeidentification) {
      const involvedPatientIds = new Set<string>()
      if (input.patientId !== undefined) involvedPatientIds.add(input.patientId)
      for (const turn of consultationTurns) {
        if (turn.patientId !== undefined) involvedPatientIds.add(turn.patientId)
      }
      for (const entry of piEntries) {
        if (entry.patientId !== undefined) involvedPatientIds.add(entry.patientId)
      }
      for (const diff of draftEdits) {
        if (diff.patientId !== undefined) involvedPatientIds.add(diff.patientId)
      }
      const corpora: DirectIdentifierCorpus[] = []
      for (const pid of involvedPatientIds) {
        const fhirResources = this.#readPort.readPatientFhirResources(scope, pid, input.encounterId)
        for (const res of fhirResources) {
          if (res.resourceType === 'Patient') {
            corpora.push(extractDirectIdentifiersFromFhirPatient(res.content))
          }
        }
      }
      directIdentifierCorpus = mergeDirectIdentifierCorpora(corpora)
    }

    const fallbackIso =
      consultationTurns[0]?.recordedAt
      ?? toolCalls[0]?.startedAt
      ?? proposals[0]?.createdAt
      ?? draftEdits[0]?.recordedAt
      ?? actionTraces[0]?.virtualTimestamp
      ?? '1970-01-01T00:00:00.000Z'

    const redactionStats = createEmptyRedactionStats()
    redactionStats.strippedCoTFieldCount += piReadResult.cotBlocksStripped
    const rawEvents: UnsequencedTrajectoryEvent[] = []

    // Causal tracking maps
    const toolCallEventIdByCallId = new Map<string, string>()
    const toolCallEventIdByRequestId = new Map<string, string>()
    const proposalEventIdByProposalId = new Map<string, string>()
    const proposalInitiatorByProposalId = new Map<string, string>()
    const proposalEventIdBySession = new Map<string, string>()
    const proposalEventIdByEncounter = new Map<string, string>()
    const draftEditEventIdByCommandId = new Map<string, string>()
    const draftEditEventIdBySession = new Map<string, string>()
    const draftEditEventIdByEncounter = new Map<string, string>()
    const draftEditActorByCommandId = new Map<string, string>()
    const draftEditInitiatorByCommandId = new Map<string, string>()
    const approvalEventIdByCommandRequestId = new Map<string, string>()
    const approvalEventIdByProposalId = new Map<string, string>()
    const approvalActorByCommandRequestId = new Map<string, string>()
    const approvalInitiatorByCommandRequestId = new Map<string, string>()
    const auditById = new Map(auditEvents.map(item => [item.auditId, item]))

    // Pick best matching model_usage_attempt metrics for agent events
    const sortedModelUsages = [...modelUsageAttempts].toSorted((a, b) =>
      a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0,
    )
    let usageCursor = 0
    const nextModelUsageRuntime = (): TrajectoryRuntimeMetrics | undefined => {
      if (sortedModelUsages.length === 0) return undefined
      const selected = sortedModelUsages[Math.min(usageCursor, sortedModelUsages.length - 1)]
      usageCursor += 1
      return selected !== undefined ? toRuntimeMetrics(selected) : undefined
    }

    // 1. Consultation Record -> communication events
    for (const turn of consultationTurns) {
      const occurredAt = normalizeIsoTimestamp(turn.recordedAt, fallbackIso)
      const actorType = turn.speaker === 'doctor' ? 'human' : 'patient'
      const actorId = turn.actorId ?? (turn.speaker === 'patient' ? `patient:${turn.patientId ?? input.patientId ?? 'unknown'}` : 'clinician')
      rawEvents.push({
        eventId: `comm:${turn.caseId}:${turn.turnId}`,
        runId: resolvedRunId,
        workspaceId: actor.workspaceId,
        epoch: sourceEpoch,
        patientId: turn.patientId ?? input.patientId,
        encounterId: turn.encounterId ?? input.encounterId,
        kind: 'communication',
        occurredAt,
        recordedAt: occurredAt,
        actor: {
          type: actorType,
          id: actorId,
        },
        initiatorRef: actorId,
        inputRefs: turn.reportReference !== undefined ? [turn.reportReference] : [],
        outputRefs: [`ConsultationTurn/${turn.turnId}`],
        correlationId: `case:${turn.caseId}`,
        summary: `${turn.speaker === 'doctor' ? '医生问诊' : '患者回复'}: ${turn.messageText.slice(0, 240)}`,
        payload: {
          caseId: turn.caseId,
          sequence: turn.sequence,
          speaker: turn.speaker,
          kind: turn.kind,
          source: turn.source,
          messageText: turn.messageText,
        },
      })
    }

    // 2. pi-durable session entries -> communication / tool-call / tool-result / proposal / approval
    for (const entry of piEntries) {
      const occurredAt = normalizeIsoTimestamp(entry.timestamp, fallbackIso)
      const eventId = `pi:${entry.sessionId}:${entry.entryId}`
      const parentEventId = entry.kind === 'tool-result' && entry.callId !== undefined
        ? toolCallEventIdByCallId.get(entry.callId)
        : undefined
      if (entry.kind === 'tool-call' && entry.callId !== undefined) {
        toolCallEventIdByCallId.set(entry.callId, eventId)
      }
      if (entry.kind === 'proposal') {
        proposalEventIdBySession.set(entry.sessionId, eventId)
        if (entry.encounterId !== undefined) proposalEventIdByEncounter.set(entry.encounterId, eventId)
      }
      const runtime = entry.runtime ?? (entry.actorType === 'agent' ? nextModelUsageRuntime() : undefined)
      rawEvents.push({
        eventId,
        runId: resolvedRunId,
        workspaceId: actor.workspaceId,
        epoch: sourceEpoch,
        patientId: entry.patientId ?? input.patientId,
        encounterId: entry.encounterId ?? input.encounterId,
        kind: entry.kind,
        occurredAt,
        recordedAt: occurredAt,
        actor: {
          type: entry.actorType,
          id: entry.actorId,
          ...(entry.roleCode !== undefined ? { roleCode: entry.roleCode } : {}),
        },
        initiatorRef: entry.actorType === 'agent' ? `agent-session:${entry.sessionId}` : entry.actorId,
        inputRefs: entry.callId !== undefined ? [`tool-call:${entry.callId}`] : [],
        outputRefs: entry.toolName !== undefined ? [`tool:${entry.toolName}`] : [],
        ...(parentEventId !== undefined ? { parentEventId } : {}),
        correlationId: `session:${entry.sessionId}`,
        ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
        ...(entry.payload !== undefined ? { payload: entry.payload } : {}),
        ...(runtime !== undefined ? { runtime } : {}),
      })
    }

    // 3. agent_tool_call -> tool-call + tool-result
    for (const call of toolCalls) {
      const startedAt = normalizeIsoTimestamp(call.startedAt, fallbackIso)
      const callEventId = `tool-call:${call.sessionId}:${call.callId}`
      const initiatorRef = `agent-session:${call.sessionId}`
      toolCallEventIdByCallId.set(call.callId, callEventId)
      if (call.requestId !== undefined) {
        toolCallEventIdByRequestId.set(call.requestId, callEventId)
      }

      const runtime = nextModelUsageRuntime()
      rawEvents.push({
        eventId: callEventId,
        runId: call.scenarioRunId ?? resolvedRunId,
        workspaceId: actor.workspaceId,
        epoch: sourceEpoch,
        patientId: input.patientId,
        encounterId: input.encounterId,
        kind: 'tool-call',
        occurredAt: startedAt,
        recordedAt: startedAt,
        actor: {
          type: 'agent',
          id: initiatorRef,
          ...(call.roleCode !== undefined ? { roleCode: call.roleCode } : {}),
        },
        initiatorRef,
        ...(call.actorId !== undefined ? { executorRef: call.actorId } : {}),
        inputRefs: call.contextId !== undefined ? [`context:${call.contextId}`] : [],
        outputRefs: [
          `operation:${call.operationId}`,
          ...(call.proposalId !== undefined ? [`proposal:${call.proposalId}`] : []),
        ],
        correlationId: call.requestId ?? `session:${call.sessionId}`,
        summary: `Agent tool call: ${call.operationId} (${call.status})`,
        payload: {
          sessionId: call.sessionId,
          callId: call.callId,
          operationId: call.operationId,
          status: call.status,
          ...(call.requestId !== undefined ? { requestId: call.requestId } : {}),
          ...(call.proposalId !== undefined ? { proposalId: call.proposalId } : {}),
        },
        ...(runtime !== undefined ? { runtime } : {}),
      })

      if (call.completedAt !== undefined || call.result !== undefined) {
        const completedAt = normalizeIsoTimestamp(call.completedAt ?? call.startedAt, fallbackIso)
        rawEvents.push({
          eventId: `tool-result:${call.sessionId}:${call.callId}`,
          runId: call.scenarioRunId ?? resolvedRunId,
          workspaceId: actor.workspaceId,
          epoch: sourceEpoch,
          patientId: input.patientId,
          encounterId: input.encounterId,
          kind: 'tool-result',
          occurredAt: completedAt,
          recordedAt: completedAt,
          actor: {
            type: 'system',
            id: 'clinmesh-tool-runtime',
          },
          initiatorRef,
          ...(call.actorId !== undefined ? { executorRef: call.actorId } : {}),
          inputRefs: [`tool-call:${call.callId}`],
          outputRefs: call.traceId !== undefined ? [`trace:${call.traceId}`] : [],
          parentEventId: callEventId,
          correlationId: call.requestId ?? `session:${call.sessionId}`,
          summary: `Tool result for ${call.operationId}: ${call.status}`,
          payload: {
            sessionId: call.sessionId,
            callId: call.callId,
            operationId: call.operationId,
            status: call.status,
            ...(call.result !== undefined ? { result: call.result } : {}),
          },
        })
      }
    }

    // 4. agent_proposal -> proposal
    for (const proposal of proposals) {
      const occurredAt = normalizeIsoTimestamp(proposal.createdAt, fallbackIso)
      const proposalEventId = `proposal:${proposal.proposalId}`
      const initiatorRef = `agent-session:${proposal.sessionId}`
      const parentToolCallId = toolCallEventIdByCallId.get(proposal.callId)

      proposalEventIdByProposalId.set(proposal.proposalId, proposalEventId)
      proposalInitiatorByProposalId.set(proposal.proposalId, initiatorRef)
      proposalEventIdBySession.set(proposal.sessionId, proposalEventId)
      if (input.encounterId !== undefined) {
        proposalEventIdByEncounter.set(input.encounterId, proposalEventId)
      }

      const runtime = nextModelUsageRuntime()
      rawEvents.push({
        eventId: proposalEventId,
        runId: resolvedRunId,
        workspaceId: actor.workspaceId,
        epoch: sourceEpoch,
        patientId: input.patientId,
        encounterId: input.encounterId,
        kind: 'proposal',
        occurredAt,
        recordedAt: occurredAt,
        actor: {
          type: 'agent',
          id: initiatorRef,
        },
        initiatorRef,
        inputRefs: [`tool-call:${proposal.callId}`],
        outputRefs: [`proposal:${proposal.proposalId}`, `operation:${proposal.operationId}`],
        ...(parentToolCallId !== undefined ? { parentEventId: parentToolCallId } : {}),
        correlationId: `session:${proposal.sessionId}`,
        summary: `Agent proposal ${proposal.proposalId} for ${proposal.operationId} (${proposal.status})`,
        payload: {
          proposalId: proposal.proposalId,
          sessionId: proposal.sessionId,
          callId: proposal.callId,
          operationId: proposal.operationId,
          planHash: proposal.planHash,
          status: proposal.status,
          proposal: proposal.proposal,
        },
        ...(runtime !== undefined ? { runtime } : {}),
      })
    }

    // 5. staged_draft_edit_diff -> draft-edit (high-signal human correction of Agent Staged Draft!)
    for (const diff of draftEdits) {
      const occurredAt = normalizeIsoTimestamp(diff.recordedAt, fallbackIso)
      const diffEventId = `draft-edit:${diff.id}`
      const parentProposalId =
        (diff.sessionId !== undefined ? proposalEventIdBySession.get(diff.sessionId) : undefined)
        ?? (diff.encounterId !== undefined ? proposalEventIdByEncounter.get(diff.encounterId) : undefined)
        ?? (input.encounterId !== undefined ? proposalEventIdByEncounter.get(input.encounterId) : undefined)
      const initiatorRef = diff.initiatorId
        ?? (diff.sessionId !== undefined ? `agent-session:${diff.sessionId}` : undefined)

      if (diff.commandId !== undefined) {
        draftEditEventIdByCommandId.set(diff.commandId, diffEventId)
        draftEditActorByCommandId.set(diff.commandId, diff.actorId)
        if (initiatorRef !== undefined) {
          draftEditInitiatorByCommandId.set(diff.commandId, initiatorRef)
        }
      }
      if (diff.sessionId !== undefined) {
        draftEditEventIdBySession.set(diff.sessionId, diffEventId)
      }
      if (diff.encounterId !== undefined) {
        draftEditEventIdByEncounter.set(diff.encounterId, diffEventId)
      }

      rawEvents.push({
        eventId: diffEventId,
        runId: resolvedRunId,
        workspaceId: actor.workspaceId,
        epoch: sourceEpoch,
        patientId: diff.patientId ?? input.patientId,
        encounterId: diff.encounterId ?? input.encounterId,
        kind: 'draft-edit',
        occurredAt,
        recordedAt: occurredAt,
        actor: {
          type: 'human',
          id: diff.actorId,
        },
        ...(initiatorRef !== undefined ? { initiatorRef } : {}),
        executorRef: diff.actorId,
        inputRefs: parentProposalId !== undefined ? [parentProposalId] : [],
        outputRefs: [`draft-edit:${diff.id}`, ...(diff.commandId !== undefined ? [`command:${diff.commandId}`] : [])],
        ...(parentProposalId !== undefined ? { parentEventId: parentProposalId } : {}),
        correlationId: diff.commandId ?? (diff.sessionId !== undefined ? `session:${diff.sessionId}` : `draft:${diff.id}`),
        summary: `Clinician edited ${diff.changedFieldCount}/${diff.totalProposedFields} field(s) in ${diff.targetKind} staged draft (ratio=${diff.editDiffRatio})`,
        payload: {
          diffId: diff.id,
          targetKind: diff.targetKind,
          fieldDiffs: diff.fieldDiffs,
          totalProposedFields: diff.totalProposedFields,
          changedFieldCount: diff.changedFieldCount,
          editDiffRatio: diff.editDiffRatio,
          agentProposed: diff.agentProposed,
          humanEdited: diff.humanEdited,
          ...(diff.finalCommitted !== undefined ? { finalCommitted: diff.finalCommitted } : {}),
        },
      })
    }

    // 6. agent_review_decision -> approval
    for (const approval of approvals) {
      const occurredAt = normalizeIsoTimestamp(approval.decidedAt, fallbackIso)
      const approvalEventId = `approval:${approval.decisionId}`
      const linkedProposalEventId = proposalEventIdByProposalId.get(approval.proposalId)
      const linkedDraftEditEventId =
        (approval.commandRequestId !== undefined
          ? draftEditEventIdByCommandId.get(approval.commandRequestId)
          : undefined)
        ?? (approval.sessionId !== undefined ? draftEditEventIdBySession.get(approval.sessionId) : undefined)
        ?? (input.encounterId !== undefined ? draftEditEventIdByEncounter.get(input.encounterId) : undefined)
      const parentEventId = linkedDraftEditEventId ?? linkedProposalEventId
      const initiatorRef = proposalInitiatorByProposalId.get(approval.proposalId)
        ?? (approval.sessionId !== undefined ? `agent-session:${approval.sessionId}` : undefined)

      approvalEventIdByProposalId.set(approval.proposalId, approvalEventId)
      if (approval.commandRequestId !== undefined) {
        approvalEventIdByCommandRequestId.set(approval.commandRequestId, approvalEventId)
        approvalActorByCommandRequestId.set(approval.commandRequestId, approval.humanActorId)
        if (initiatorRef !== undefined) {
          approvalInitiatorByCommandRequestId.set(approval.commandRequestId, initiatorRef)
        }
      }

      rawEvents.push({
        eventId: approvalEventId,
        runId: resolvedRunId,
        workspaceId: actor.workspaceId,
        epoch: sourceEpoch,
        patientId: input.patientId,
        encounterId: input.encounterId,
        kind: 'approval',
        occurredAt,
        recordedAt: occurredAt,
        actor: {
          type: 'human',
          id: approval.humanActorId,
        },
        ...(initiatorRef !== undefined ? { initiatorRef } : {}),
        approverRef: approval.humanActorId,
        inputRefs: [
          `proposal:${approval.proposalId}`,
          ...(linkedDraftEditEventId !== undefined ? [linkedDraftEditEventId] : []),
        ],
        outputRefs: [
          `approval:${approval.decisionId}`,
          ...(approval.commandRequestId !== undefined ? [`request:${approval.commandRequestId}`] : []),
        ],
        ...(parentEventId !== undefined ? { parentEventId } : {}),
        correlationId: approval.commandRequestId ?? `proposal:${approval.proposalId}`,
        summary: `Clinician ${approval.decision} proposal ${approval.proposalId}`,
        payload: {
          decisionId: approval.decisionId,
          proposalId: approval.proposalId,
          decision: approval.decision,
          ...(approval.commandRequestId !== undefined ? { commandRequestId: approval.commandRequestId } : {}),
          ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
        },
      })
    }

    // 7. action_trace (+ audit_log correlation) -> command / report-ack / evaluation + optional state-change
    for (const trace of actionTraces) {
      const occurredAt = normalizeIsoTimestamp(trace.virtualTimestamp, fallbackIso)
      const traceEventId = `command:${trace.scenarioRunId}:${trace.traceId}`
      const kind = classifyActionTraceKind(trace.operation)
      const effectRefs = extractEffectRefs(trace.effect)

      const matchingApprovalEventId = trace.requestId !== undefined
        ? approvalEventIdByCommandRequestId.get(trace.requestId)
        : undefined
      const matchingDraftEditEventId =
        (trace.requestId !== undefined ? draftEditEventIdByCommandId.get(trace.requestId) : undefined)
        ?? draftEditEventIdByCommandId.get(trace.traceId)
      const matchingToolCallEventId = trace.requestId !== undefined
        ? toolCallEventIdByRequestId.get(trace.requestId)
        : undefined

      const parentEventId = matchingApprovalEventId ?? matchingDraftEditEventId ?? matchingToolCallEventId

      const initiatorRef =
        (trace.requestId !== undefined ? approvalInitiatorByCommandRequestId.get(trace.requestId) : undefined)
        ?? (trace.requestId !== undefined ? draftEditInitiatorByCommandId.get(trace.requestId) : undefined)
        ?? draftEditInitiatorByCommandId.get(trace.traceId)
        ?? trace.actorId

      const approverRef =
        (trace.requestId !== undefined ? approvalActorByCommandRequestId.get(trace.requestId) : undefined)
        ?? (trace.requestId !== undefined ? draftEditActorByCommandId.get(trace.requestId) : undefined)
        ?? draftEditActorByCommandId.get(trace.traceId)

      const linkedToolCall = toolCalls.find(
        c => (trace.requestId !== undefined && c.requestId === trace.requestId) || c.traceId === trace.traceId,
      )
      const matchedAudit = linkedToolCall?.auditId !== undefined
        ? auditById.get(linkedToolCall.auditId)
        : auditEvents.find(a => a.scenarioRunId === trace.scenarioRunId && a.operation === trace.operation)

      // Legal HIS `Actor` stays untouched (`trace.actorId`), while `initiatorRef`, `executorRef`,
      // and `approverRef` cleanly separate human-AI collaboration roles.
      rawEvents.push({
        eventId: traceEventId,
        runId: trace.scenarioRunId,
        workspaceId: actor.workspaceId,
        epoch: sourceEpoch,
        patientId: input.patientId,
        encounterId: input.encounterId,
        kind,
        occurredAt,
        recordedAt: matchedAudit !== undefined
          ? normalizeIsoTimestamp(matchedAudit.realTimestamp, occurredAt)
          : occurredAt,
        actor: {
          type: 'human',
          id: trace.actorId,
          ...(matchedAudit?.roleCode !== undefined ? { roleCode: matchedAudit.roleCode } : {}),
        },
        initiatorRef,
        executorRef: trace.actorId,
        ...(approverRef !== undefined ? { approverRef } : {}),
        inputRefs: parentEventId !== undefined ? [parentEventId] : [],
        outputRefs: effectRefs.length > 0 ? effectRefs : [`trace:${trace.traceId}`],
        ...(parentEventId !== undefined ? { parentEventId } : {}),
        correlationId: trace.requestId ?? `trace:${trace.traceId}`,
        summary: `HIS command ${trace.operation} (${trace.outcome})`,
        payload: {
          traceId: trace.traceId,
          operation: trace.operation,
          outcome: trace.outcome,
          sequence: trace.sequence,
          ...(trace.requestId !== undefined ? { requestId: trace.requestId } : {}),
          ...(matchedAudit !== undefined ? { auditId: matchedAudit.auditId } : {}),
          effect: trace.effect,
        },
      })

      if (kind === 'command' && effectRefs.length > 0) {
        rawEvents.push({
          eventId: `state-change:${trace.scenarioRunId}:${trace.traceId}`,
          runId: trace.scenarioRunId,
          workspaceId: actor.workspaceId,
          epoch: sourceEpoch,
          patientId: input.patientId,
          encounterId: input.encounterId,
          kind: 'state-change',
          occurredAt,
          recordedAt: occurredAt,
          actor: {
            type: 'system',
            id: 'clinmesh-his-state',
          },
          initiatorRef,
          executorRef: trace.actorId,
          ...(approverRef !== undefined ? { approverRef } : {}),
          inputRefs: [traceEventId],
          outputRefs: effectRefs,
          parentEventId: traceEventId,
          correlationId: trace.requestId ?? `trace:${trace.traceId}`,
          summary: `State persisted for ${trace.operation}: ${effectRefs.join(', ')}`.slice(0, 2_000),
          payload: {
            operation: trace.operation,
            affectedResources: effectRefs,
          },
        })
      }
    }

    // Deterministic chronological + causal-rank ordering
    rawEvents.sort((a, b) => {
      if (a.occurredAt !== b.occurredAt) return a.occurredAt < b.occurredAt ? -1 : 1
      const rankDiff = KIND_TIE_BREAK_ORDER[a.kind] - KIND_TIE_BREAK_ORDER[b.kind]
      if (rankDiff !== 0) return rankDiff
      if (a.recordedAt !== b.recordedAt) return a.recordedAt < b.recordedAt ? -1 : 1
      return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
    })

    // Scrub every event strictly (zero CoT, zero Case Truth, zero credentials), de-identify if required, & assign sequence 1..N
    const events: TrajectoryEvent[] = rawEvents.map((event, index) => {
      const scrubbed = scrubClinicalPayload(event, { stripCoT: true })
      mergeRedactionStats(redactionStats, scrubbed.stats)
      const val = isPlainObject(scrubbed.value) ? scrubbed.value : {}

      const rawSummary = typeof val.summary === 'string' ? val.summary : undefined
      const finalSummary = rawSummary !== undefined
        ? (requiresDeidentification ? deidentifyText(rawSummary, directIdentifierCorpus) : rawSummary)
        : undefined

      const rawPayload = isPlainObject(val.payload) ? val.payload : undefined
      const finalPayload = rawPayload !== undefined
        ? (requiresDeidentification ? deidentifyClinicalRecord(rawPayload, directIdentifierCorpus) : rawPayload)
        : undefined

      const rawActor = isPlainObject(val.actor) ? val.actor : event.actor
      const actorLabel = typeof rawActor.label === 'string' ? rawActor.label : undefined
      const finalActor = {
        ...rawActor,
        ...(actorLabel !== undefined
          ? { label: requiresDeidentification ? deidentifyText(actorLabel, directIdentifierCorpus) : actorLabel }
          : {}),
      }

      return trajectoryEventSchema.parse({
        ...val,
        sequence: index + 1,
        actor: finalActor,
        ...(finalSummary !== undefined ? { summary: finalSummary } : {}),
        ...(finalPayload !== undefined ? { payload: finalPayload } : {}),
      })
    })

    const byKind: Record<string, number> = {}
    let causalLinks = 0
    for (const event of events) {
      byKind[event.kind] = (byKind[event.kind] ?? 0) + 1
      if (event.parentEventId !== undefined) causalLinks += 1
    }

    const averageEditDiffRatio = draftEdits.length === 0
      ? null
      : Number((draftEdits.reduce((sum, item) => sum + item.editDiffRatio, 0) / draftEdits.length).toFixed(4))

    const counts: TrajectoryCounts = {
      totalEvents: events.length,
      byKind,
      draftEditDiffs: draftEdits.length,
      causalLinks,
      averageEditDiffRatio,
    }

    const redactionReport: TrajectoryRedactionReport = {
      strippedCoT: true,
      strippedCaseTruth: true,
      strippedCredentials: true,
      strippedCoTFieldCount: redactionStats.strippedCoTFieldCount,
      strippedCaseTruthCount: redactionStats.strippedCaseTruthCount,
      redactedSecretCount: redactionStats.redactedSecretCount,
    }

    // Deterministic canonical hash over semantic trajectory content (excluding createdAt/version/exportId)
    const contentHash = canonicalHash({
      schemaVersion: COLLABORATION_TRAJECTORY_SCHEMA_VERSION,
      workspaceId: actor.workspaceId,
      sourceEpoch,
      runId: resolvedRunId,
      ...(input.patientId !== undefined ? { patientId: input.patientId } : {}),
      ...(input.encounterId !== undefined ? { encounterId: input.encounterId } : {}),
      ...(linkedPatientRecordRef !== undefined ? { patientRecordRef: linkedPatientRecordRef } : {}),
      nature,
      classification,
      events,
    })

    const wsSeg = sanitizeAssetIdSegment(actor.workspaceId, 'workspace', 64)
    const runSeg = sanitizeAssetIdSegment(resolvedRunId, 'run', 120)
    const trajectoryId = `trajectory-${wsSeg}-${runSeg}`
    const assetVersion = input.version ?? `1.0.0-${contentHash.slice(0, 12)}`
    const blobPrefix = `clinical-data/trajectories/${wsSeg}/${trajectoryId}/${assetVersion}-${contentHash.slice(0, 12)}`

    // Immutability & cross-workspace collision guard BEFORE writing blobs or catalog
    if (this.#catalogStore !== undefined) {
      const existing = this.#catalogStore.getAsset(trajectoryId, assetVersion)
      if (existing !== undefined) {
        const sameWorkspace = existing.manifest.source.sourceId.startsWith(`${actor.workspaceId}:`)
        const sameContentHash = existing.manifest.lineage?.snapshotId === contentHash
        if (!sameWorkspace || !sameContentHash) {
          throw new ClinicalDataError(
            'SNAPSHOT_CONFLICT',
            `资产 ${trajectoryId}@${assetVersion} 已存在且所属工作区或内容哈希不一致，禁止覆盖不可变轨迹快照。`,
            409,
          )
        }
      }
    }
    this.#assertSnapshotSlotAvailable?.(trajectoryId, assetVersion, actor.workspaceId, contentHash)

    const encoder = new TextEncoder()
    const payloadFiles: TrajectoryPayloadFile[] = []

    const putTextFile = async (
      relPath: string,
      text: string,
      mediaType: string,
      format: ClinicalSnapshotFileFormat,
    ): Promise<void> => {
      const bytes = encoder.encode(text)
      const meta = await this.#blobStore.put(`${blobPrefix}/${relPath}`, bytes, {
        contentType: mediaType,
      })
      payloadFiles.push({
        path: relPath,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
        mediaType,
        format,
      })
    }

    const putBinaryFile = async (
      relPath: string,
      bytes: Uint8Array,
      mediaType: string,
      format: ClinicalSnapshotFileFormat,
    ): Promise<void> => {
      const meta = await this.#blobStore.put(`${blobPrefix}/${relPath}`, bytes, {
        contentType: mediaType,
      })
      payloadFiles.push({
        path: relPath,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
        mediaType,
        format,
      })
    }

    await putTextFile(
      'events.jsonl',
      events.length > 0 ? `${events.map(ev => canonicalJsonStringify(ev)).join('\n')}\n` : '',
      'application/x-ndjson',
      'jsonl',
    )
    await putTextFile('events.json', `${canonicalJsonStringify(events)}\n`, 'application/json', 'json')

    const eventsParquetBytes = await writeTrajectoryEventsParquetBytes(events)
    await putBinaryFile(
      'events.parquet',
      eventsParquetBytes,
      'application/vnd.apache.parquet',
      'parquet',
    )

    const manifest = collaborationTrajectoryManifestSchema.parse({
      schemaVersion: COLLABORATION_TRAJECTORY_SCHEMA_VERSION,
      trajectoryId,
      version: assetVersion,
      workspaceId: actor.workspaceId,
      sourceEpoch,
      runId: resolvedRunId,
      ...(input.patientId !== undefined ? { patientId: input.patientId } : {}),
      ...(input.encounterId !== undefined ? { encounterId: input.encounterId } : {}),
      ...(linkedPatientRecordRef !== undefined ? { patientRecordRef: linkedPatientRecordRef } : {}),
      nature,
      classification,
      usagePolicy,
      counts,
      files: payloadFiles,
      redactionReport,
      contentHash,
      createdAt,
    })

    const manifestBlobKey = `${blobPrefix}/manifest.json`
    const manifestMeta = await this.#blobStore.put(
      manifestBlobKey,
      encoder.encode(`${canonicalJsonStringify(manifest)}\n`),
      { contentType: 'application/json' },
    )

    if (this.#catalogStore !== undefined) {
      const catalogManifest = clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: trajectoryId,
        version: assetVersion,
        category: 'clinical',
        packKind: 'collaboration-trajectory',
        title: `Collaboration Trajectory (${resolvedRunId})`,
        description: `Immutable clinmesh.trajectory.v1 projection for run ${resolvedRunId} from epoch ${sourceEpoch}`,
        classification,
        origin: nature === 'observed' ? 'deidentified-real' : 'authored-synthetic',
        nature,
        usagePolicy,
        source: {
          publisher: 'clinmesh-clinical-data',
          sourceId: `${actor.workspaceId}:${sourceEpoch}:${resolvedRunId}`,
          retrievedAt: createdAt,
        },
        license: {
          id: classification === 'synthetic' ? 'CC0-1.0' : 'ClinMesh-Controlled',
          redistribution: classification === 'synthetic',
        },
        ...(deidentificationAttestation !== undefined ? { deidentification: deidentificationAttestation } : {}),
        storage: {
          format: COLLABORATION_TRAJECTORY_SCHEMA_VERSION,
          uri: manifestBlobKey,
          sha256: manifestMeta.sha256,
          byteLength: manifestMeta.byteLength,
        },
        lineage: {
          snapshotId: contentHash,
          ...(linkedPatientRecordRef !== undefined ? { parentAssetIds: [linkedPatientRecordRef.id] } : {}),
        },
        createdAt,
      })
      this.#catalogStore.registerAsset(catalogManifest)
    }

    return {
      assetId: trajectoryId,
      assetVersion,
      blobKey: manifestBlobKey,
      contentHash,
      runId: resolvedRunId,
      manifest,
      events,
    }
  }
}
