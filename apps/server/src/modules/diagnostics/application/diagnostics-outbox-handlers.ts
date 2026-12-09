import { z } from 'zod'
import type {
  ActorContext,
  OutboxHandlerRegistry,
  WorkspaceRepository,
} from '../../../kernel/index.ts'
import { IdentityError, type IdentityPort } from '../../identity/ports.ts'
import type { DiagnosticsRepository } from '../infra/diagnostics-repository.ts'
import type { DiagnosticsPaymentGateRunner } from './diagnostics-payment-gate.ts'
import type {
  DiagnosticsPort,
  DiagnosticSimulationResolverPort,
} from '../ports.ts'

export const DIAGNOSTICS_OUTBOX_HANDLER_KINDS = [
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
] as const

export type DiagnosticsOutboxHandlerKind = typeof DIAGNOSTICS_OUTBOX_HANDLER_KINDS[number]

const lisPayloadSchema = z.object({
  caseId: z.string().min(1),
  encounterId: z.string().min(1),
  patientId: z.string().min(1),
  serviceRequestId: z.string().min(1),
})

const clinicalRequestPayloadSchema = z.object({
  generationAttempt: z.number().int().positive().optional(),
  requestId: z.string().min(1),
})

export interface DiagnosticsOutboxHandlerDeps {
  readonly aiTimeoutMs?: number | undefined
  readonly diagnostics: DiagnosticsPort
  readonly diagnosticsRepo?: DiagnosticsRepository | undefined
  readonly generationAbortSignal?: AbortSignal | undefined
  readonly getSimulationResolver: () => DiagnosticSimulationResolverPort | undefined
  readonly identity: IdentityPort
  readonly processLisOrder?: DiagnosticsPort['processLisOrder'] | undefined
  readonly runWithPaymentGate?: DiagnosticsPaymentGateRunner | undefined
  readonly workspaceRepo?: WorkspaceRepository | undefined
}

/**
 * Registers all 14 diagnostics background Outbox handlers under `ownerModuleId: 'diagnostics'`.
 * Simulation truth resolution is strictly optional via `DiagnosticSimulationResolverPort`;
 * when `case-simulation` is disabled, accept/start/angiography flows continue consuming
 * normally and report-generation events complete cleanly awaiting real/external reports.
 */
export function registerDiagnosticsOutboxHandlers(
  registry: OutboxHandlerRegistry,
  deps: DiagnosticsOutboxHandlerDeps,
): Array<() => void> {
  const aiTimeoutMs = deps.aiTimeoutMs ?? 60_000
  const ownerModuleId = 'diagnostics'
  const { diagnostics } = deps
  const runWithGate: DiagnosticsPaymentGateRunner = deps.runWithPaymentGate
    ?? (async (_target, fn) => await fn())

  const resolveSystemActor = (
    event: {
      readonly epoch: string
      readonly payload?: unknown
      readonly scenarioRunId: string
      readonly workspaceId: string
    },
    actorId: 'actor-lis-system' | 'actor-ris-system' | 'actor-pathology-system',
    operation: string,
    resource: string,
  ): ActorContext => {
    const payload = typeof event.payload === 'object' && event.payload !== null
      ? event.payload as Record<string, unknown>
      : undefined
    const requestId = typeof payload?.requestId === 'string' && payload.requestId.length > 0
      ? payload.requestId
      : undefined
    const patientId = typeof payload?.patientId === 'string' && payload.patientId.length > 0
      ? payload.patientId
      : undefined
    const admissionId = typeof payload?.admissionId === 'string' && payload.admissionId.length > 0
      ? payload.admissionId
      : undefined
    const caseId = typeof payload?.caseId === 'string' && payload.caseId.length > 0
      ? payload.caseId
      : undefined
    const systemScope = requestId !== undefined || patientId !== undefined || admissionId !== undefined || caseId !== undefined
      ? {
          ...(requestId === undefined ? {} : { requestId }),
          ...(patientId === undefined ? {} : { patientId }),
          ...(admissionId !== undefined
            ? { subjectKind: 'inpatient' as const, subjectId: admissionId }
            : caseId !== undefined
              ? { subjectKind: 'outpatient' as const, subjectId: caseId }
              : {}),
        }
      : undefined
    return deps.identity.resolveSystemActor({
      actorId,
      epoch: event.epoch,
      operation,
      resource,
      scenarioRunId: event.scenarioRunId,
      ...(systemScope === undefined ? {} : { systemScope }),
      workspaceId: event.workspaceId,
    })
  }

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
      handler: event => diagnostics.processInpatientAngiographyEvent(
        event,
        resolveSystemActor(event, 'actor-lis-system', 'inpatient.angiography.publish', 'inpatient-angiography'),
      ),
    }),
    registry.register({
      kind: 'laboratory.accept-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        await runWithGate(
          {
            workspaceId: event.workspaceId,
            epoch: event.epoch,
            requestId: event.payload.requestId,
            requestKind: 'laboratory',
          },
          () => diagnostics.acceptLaboratoryRequest({
            context: resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.accept', 'laboratory-request'),
            eventId: event.eventId,
            requestId: event.payload.requestId,
          }),
        )
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'laboratory.start-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        await runWithGate(
          {
            workspaceId: event.workspaceId,
            epoch: event.epoch,
            requestId: event.payload.requestId,
            requestKind: 'laboratory',
          },
          () => diagnostics.startLaboratoryRequest({
            context: resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.start', 'laboratory-request'),
            eventId: event.eventId,
            requestId: event.payload.requestId,
          }),
        )
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'laboratory.report-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        const current = () => isLabRequestCurrent(event.workspaceId, event.epoch, event.payload.requestId)
        if (!current()) return { status: 'completed' }
        resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.report', 'laboratory-request')
        const resolver = deps.getSimulationResolver()
        if (resolver?.resolveLaboratoryRequest === undefined) {
          return { status: 'completed' }
        }
        const signal = deps.generationAbortSignal === undefined
          ? AbortSignal.timeout(aiTimeoutMs)
          : AbortSignal.any([deps.generationAbortSignal, AbortSignal.timeout(aiTimeoutMs)])
        const outcome = await resolver.resolveLaboratoryRequest({
          event,
          ...(event.payload.generationAttempt === undefined ? {} : { generationAttempt: event.payload.generationAttempt }),
          isCurrent: current,
          requestId: event.payload.requestId,
          signal,
        })
        if (outcome.kind === 'resolved') {
          try {
            const context = resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.report', 'laboratory-request')
            diagnostics.reportLaboratoryRequest({
              context,
              eventId: event.eventId,
              requestId: event.payload.requestId,
              ...(outcome.resultSnapshot === undefined ? {} : { resultSnapshot: outcome.resultSnapshot }),
            })
          } catch (error) {
            if (error instanceof IdentityError) throw error
            if (!current()) return { status: 'completed' }
            if (event.attempt < 3) return { status: 'retryable-failed' }
            diagnostics.failLaboratoryResultGeneration({
              context: resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.fail-generation', 'laboratory-request'),
              error: {
                code: 'INVESTIGATION_GENERATION_FAILED',
                message: 'The laboratory result could not be generated',
              },
              eventId: event.eventId,
              requestId: event.payload.requestId,
            })
          }
          return { status: 'completed' }
        }
        if (outcome.kind === 'deferred') {
          if (outcome.markAmbiguousFailed === true) {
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
          return outcome.result
        }
        if (outcome.kind === 'retryable') {
          return { status: 'retryable-failed' }
        }
        if (!current()) return { status: 'completed' }
        diagnostics.failLaboratoryResultGeneration({
          context: resolveSystemActor(event, 'actor-lis-system', 'laboratory-request.fail-generation', 'laboratory-request'),
          error: outcome.error,
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'examination.accept-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        await runWithGate(
          {
            workspaceId: event.workspaceId,
            epoch: event.epoch,
            requestId: event.payload.requestId,
            requestKind: 'examination',
          },
          () => diagnostics.acceptExaminationRequest({
            context: resolveSystemActor(event, 'actor-ris-system', 'examination-request.accept', 'examination-request'),
            eventId: event.eventId,
            requestId: event.payload.requestId,
          }),
        )
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'examination.start-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        await runWithGate(
          {
            workspaceId: event.workspaceId,
            epoch: event.epoch,
            requestId: event.payload.requestId,
            requestKind: 'examination',
          },
          () => diagnostics.startExaminationRequest({
            context: resolveSystemActor(event, 'actor-ris-system', 'examination-request.start', 'examination-request'),
            eventId: event.eventId,
            requestId: event.payload.requestId,
          }),
        )
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'examination.report-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        const context = resolveSystemActor(event, 'actor-ris-system', 'examination-request.report', 'examination-request')
        const requestId = event.payload.requestId
        const resolver = deps.getSimulationResolver()
        if (resolver?.resolveExaminationRequest === undefined) {
          return { status: 'completed' }
        }
        const outcome = resolver.resolveExaminationRequest({
          attempt: event.attempt,
          epoch: event.epoch,
          requestId,
          workspaceId: event.workspaceId,
        })
        if (outcome.kind === 'resolved') {
          try {
            diagnostics.reportExaminationRequest({ context, eventId: event.eventId, requestId, result: outcome.result })
          } catch (error) {
            if (error instanceof IdentityError) throw error
            if (event.attempt < 3) return { status: 'retryable-failed' }
            diagnostics.failExaminationRequest({
              context: resolveSystemActor(event, 'actor-ris-system', 'examination-request.fail', 'examination-request'),
              eventId: event.eventId,
              requestId,
              error: {
                code: 'INVESTIGATION_GENERATION_FAILED',
                message: 'The laboratory result could not be generated',
              },
            })
          }
          return { status: 'completed' }
        }
        if (outcome.kind === 'retryable') {
          return { status: 'retryable-failed' }
        }
        diagnostics.failExaminationRequest({
          context: resolveSystemActor(event, 'actor-ris-system', 'examination-request.fail', 'examination-request'),
          eventId: event.eventId,
          requestId,
          error: outcome.error,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'imaging.accept-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        await runWithGate(
          {
            workspaceId: event.workspaceId,
            epoch: event.epoch,
            requestId: event.payload.requestId,
            requestKind: 'imaging',
          },
          () => diagnostics.acceptImagingRequest({
            context: resolveSystemActor(event, 'actor-ris-system', 'imaging-request.accept', 'imaging-request'),
            eventId: event.eventId,
            requestId: event.payload.requestId,
          }),
        )
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'imaging.start-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        await runWithGate(
          {
            workspaceId: event.workspaceId,
            epoch: event.epoch,
            requestId: event.payload.requestId,
            requestKind: 'imaging',
          },
          () => diagnostics.startImagingRequest({
            context: resolveSystemActor(event, 'actor-ris-system', 'imaging-request.start', 'imaging-request'),
            eventId: event.eventId,
            requestId: event.payload.requestId,
          }),
        )
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'imaging.report-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        resolveSystemActor(event, 'actor-ris-system', 'imaging-request.report', 'imaging-request')
        const resolver = deps.getSimulationResolver()
        if (resolver?.resolveImagingRequest === undefined) {
          return { status: 'completed' }
        }
        const outcome = await resolver.resolveImagingRequest({
          attempt: event.attempt,
          epoch: event.epoch,
          requestId: event.payload.requestId,
          workspaceId: event.workspaceId,
        })
        if (outcome.kind === 'resolved') {
          try {
            const context = resolveSystemActor(event, 'actor-ris-system', 'imaging-request.report', 'imaging-request')
            diagnostics.reportImagingRequest({
              context,
              eventId: event.eventId,
              requestId: event.payload.requestId,
              result: outcome.result,
            })
          } catch (error) {
            if (error instanceof IdentityError) throw error
            if (event.attempt < 3) return { status: 'retryable-failed' }
            diagnostics.failImagingRequest({
              context: resolveSystemActor(event, 'actor-ris-system', 'imaging-request.fail', 'imaging-request'),
              error: { code: 'IMAGING_RESULT_FAILED', message: 'The imaging result could not be produced' },
              eventId: event.eventId,
              requestId: event.payload.requestId,
            })
          }
          return { status: 'completed' }
        }
        if (outcome.kind === 'retryable') {
          return { status: 'retryable-failed' }
        }
        diagnostics.failImagingRequest({
          context: resolveSystemActor(event, 'actor-ris-system', 'imaging-request.fail', 'imaging-request'),
          error: outcome.error,
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'pathology.accept-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        await runWithGate(
          {
            workspaceId: event.workspaceId,
            epoch: event.epoch,
            requestId: event.payload.requestId,
            requestKind: 'pathology',
          },
          () => diagnostics.acceptPathologyRequest({
            context: resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.accept', 'pathology-request'),
            eventId: event.eventId,
            requestId: event.payload.requestId,
          }),
        )
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'pathology.start-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        await runWithGate(
          {
            workspaceId: event.workspaceId,
            epoch: event.epoch,
            requestId: event.payload.requestId,
            requestKind: 'pathology',
          },
          () => diagnostics.startPathologyRequest({
            context: resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.start', 'pathology-request'),
            eventId: event.eventId,
            requestId: event.payload.requestId,
          }),
        )
        return { status: 'completed' }
      },
    }),
    registry.register({
      kind: 'pathology.report-request',
      schema: clinicalRequestPayloadSchema,
      ownerModuleId,
      handler: async (event) => {
        resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.report', 'pathology-request')
        const resolver = deps.getSimulationResolver()
        if (resolver?.resolvePathologyRequest === undefined) {
          return { status: 'completed' }
        }
        const outcome = await resolver.resolvePathologyRequest({
          attempt: event.attempt,
          epoch: event.epoch,
          requestId: event.payload.requestId,
          workspaceId: event.workspaceId,
        })
        if (outcome.kind === 'resolved') {
          try {
            const context = resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.report', 'pathology-request')
            diagnostics.reportPathologyRequest({
              context,
              eventId: event.eventId,
              requestId: event.payload.requestId,
              result: outcome.result,
            })
          } catch (error) {
            if (error instanceof IdentityError) throw error
            if (event.attempt < 3) return { status: 'retryable-failed' }
            diagnostics.failPathologyRequest({
              context: resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.fail', 'pathology-request'),
              error: { code: 'PATHOLOGY_RESULT_FAILED', message: 'The pathology result could not be produced' },
              eventId: event.eventId,
              requestId: event.payload.requestId,
            })
          }
          return { status: 'completed' }
        }
        if (outcome.kind === 'retryable') {
          return { status: 'retryable-failed' }
        }
        diagnostics.failPathologyRequest({
          context: resolveSystemActor(event, 'actor-pathology-system', 'pathology-request.fail', 'pathology-request'),
          error: outcome.error,
          eventId: event.eventId,
          requestId: event.payload.requestId,
        })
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
  ]
}
