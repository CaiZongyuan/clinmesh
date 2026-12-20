import type { DrgRules } from '@clinmesh/contracts/drg'
import { z } from 'zod'
import { loadDrgRules, loadReviewedDrgRules } from '../../infrastructure/reference-data/drg-rules-package.ts'
import { OutboxRepository } from '../../infrastructure/sqlite/outbox-repository.ts'
import {
  CommandTransaction,
  createAttachablePort,
  createDisabledPortProxy,
  FatalModuleConfigurationError,
  getTablesByOwner,
  KERNEL_MODEL_EXECUTION_PORT,
  type ActorContext,
  type KernelModelExecutionPort,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { BILLING_PORT } from '../billing/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { ACCESS_JUDGMENT_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import {
  INPATIENT_DRG_BRIDGE_PORT,
  INPATIENT_DRG_CONTEXT_PORT,
  type InpatientDrgBridgePort,
} from '../inpatient/ports.ts'
import {
  PHARMACY_DRG_ORDER_REVIEW_PORT,
  type PharmacyDrgOrderReviewPort,
} from '../pharmacy/ports.ts'
import { DrgCnService } from './application/drg-cn-service.ts'
import { createDrgCnRouter } from './http/routes.ts'
import { createDrgAccessContributor } from './infra/drg-access-contributor.ts'
import {
  DRG_CN_PORT,
  type DrgAuxiliaryTaskPort,
  type DrgCnPort,
  type DrgInpatientContextPort,
  type DrgRuntimeContextPort,
} from './ports.ts'

export interface CreateDrgCnSelfAssembleOptions {
  readonly drgCn?: undefined
  readonly inpatientContext?: DrgInpatientContextPort | undefined
  readonly runtimeContext?: DrgRuntimeContextPort | undefined
  readonly rules?: DrgRules | null | undefined
  readonly rulesDirectory?: string | undefined
  readonly rulesReviewPath?: string | undefined
  readonly activeReferenceReleaseId?: string | undefined
  readonly followupContextStatus?: ((context: ActorContext) => 'active' | 'inactive' | 'superseded') | undefined
  readonly explanationContextStatus?: ((
    context: ActorContext,
    operations: readonly string[],
  ) => 'active' | 'inactive' | 'superseded') | undefined
  readonly auxiliaryTasks?: DrgAuxiliaryTaskPort | undefined
  readonly onAttach?: (drgCn: DrgCnService) => void
  readonly onDetach?: () => void
}

export interface CreateDrgCnInjectedOptions {
  readonly drgCn: DrgCnPort
  readonly onAttach?: (drgCn: DrgCnPort) => void
  readonly onDetach?: () => void
}

export type CreateDrgCnModuleOptions = CreateDrgCnSelfAssembleOptions | CreateDrgCnInjectedOptions

const DRG_CN_OWNED_TABLES = getTablesByOwner('billing', { subModule: 'drg-cn' })

const DRG_CN_MODULE_METADATA = {
  id: 'drg-cn',
  layer: 2,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['hospital-catalog', 'billing'],
  optionalConsumes: ['inpatient'],
  ownedTables: DRG_CN_OWNED_TABLES,
  providesPorts: [
    DRG_CN_PORT,
    INPATIENT_DRG_BRIDGE_PORT,
    PHARMACY_DRG_ORDER_REVIEW_PORT,
  ],
  consumesPorts: [HOSPITAL_CATALOG_PORT, BILLING_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createDisabledDrgInpatientContext(): DrgInpatientContextPort {
  return createDisabledPortProxy<DrgInpatientContextPort>(INPATIENT_DRG_CONTEXT_PORT.id, 'inpatient')
}

function createDisabledDrgAuxiliaryTasks(): DrgAuxiliaryTaskPort {
  return {
    readIntraoperativeReview() {
      return { intraoperativePlans: [], intraoperativeReviews: [] }
    },
    refreshIntraoperativeReviews() {},
    async tryProcessDelegatedEvent() {
      return undefined
    },
  }
}

function createInpatientDrgBridge(drgCn: DrgCnPort): InpatientDrgBridgePort {
  return {
    freezeForArchive: (recordRevision, snapshot) => drgCn.freezeForArchive(recordRevision, snapshot),
    readFollowupState: (context, admissionId) => drgCn.readFollowupState(context, admissionId),
    currentFollowup: taskId => drgCn.currentFollowup(taskId),
    listActiveFollowupTaskIds: (workspaceId, epoch) => drgCn.listActiveFollowupTaskIds(workspaceId, epoch),
    listAgentAnalyses: (workspaceId, epoch, taskId) => drgCn.listAgentAnalyses(workspaceId, epoch, taskId),
    findAuxiliaryAnalysis: (workspaceId, epoch, taskId, analysisId) =>
      drgCn.findAuxiliaryAnalysis(workspaceId, epoch, taskId, analysisId),
    listAuxiliaryAnalysesByKind: (context, admissionId, kind) =>
      drgCn.listAuxiliaryAnalysesByKind(context, admissionId, kind),
    findLatestSurgeryRequestReasonTaskId: (context, admissionId, actorId, practitionerRoleId) =>
      drgCn.findLatestSurgeryRequestReasonTaskId(context, admissionId, actorId, practitionerRoleId),
    ownsAuxiliaryAnalysisTask: (workspaceId, epoch, taskId, kind) =>
      drgCn.ownsAuxiliaryAnalysisTask(workspaceId, epoch, taskId, kind),
    hasIntraoperativeReviewForMaterialUse: (context, admissionId, materialUseId) =>
      drgCn.hasIntraoperativeReviewForMaterialUse(context, admissionId, materialUseId),
    insertAuxiliaryAnalysis: input => drgCn.insertAuxiliaryAnalysis(input),
    updateAuxiliaryAnalysis: input => drgCn.updateAuxiliaryAnalysis(input),
    processDrgAgentEvent: (event, options) => drgCn.processAgentEvent(event, options),
  }
}

async function resolveDrgRules(options: CreateDrgCnSelfAssembleOptions): Promise<DrgRules | null> {
  if (options.rules !== undefined) return options.rules
  if (options.rulesDirectory === undefined) {
    if (options.rulesReviewPath !== undefined) {
      throw new FatalModuleConfigurationError(
        'drg-cn',
        'DRG rules configuration failed fail-closed validation: rulesReviewPath was configured without rulesDirectory',
      )
    }
    return null
  }
  try {
    if (options.rulesReviewPath === undefined) {
      return await loadDrgRules(options.rulesDirectory)
    }
    return await loadReviewedDrgRules({
      directory: options.rulesDirectory,
      reviewPath: options.rulesReviewPath,
      referenceReleaseId: options.activeReferenceReleaseId,
    })
  } catch (error) {
    if (error instanceof FatalModuleConfigurationError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new FatalModuleConfigurationError(
      'drg-cn',
      `DRG rules configuration failed fail-closed validation: ${detail}`,
      { cause: error },
    )
  }
}

export function createDrgCnModule(options: CreateDrgCnModuleOptions = {}): ModuleDefinition {
  return {
    ...DRG_CN_MODULE_METADATA,
    async register(context) {
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const billing = context.ports.resolve(BILLING_PORT)
      const identity = context.ports.tryResolve(IDENTITY_PORT)

      let drgCn: DrgCnPort
      let notifyAttach: () => void
      let attachableInpatientContext: ReturnType<typeof createAttachablePort<DrgInpatientContextPort>> | undefined
      let attachableAuxiliaryTasks: ReturnType<typeof createAttachablePort<DrgAuxiliaryTaskPort>> | undefined
      let modelExecutionRef: KernelModelExecutionPort | undefined

      if (options.drgCn !== undefined) {
        drgCn = options.drgCn
        const injected = options.drgCn
        notifyAttach = () => {
          options.onAttach?.(injected)
        }
      } else {
        const database = context.unitOfWork?.database
        const rootFhir = context.fhir ?? context.unitOfWork?.fhir
        const commands = context.commands ?? context.unitOfWork?.commands
        if (database === undefined || commands === undefined || rootFhir === undefined) {
          throw new Error('drg-cn module self-assembly requires kernel unitOfWork (database, fhir) and commands')
        }
        const fhir = rootFhir.forModule('drg-cn')
        const rules = await resolveDrgRules(options)
        const outboxRepo = new OutboxRepository(database)

        let inpatientContext: DrgInpatientContextPort
        if (options.inpatientContext !== undefined) {
          inpatientContext = options.inpatientContext
        } else {
          attachableInpatientContext = createAttachablePort<DrgInpatientContextPort>(
            createDisabledDrgInpatientContext(),
          )
          inpatientContext = attachableInpatientContext.port
        }

        let auxiliaryTasks: DrgAuxiliaryTaskPort
        if (options.auxiliaryTasks !== undefined) {
          auxiliaryTasks = options.auxiliaryTasks
        } else {
          attachableAuxiliaryTasks = createAttachablePort<DrgAuxiliaryTaskPort>(
            createDisabledDrgAuxiliaryTasks(),
          )
          auxiliaryTasks = attachableAuxiliaryTasks.port
        }

        const runtimeContext: DrgRuntimeContextPort = options.runtimeContext ?? {
          transaction<T>(work: () => T): T {
            return database.driver.transaction(work)()
          },
          hasPendingModelTaskStep(workspaceId, epoch, taskId) {
            return modelExecutionRef?.hasPendingModelTaskStep(workspaceId, taskId, epoch) ?? false
          },
          requeueOrEnqueueOutbox(input) {
            if (input.transaction !== undefined) {
              input.transaction.enqueue({
                kind: input.kind,
                dedupKey: input.dedupKey,
                payload: input.payload,
              })
              return
            }
            const existingEventId = outboxRepo.findEventIdByDedupKey(
              input.context.workspaceId,
              input.context.epoch,
              input.kind,
              input.dedupKey,
            )
            if (existingEventId !== undefined) {
              outboxRepo.requeueTerminalEvent(
                input.context.workspaceId,
                input.context.epoch,
                existingEventId,
                new Date().toISOString(),
              )
              return
            }
            new CommandTransaction(database, fhir, input.context, () => new Date()).enqueue({
              kind: input.kind,
              dedupKey: input.dedupKey,
              payload: input.payload,
            })
          },
          requeueOutboxIfTerminal(input) {
            outboxRepo.requeueTerminalEventByDedupKey(
              input.workspaceId,
              input.epoch,
              input.kind,
              input.dedupKey,
              new Date().toISOString(),
            )
          },
        }

        const service = new DrgCnService({
          database,
          commands,
          inpatientContext,
          runtimeContext,
          billing,
          rules,
          followupContextStatus: options.followupContextStatus ?? (
            identity === undefined
              ? () => 'inactive'
              : actor => identity.modelTaskContextStatus(actor)
          ),
          explanationContextStatus: options.explanationContextStatus ?? (
            identity === undefined
              ? () => 'inactive'
              : (actor, operations) => identity.modelTaskContextStatus(actor, operations)
          ),
          auxiliaryTasks,
        })
        drgCn = service
        notifyAttach = () => {
          options.onAttach?.(service)
        }
      }

      let billingAttached = false
      let hostAttached = false
      try {
        billing.attachDrgReadPort(drgCn.materialEstimateReadPort)
        billingAttached = true
        notifyAttach()
        hostAttached = true
        context.ports.register(DRG_CN_PORT, drgCn, { providerModuleId: 'drg-cn' })
        context.ports.register(INPATIENT_DRG_BRIDGE_PORT, createInpatientDrgBridge(drgCn), {
          providerModuleId: 'drg-cn',
        })
        const drgOrderReviewPort: PharmacyDrgOrderReviewPort = {
          assertOrderReview: (actor, admissionId, selection, expectedDrgFingerprint) =>
            drgCn.assertOrderReview(actor, admissionId, selection, expectedDrgFingerprint),
        }
        context.ports.register(PHARMACY_DRG_ORDER_REVIEW_PORT, drgOrderReviewPort, {
          providerModuleId: 'drg-cn',
        })

        context.outbox.declareMissingConsumerPolicy({
          kind: 'inpatient.drg.agent.analyze',
          ownerModuleId: 'drg-cn',
          consumerModuleId: 'agent-runtime',
          strategy: 'ack-and-audit-ignored',
          reason: 'Module agent-runtime is disabled; inpatient DRG/surgery agent analysis outbox events are acknowledged and audited without retry backlog',
        })
        context.outbox.register({
          kind: 'inpatient.drg.followup',
          schema: z.unknown(),
          ownerModuleId: 'drg-cn',
          handler: event => drgCn.processFollowupEvent(event),
        })

        if (identity !== undefined) {
          context.mountRoutes('/', createDrgCnRouter({
            identity,
            drgCn,
          }))
        }
      } catch (error) {
        if (hostAttached) {
          try {
            options.onDetach?.()
          } catch {
            // Preserve registration error while unwinding partial attachment.
          }
        }
        if (billingAttached) {
          try {
            billing.detachDrgReadPort()
          } catch {
            // Preserve registration error while unwinding partial attachment.
          }
        }
        try {
          drgCn.close()
        } catch {
          // Preserve registration error while unwinding partial attachment.
        }
        throw error
      }

      let closed = false
      let unregisterAccessContributor: (() => void) | undefined
      return {
        link(linkContext) {
          unregisterAccessContributor?.()
          const db = context.unitOfWork?.database
          unregisterAccessContributor = db === undefined
            ? undefined
            : linkContext.ports
                .tryResolve(ACCESS_JUDGMENT_PORT)
                ?.registerTaskContributor(createDrgAccessContributor(db))
          modelExecutionRef = linkContext.ports.tryResolve(KERNEL_MODEL_EXECUTION_PORT)
          if (attachableInpatientContext !== undefined && linkContext.isModuleEnabled('inpatient')) {
            const inpatientDrgContext = linkContext.ports.tryResolve(INPATIENT_DRG_CONTEXT_PORT)
            if (inpatientDrgContext !== undefined) {
              attachableInpatientContext.attach(inpatientDrgContext)
              attachableAuxiliaryTasks?.attach({
                readIntraoperativeReview: (actor, admissionId) =>
                  inpatientDrgContext.readIntraoperativeReview(actor, admissionId),
                refreshIntraoperativeReviews: (workspaceId, epoch, preloadedTaskIds) =>
                  inpatientDrgContext.refreshIntraoperativeReviews(workspaceId, epoch, preloadedTaskIds),
                tryProcessDelegatedEvent: async () => undefined,
              })
            }
          }
        },
        healthCheck: () => ({
          ok: true,
          message: 'CHS-DRG 3.0 optional module ready',
          details: {
            ownedTableCount: DRG_CN_OWNED_TABLES.length,
            rulesLoaded: drgCn.rules !== null,
          },
        }),
        close: () => {
          if (closed) return
          closed = true
          unregisterAccessContributor?.()
          unregisterAccessContributor = undefined
          modelExecutionRef = undefined
          attachableInpatientContext?.detach()
          attachableAuxiliaryTasks?.detach()
          try {
            options.onDetach?.()
          } finally {
            try {
              billing.detachDrgReadPort()
            } finally {
              drgCn.close()
            }
          }
        },
      }
    },
  }
}

export const drgCnModule: ModuleDefinition = createDrgCnModule()
