import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { BILLING_PORT } from '../billing/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { createDrgCnRouter } from './http/routes.ts'
import { DRG_CN_PORT, type DrgCnPort } from './ports.ts'

export interface CreateDrgCnModuleOptions {
  readonly drgCn: DrgCnPort
  readonly onAttach?: () => void
  readonly onDetach?: () => void
}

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

export function createDrgCnModule(options: CreateDrgCnModuleOptions): ModuleDefinition {
  return {
    ...DRG_CN_MODULE_METADATA,
    register(context) {
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const billing = context.ports.resolve(BILLING_PORT)

      try {
        billing.attachDrgReadPort(options.drgCn.materialEstimateReadPort)
        options.onAttach?.()
        context.ports.register(DRG_CN_PORT, options.drgCn, { providerModuleId: 'drg-cn' })

        if (context.ports.has(IDENTITY_PORT)) {
          const identity = context.ports.resolve(IDENTITY_PORT)
          context.mountRoutes('/', createDrgCnRouter({
            identity,
            drgCn: options.drgCn,
          }))
        }
      } catch (error) {
        try {
          options.onDetach?.()
        } catch {
          // Preserve registration error while unwinding partial attachment.
        }
        try {
          billing.detachDrgReadPort()
        } catch {
          // Preserve registration error while unwinding partial attachment.
        }
        try {
          options.drgCn.close()
        } catch {
          // Preserve registration error while unwinding partial attachment.
        }
        throw error
      }

      return {
        healthCheck: () => ({
          ok: true,
          message: 'CHS-DRG 3.0 optional module ready',
          details: {
            ownedTableCount: DRG_CN_OWNED_TABLES.length,
            rulesLoaded: options.drgCn.rules !== null,
          },
        }),
        shutdown: () => {
          try {
            options.onDetach?.()
          } finally {
            try {
              billing.detachDrgReadPort()
            } finally {
              options.drgCn.close()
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
      throw new Error('drgCnModule requires createDrgCnModule({ drgCn }) to supply a DrgCnPort implementation')
    }
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const billing = context.ports.resolve(BILLING_PORT)
    const drgCn = context.ports.resolve(DRG_CN_PORT)
    billing.attachDrgReadPort(drgCn.materialEstimateReadPort)
    if (context.ports.has(IDENTITY_PORT)) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.mountRoutes('/', createDrgCnRouter({ identity, drgCn }))
    }
    return {
      healthCheck: () => ({
        ok: true,
        message: 'CHS-DRG 3.0 optional module ready',
        details: {
          ownedTableCount: DRG_CN_OWNED_TABLES.length,
          rulesLoaded: drgCn.rules !== null,
        },
      }),
      shutdown: () => {
        billing.detachDrgReadPort()
        drgCn.close()
      },
    }
  },
}
