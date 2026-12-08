import { z } from 'zod'
import type {
  ActorContext,
  OutboxHandlerRegistry,
  WorkspaceRepository,
} from '../../../kernel/index.ts'
import type { DiagnosticsPort, DiagnosticsRepository } from '../../diagnostics/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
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

export interface SimulationOutboxHandlerDeps {
  readonly ai?: CaseSimulationAiPort | undefined
  readonly aiTimeoutMs?: number | undefined
  readonly caseSimulation: CaseSimulationPort
  readonly diagnostics?: DiagnosticsPort | undefined
  readonly diagnosticsRepo?: DiagnosticsRepository | undefined
  readonly generationAbortSignal?: AbortSignal | undefined
  readonly identity: IdentityPort
  readonly pharmacyEnabled?: boolean | undefined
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

  const resolveSystemActor = (
    event: { readonly epoch: string; readonly scenarioRunId: string; readonly workspaceId: string },
    actorId: 'actor-lis-system' | 'actor-ris-system' | 'actor-pathology-system',
    operation: string,
    resource: string,
  ): ActorContext => deps.identity.resolveSystemActor({
    actorId,
    epoch: event.epoch,
    operation,
    resource,
    scenarioRunId: event.scenarioRunId,
    workspaceId: event.workspaceId,
  })

  const isLabRequestCurrent = (workspaceId: string, epoch: string, requestId: string): boolean => {
    if (deps.workspaceRepo === undefined || deps.diagnosticsRepo === undefined) return true
    return deps.workspaceRepo.isEpochActive(workspaceId, epoch)
      && deps.diagnosticsRepo.isLaboratoryRequestInProgress({ workspaceId, epoch }, requestId)
  }

  const unregisters: Array<() => void> = []
  const diagnostics = deps.diagnostics
  if (diagnostics !== undefined) {
    unregisters.push(
      registry.register({
        kind: 'inpatient.angiography.report',
        schema: z.unknown(),
        ownerModuleId,
        handler: event => diagnostics.processInpatientAngiographyEvent(
          event,
          resolveSystemActor(event, 'actor-lis-system', 'inpatient.angiography.publish', 'inpatient-angiography'),
        ),
      }),
      registry.register({
        kind: 'laboratory.accept-request',
        schema: laboratoryRequestPayloadSchema,
        ownerModuleId,
        handler: async (event) => {
          diagnostics.acceptLaboratoryRequest({
            context: resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.accept', 'laboratory-request'),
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
          diagnostics.startLaboratoryRequest({
            context: resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.start', 'laboratory-request'),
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
          const current = () => isLabRequestCurrent(event.workspaceId, event.epoch, event.payload.requestId)
          if (!current()) return { status: 'completed' }
          resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.report', 'laboratory-request')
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
            const context = resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.report', 'laboratory-request')
            diagnostics.reportLaboratoryRequest({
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
            if (error instanceof IdentityError) throw error
            if (!current()) return { status: 'completed' }
            const deferred = deps.ai?.deferOutboxOnError?.(event, error)
            if (deferred?.status === 'ambiguous') {
              try {
                diagnostics.failLaboratoryResultGeneration({
                  context: resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.fail-generation', 'laboratory-request'),
                  eventId: event.eventId,
                  requestId: event.payload.requestId,
                  error: { code: 'MODEL_OUTCOME_UNKNOWN', message: '模型请求结果未知，已停止自动重发。' },
                })
              } catch (failError) {
                if (!(failError instanceof IdentityError)) throw failError
              }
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
            diagnostics.failLaboratoryResultGeneration({
              context: resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.fail-generation', 'laboratory-request'),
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
          diagnostics.acceptExaminationRequest({
            context: resolveSystemActor(event, 'actor-ris-system', 'examination-request.accept', 'examination-request'),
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
          diagnostics.startExaminationRequest({
            context: resolveSystemActor(event, 'actor-ris-system', 'examination-request.start', 'examination-request'),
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
          const context = resolveSystemActor(event, 'actor-ris-system', 'examination-request.report', 'examination-request')
          const requestId = event.payload.requestId
          try {
            const result = deps.caseSimulation.resolveExaminationRequest(event.workspaceId, event.epoch, requestId)
            diagnostics.reportExaminationRequest({ context, eventId: event.eventId, requestId, result })
          } catch (error) {
            const failure = investigationFailure(error)
            if (
              !['INVESTIGATION_UNSUPPORTED', 'INVESTIGATION_TRUTH_INCOMPATIBLE', 'INVESTIGATION_OUTPUT_INVALID'].includes(failure.code)
              && event.attempt < 3
            ) {
              return { status: 'retryable-failed' }
            }
            diagnostics.failExaminationRequest({
              context: resolveSystemActor(event, 'actor-ris-system', 'examination-request.fail', 'examination-request'),
              eventId: event.eventId,
              requestId,
              error: failure,
            })
          }
          return { status: 'completed' }
        },
      }),
      registry.register({
        kind: 'imaging.accept-request',
        schema: laboratoryRequestPayloadSchema,
        ownerModuleId,
        handler: async (event) => {
          diagnostics.acceptImagingRequest({
            context: resolveSystemActor(event, 'actor-ris-system', 'imaging-request.accept', 'imaging-request'),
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
          diagnostics.startImagingRequest({
            context: resolveSystemActor(event, 'actor-ris-system', 'imaging-request.start', 'imaging-request'),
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
          resolveSystemActor(event, 'actor-ris-system', 'imaging-request.report', 'imaging-request')
          try {
            const result = await deps.caseSimulation.resolveImagingRequest(
              event.workspaceId,
              event.epoch,
              event.payload.requestId,
            )
            const context = resolveSystemActor(event, 'actor-ris-system', 'imaging-request.report', 'imaging-request')
            diagnostics.reportImagingRequest({
              context,
              eventId: event.eventId,
              requestId: event.payload.requestId,
              result,
            })
          } catch (error) {
            if (error instanceof IdentityError) throw error
            // 未准备、未覆盖或素材不可用属于确定性失败，直接落为未取得结果；其他故障最多自动尝试三次。
            const unavailable = error instanceof ImagingResultUnavailableError
            if (!unavailable && event.attempt < 3) return { status: 'retryable-failed' }
            diagnostics.failImagingRequest({
              context: resolveSystemActor(event, 'actor-ris-system', 'imaging-request.fail', 'imaging-request'),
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
          diagnostics.acceptPathologyRequest({
            context: resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.accept', 'pathology-request'),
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
          diagnostics.startPathologyRequest({
            context: resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.start', 'pathology-request'),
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
          resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.report', 'pathology-request')
          try {
            const result = await deps.caseSimulation.resolvePathologyRequest(
              event.workspaceId,
              event.epoch,
              event.payload.requestId,
            )
            const context = resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.report', 'pathology-request')
            diagnostics.reportPathologyRequest({
              context,
              eventId: event.eventId,
              requestId: event.payload.requestId,
              result,
            })
          } catch (error) {
            if (error instanceof IdentityError) throw error
            // 与放射相同：未准备、未覆盖或切片不可用直接落为未取得结果；其他故障最多自动尝试三次。
            const unavailable = error instanceof PathologyResultUnavailableError
            if (!unavailable && event.attempt < 3) return { status: 'retryable-failed' }
            diagnostics.failPathologyRequest({
              context: resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.fail', 'pathology-request'),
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
          const handleLisOrder = deps.processLisOrder ?? (input => diagnostics.processLisOrder(input))
          handleLisOrder({
            context: resolveSystemActor(event, 'actor-lis-system', 'lis.process-order', 'service-request'),
            eventId: event.eventId,
            payload: event.payload,
          })
          return { status: 'completed' }
        },
      }),
    )
  }

  if (deps.pharmacyEnabled !== false) {
    unregisters.push(
      registry.register({
        kind: 'pharmacy.ready',
        schema: pharmacyPayloadSchema,
        ownerModuleId,
        handler: async () => ({ status: 'completed' }),
      }),
    )
  }

  return unregisters
}
