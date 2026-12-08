import type { DrgRules } from '@clinmesh/contracts/drg'
import { loadDrgRules, loadReviewedDrgRules } from '../../infrastructure/reference-data/drg-rules-package.ts'
import {
  FatalModuleConfigurationError,
  getTablesByOwner,
  type ActorContext,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { BILLING_PORT } from '../billing/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { DrgCnService } from './application/drg-cn-service.ts'
import { createDrgCnRouter } from './http/routes.ts'
import {
  DRG_CN_PORT,
  type DrgAuxiliaryTaskPort,
  type DrgCnPort,
  type DrgInpatientContextPort,
  type DrgRuntimeContextPort,
} from './ports.ts'

export interface CreateDrgCnSelfAssembleOptions {
  readonly drgCn?: undefined
  readonly inpatientContext: DrgInpatientContextPort
  readonly runtimeContext: DrgRuntimeContextPort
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
  ownedTables: DRG_CN_OWNED_TABLES,
  providesPorts: [DRG_CN_PORT],
  consumesPorts: [HOSPITAL_CATALOG_PORT, BILLING_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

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

export function createDrgCnModule(options: CreateDrgCnModuleOptions): ModuleDefinition {
  return {
    ...DRG_CN_MODULE_METADATA,
    async register(context) {
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const billing = context.ports.resolve(BILLING_PORT)
      const identity = context.ports.tryResolve(IDENTITY_PORT)

      let drgCn: DrgCnPort
      let notifyAttach: () => void

      if (options.drgCn !== undefined) {
        drgCn = options.drgCn
        const injected = options.drgCn
        notifyAttach = () => {
          options.onAttach?.(injected)
        }
      } else {
        const database = context.unitOfWork?.database
        const commands = context.commands ?? context.unitOfWork?.commands
        if (database === undefined || commands === undefined) {
          throw new Error('drg-cn module self-assembly requires kernel unitOfWork (database) and commands')
        }
        const rules = await resolveDrgRules(options)
        const service = new DrgCnService({
          database,
          commands,
          inpatientContext: options.inpatientContext,
          runtimeContext: options.runtimeContext,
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
          ...(options.auxiliaryTasks === undefined ? {} : { auxiliaryTasks: options.auxiliaryTasks }),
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
      return {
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

export const drgCnModule: ModuleDefinition = {
  ...DRG_CN_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(DRG_CN_PORT)) {
      throw new Error('drgCnModule requires createDrgCnModule(...) to supply self-assembly context or a DrgCnPort implementation')
    }
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const billing = context.ports.resolve(BILLING_PORT)
    const drgCn = context.ports.resolve(DRG_CN_PORT)
    let billingAttached = false
    try {
      billing.attachDrgReadPort(drgCn.materialEstimateReadPort)
      billingAttached = true
      const identity = context.ports.tryResolve(IDENTITY_PORT)
      if (identity !== undefined) {
        context.mountRoutes('/', createDrgCnRouter({ identity, drgCn }))
      }
    } catch (error) {
      if (billingAttached) {
        try {
          billing.detachDrgReadPort()
        } catch {
          // Preserve registration error while unwinding partial attachment.
        }
      }
      throw error
    }
    let closed = false
    return {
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
        try {
          billing.detachDrgReadPort()
        } finally {
          drgCn.close()
        }
      },
    }
  },
}
