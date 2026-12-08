import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { createDataGovernanceRouter } from './http/routes.ts'
import {
  DATA_GOVERNANCE_PORT,
  type DataGovernancePort,
} from './ports.ts'

export interface CreateDataGovernanceModuleOptions {
  readonly dataGovernance: DataGovernancePort
  readonly syncOnBoot?: boolean
  readonly closeOnShutdown?: boolean
}

const DATA_GOVERNANCE_MODULE_METADATA = {
  id: 'data-governance',
  layer: 1,
  tier: 'core',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  ownedTables: getTablesByOwner('data-governance'),
  providesPorts: [DATA_GOVERNANCE_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createDataGovernanceModule(options: CreateDataGovernanceModuleOptions): ModuleDefinition {
  return {
    ...DATA_GOVERNANCE_MODULE_METADATA,
    register(context) {
      context.ports.register(DATA_GOVERNANCE_PORT, options.dataGovernance, {
        providerModuleId: 'data-governance',
      })

      // Ensure dependent L1 ports are resolved.
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)

      if (options.syncOnBoot !== false) {
        options.dataGovernance.syncCatalog()
      }

      context.mountRoutes('/', createDataGovernanceRouter({
        identity,
        dataGovernance: options.dataGovernance,
      }))

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Data governance catalog and assembly store ready',
          details: {
            assetCount: options.dataGovernance.listAssets().length,
          },
        }),
        shutdown: () => {
          if (options.closeOnShutdown !== false) {
            options.dataGovernance.close()
          }
        },
      }
    },
  }
}

export const dataGovernanceModule: ModuleDefinition = {
  ...DATA_GOVERNANCE_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(DATA_GOVERNANCE_PORT)) {
      throw new Error(
        'dataGovernanceModule requires createDataGovernanceModule({ dataGovernance }) to supply a DataGovernancePort',
      )
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
    context.mountRoutes('/', createDataGovernanceRouter({ identity, dataGovernance }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Data governance catalog ready',
      }),
      shutdown: () => {
        dataGovernance.close()
      },
    }
  },
}
