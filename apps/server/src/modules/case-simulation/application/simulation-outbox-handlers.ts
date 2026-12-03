import { z } from 'zod'
import type {
  ActorContext,
  OutboxHandlerRegistry,
  WorkspaceRepository,
} from '../../../kernel/index.ts'
import type { DiagnosticsPort, DiagnosticsRepository } from '../../diagnostics/index.ts'
import {
  ImagingResultUnavailableError,
  PathologyResultUnavailableError,
} from '../domain/errors.ts'
import type { CaseSimulationAiPort, CaseSimulationPort } from '../ports.ts'
import { investigationFailure } from './investigation-service.ts'

export const SIMULATION_OUTBOX_HANDLER_KINDS = [
  'inpatient.angiography.report',
  'laboratory.accept-request',
  'laboratory.start-request',
  'laboratory.report-request',
  'examination.accept-request',
  'examination.start-request',
  'examination.report-request',
  'imaging.accept-request',
  'imaging.start-request',
  'imaging.report-request',
  'pathology.accept-request',
  'pathology.start-request',
  'pathology.report-request',
  'lis.process-order',
  'pharmacy.ready',
] as const

export type SimulationOutboxHandlerKind = typeof SIMULATION_OUTBOX_HANDLER_KINDS[number]

const lisPayloadSchema = z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  patientId: z.string().min(1),
  serviceRequestId: z.string().min(1),
})

const laboratoryRequestPayloadSchema = z.object({
  generationAttempt: z.number().int().positive().optional(),
  requestId: z.string().min(1),
})

const pharmacyPayloadSchema = z.object({
  caseId: z.string().min(1),
  prescriptionId: z.string().min(1),
})

function lisActorContext(event: {
  epoch: string
  scenarioRunId: string
  workspaceId: string
}): ActorContext {
  return {
    actorId: 'actor-lis-system',
    epoch: event.epoch,
    organizationId: 'organization-clinmesh',
    roleCode: 'lis-system',
    scenarioRunId: event.scenarioRunId,
    workspaceId: event.workspaceId,
  }
}

function risActorContext(event: {
  epoch: string
  scenarioRunId: string
  workspaceId: string
}): ActorContext {
  return {
    actorId: 'actor-ris-system',
    epoch: event.epoch,
    organizationId: 'organization-clinmesh',
    roleCode: 'ris-system',
    scenarioRunId: event.scenarioRunId,
    workspaceId: event.workspaceId,
  }
}

function pathologyActorContext(event: {
  epoch: string
  scenarioRunId: string
  workspaceId: string
}): ActorContext {
  return {
    actorId: 'actor-pathology-system',
    epoch: event.epoch,
    organizationId: 'organization-clinmesh',
    roleCode: 'pathology-system',
    scenarioRunId: event.scenarioRunId,
    workspaceId: event.workspaceId,
  }
}

export interface SimulationOutboxHandlerDeps {
  readonly ai?: CaseSimulationAiPort | undefined
  readonly aiTimeoutMs?: number | undefined
  readonly caseSimulation: CaseSimulationPort
  readonly diagnostics: DiagnosticsPort
  readonly diagnosticsRepo?: DiagnosticsRepository | undefined
  readonly generationAbortSignal?: AbortSignal | undefined
  readonly processLisOrder?: DiagnosticsPort['processLisOrder'] | undefined
  readonly workspaceRepo?: WorkspaceRepository | undefined
}

/**
 * Declaratively registers all 15 L3 Case Simulation / LIS / RIS / Pathology /
 * Examination / Angiography / Pharmacy outbox handlers onto `OutboxHandlerRegistry`.
 */
export function registerSimulationOutboxHandlers(
  registry: OutboxHandlerRegistry,
  deps: SimulationOutboxHandlerDeps,
): Array<() => void> {
  const aiTimeoutMs = deps.aiTimeoutMs ?? 60_000
  const ownerModuleId = 'case-simulation'

  const isLabRequestCurrent = (workspaceId: string, epoch: string, requestId: string): boolean => {
    if (deps.workspaceRepo === undefined || deps.diagnosticsRepo === undefined) return true
    return deps.workspaceRepo.isEpochActive(workspaceId, epoch)
      && deps.diagnosticsRepo.isLaboratoryRequestInProgress({ workspaceId, epoch }, requestId)
  }

  return [
    registry.register({
      kind: 'inpatient.angiography.report',
      schema: z.unknown(),
      ownerModuleId,
      handler: event => deps.diagnostics.processInpatientAngiographyEvent(event, lisActorContext(event)),
    }),
    registry.register({
      kind: 'laboratory.accept-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        deps.diagnostics.acceptLaboratoryRequest({
          context: lisActorContext(event),
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'laboratory.start-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        deps.diagnostics.startLaboratoryRequest({
          context: lisActorContext(event),
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'laboratory.report-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        const context = lisActorContext(event)
        const current = () => isLabRequestCurrent(event.workspaceId, event.epoch, event.payload.requestId)
        if (!current()) return { status: 'completed' }
        const signal = deps.generationAbortSignal === undefined
          ? AbortSignal.timeout(aiTimeoutMs)
          : AbortSignal.any([deps.generationAbortSignal, AbortSignal.timeout(aiTimeoutMs)])
        try {
          const snapshot = await deps.caseSimulation.resolveLaboratoryRequest(
            event.workspaceId,
            event.epoch,
            event.payload.requestId,
            signal,
            event.payload.generationAttempt,
          )
          deps.diagnostics.reportLaboratoryRequest({
            context,
            eventId: event.eventId,
            requestId: event.payload.requestId,
            ...(snapshot === undefined
              ? {}
              : {
                  resultSnapshot: {
                    content: snapshot.content,
                    inputHash: snapshot.inputHash,
                    ...(snapshot.provenance === undefined ? {} : { provenance: snapshot.provenance }),
                    snapshotId: snapshot.snapshotId,
                    source: snapshot.source,
                  },
                }),
          })
        } catch (error) {
          if (!current()) return { status: 'completed' }
          const deferred = deps.ai?.deferOutboxOnError?.(event, error)
          if (deferred?.status === 'ambiguous') {
            deps.diagnostics.failLaboratoryResultGeneration({
              context,
              eventId: event.eventId,
              requestId: event.payload.requestId,
              error: { code: 'MODEL_OUTCOME_UNKNOWN', message: '模型请求结果未知，已停止自动重发。' },
            })
          }
          if (deferred !== undefined) return deferred
          const failure = investigationFailure(error)
          // 无底账或精确真值不兼容均无法通过自动重试恢复。
          const allowAutomaticRetries = deps.ai?.automaticRetries?.(event.workspaceId) ?? true
          if (
            failure.code !== 'INVESTIGATION_UNSUPPORTED'
            && failure.code !== 'INVESTIGATION_TRUTH_INCOMPATIBLE'
            && event.attempt < 3
            && allowAutomaticRetries
          ) {
            return { status: 'retryable-failed' }
          }
          deps.diagnostics.failLaboratoryResultGeneration({
            context,
            error: failure,
            eventId: event.eventId,
            requestId: event.payload.requestId,
          })
        }
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'examination.accept-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        deps.diagnostics.acceptExaminationRequest({
          context: risActorContext(event),
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'examination.start-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        deps.diagnostics.startExaminationRequest({
          context: risActorContext(event),
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'examination.report-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        const context = risActorContext(event)
        const requestId = event.payload.requestId
        try {
          const result = deps.caseSimulation.resolveExaminationRequest(event.workspaceId, event.epoch, requestId)
          deps.diagnostics.reportExaminationRequest({ context, eventId: event.eventId, requestId, result })
        } catch (error) {
          const failure = investigationFailure(error)
          if (
            !['INVESTIGATION_UNSUPPORTED', 'INVESTIGATION_TRUTH_INCOMPATIBLE', 'INVESTIGATION_OUTPUT_INVALID'].includes(failure.code)
            && event.attempt < 3
          ) {
            return { status: 'retryable-failed' }
          }
          deps.diagnostics.failExaminationRequest({ context, eventId: event.eventId, requestId, error: failure })
        }
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'imaging.accept-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        deps.diagnostics.acceptImagingRequest({
          context: risActorContext(event),
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'imaging.start-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        deps.diagnostics.startImagingRequest({
          context: risActorContext(event),
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'imaging.report-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        const context = risActorContext(event)
        try {
          const result = await deps.caseSimulation.resolveImagingRequest(
            event.workspaceId,
            event.epoch,
            event.payload.requestId,
          )
          deps.diagnostics.reportImagingRequest({
            context,
            eventId: event.eventId,
            requestId: event.payload.requestId,
            result,
          })
        } catch (error) {
          // 未准备、未覆盖或素材不可用属于确定性失败，直接落为未取得结果；其他故障最多自动尝试三次。
          const unavailable = error instanceof ImagingResultUnavailableError
          if (!unavailable && event.attempt < 3) return { status: 'retryable-failed' }
          deps.diagnostics.failImagingRequest({
            context,
            error: unavailable
              ? { code: 'IMAGING_RESULT_UNAVAILABLE', message: 'The imaging result is not available for this examination' }
              : { code: 'IMAGING_RESULT_FAILED', message: 'The imaging result could not be produced' },
            eventId: event.eventId,
            requestId: event.payload.requestId,
          })
        }
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'pathology.accept-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        deps.diagnostics.acceptPathologyRequest({
          context: pathologyActorContext(event),
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'pathology.start-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        deps.diagnostics.startPathologyRequest({
          context: pathologyActorContext(event),
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'pathology.report-request',
      schema: laboratoryRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        const context = pathologyActorContext(event)
        try {
          const result = await deps.caseSimulation.resolvePathologyRequest(
            event.workspaceId,
            event.epoch,
            event.payload.requestId,
          )
          deps.diagnostics.reportPathologyRequest({
            context,
            eventId: event.eventId,
            requestId: event.payload.requestId,
            result,
          })
        } catch (error) {
          // 与放射相同：未准备、未覆盖或切片不可用直接落为未取得结果；其他故障最多自动尝试三次。
          const unavailable = error instanceof PathologyResultUnavailableError
          if (!unavailable && event.attempt < 3) return { status: 'retryable-failed' }
          deps.diagnostics.failPathologyRequest({
            context,
            error: unavailable
              ? { code: 'PATHOLOGY_RESULT_UNAVAILABLE', message: 'The pathology result is not available for this consultation' }
              : { code: 'PATHOLOGY_RESULT_FAILED', message: 'The pathology result could not be produced' },
            eventId: event.eventId,
            requestId: event.payload.requestId,
          })
        }
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'lis.process-order',
      schema: lisPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        const handleLisOrder = deps.processLisOrder ?? (input => deps.diagnostics.processLisOrder(input))
        handleLisOrder({
          context: lisActorContext(event),
          eventId: event.eventId,
          payload: event.payload,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'pharmacy.ready',
      schema: pharmacyPayloadSchema,
      ownerModuleId,
      handler: async () => ({ status: 'completed' }),
    }),
  ]
}
