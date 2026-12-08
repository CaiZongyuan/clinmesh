import {
  getTableOwnership,
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { createBillingRouter } from './http/routes.ts'
import { BILLING_PORT, type BillingPort } from './ports.ts'

export interface CreateBillingModuleOptions {
  readonly billing: BillingPort
  readonly closeOnShutdown?: boolean
}

const BILLING_OWNED_TABLES = getTablesByOwner('billing').filter(
  (tableName) => getTableOwnership(tableName)?.subModule === undefined,
)

const BILLING_MODULE_METADATA = {
  id: 'billing',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  ownedTables: BILLING_OWNED_TABLES,
  providesPorts: [BILLING_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createBillingModule(options: CreateBillingModuleOptions): ModuleDefinition {
  return {
    ...BILLING_MODULE_METADATA,
    register(context) {
      context.ports.register(BILLING_PORT, options.billing, { providerModuleId: 'billing' })

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)

      context.mountRoutes('/', createBillingRouter({
        identity,
        billing: options.billing,
      }))

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Billing module ready',
          details: {
            ownedTableCount: BILLING_OWNED_TABLES.length,
          },
        }),
        shutdown: () => {
          if (options.closeOnShutdown !== false) {
            options.billing.close()
          }
        },
      }
    },
  }
}

export const billingModule: ModuleDefinition = {
  ...BILLING_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(BILLING_PORT)) {
      throw new Error('billingModule requires createBillingModule({ billing }) to supply a BillingPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const billing = context.ports.resolve(BILLING_PORT)
    context.mountRoutes('/', createBillingRouter({ identity, billing }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Billing module ready',
        details: {
          ownedTableCount: BILLING_OWNED_TABLES.length,
        },
      }),
      shutdown: () => {
        billing.close()
      },
    }
  },
}
