import type { ModuleDefinition } from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { createLakehouseRouter } from './http/routes.ts'
import { LAKEHOUSE_PORT, type LakehousePort } from './ports.ts'

export interface CreateLakehouseModuleOptions {
  readonly lakehouse: LakehousePort
  readonly onAttach?: (port: LakehousePort) => void
  readonly onDetach?: () => void
}

const LAKEHOUSE_MODULE_METADATA = {
  id: 'lakehouse',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['data-governance'],
  ownedTables: [] as readonly string[],
  providesPorts: [LAKEHOUSE_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createLakehouseModule(options: CreateLakehouseModuleOptions): ModuleDefinition {
  return {
    ...LAKEHOUSE_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(DATA_GOVERNANCE_PORT)

      context.ports.register(LAKEHOUSE_PORT, options.lakehouse, { providerModuleId: 'lakehouse' })
      context.mountRoutes('/', createLakehouseRouter({
        identity,
        lakehouse: options.lakehouse,
      }))
      options.onAttach?.(options.lakehouse)

      return {
        healthCheck: async () => {
          const status = await options.lakehouse.getStatus()
          return {
            ok: true,
            message: `Lakehouse ready (${status.engineMode}, DuckDB ${status.duckdbVersion})`,
            details: {
              engineMode: status.engineMode,
              duckdbVersion: status.duckdbVersion,
              tableCount: status.tableCount,
              snapshotCount: status.snapshotCount,
            },
          }
        },
        shutdown: () => {
          try {
            options.lakehouse.close()
          } finally {
            options.onDetach?.()
          }
        },
      }
    },
  }
}

export const lakehouseModule: ModuleDefinition = {
  ...LAKEHOUSE_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(LAKEHOUSE_PORT)) {
      throw new Error('lakehouseModule requires createLakehouseModule({ lakehouse }) to supply a LakehousePort')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(DATA_GOVERNANCE_PORT)
    const lakehouse = context.ports.resolve(LAKEHOUSE_PORT)

    context.mountRoutes('/', createLakehouseRouter({
      identity,
      lakehouse,
    }))

    return {
      healthCheck: async () => {
        const status = await lakehouse.getStatus()
        return {
          ok: true,
          message: `Lakehouse ready (${status.engineMode}, DuckDB ${status.duckdbVersion})`,
          details: {
            engineMode: status.engineMode,
            duckdbVersion: status.duckdbVersion,
            tableCount: status.tableCount,
            snapshotCount: status.snapshotCount,
          },
        }
      },
      shutdown: () => {
        lakehouse.close()
      },
    }
  },
}
