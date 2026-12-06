import type { ClinMeshDatabase, ModuleDefinition } from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { ComputeService, type ComputeServiceOptions } from './application/compute-service.ts'
import { createComputeRouter } from './http/routes.ts'
import { COMPUTE_PORT, type ComputePort } from './ports.ts'

export const COMPUTE_MODULE_METADATA = {
  id: 'compute',
  layer: 4,
  tier: 'optional',
  dependsOn: ['identity', 'data-governance'],
  ownedTables: [
    'compute_job',
    'compute_job_attempt',
    'compute_job_lease',
    'compute_provider_config',
  ],
  providesPorts: [COMPUTE_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export interface CreateComputeModuleOptions {
  readonly database: ClinMeshDatabase
  readonly runtimeDataDir: string
  readonly dataDir?: string
  readonly providers?: ComputeServiceOptions['providers']
  readonly recoverOnBoot?: boolean
  readonly onAttach?: (port: ComputePort) => void
  readonly onDetach?: () => void
}

export function createComputeModule(options: CreateComputeModuleOptions): ModuleDefinition {
  return {
    ...COMPUTE_MODULE_METADATA,
    async register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const service = new ComputeService({
        database: options.database,
        runtimeDataDir: options.runtimeDataDir,
        ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
        dataGovernance,
        ...(options.providers !== undefined ? { providers: options.providers } : {}),
      })

      if (options.recoverOnBoot !== false) {
        await service.recoverOrphanedJobs()
      }

      context.ports.register(COMPUTE_PORT, service, { providerModuleId: 'compute' })
      const router = createComputeRouter({ identity, compute: service })
      context.mountRoutes('/', router)
      options.onAttach?.(service)

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Unified Compute Job Runtime (Trusted SQL + Local uv/Python + Isolated Container)',
        }),
        shutdown: async () => {
          try {
            await service.close()
          } finally {
            options.onDetach?.()
          }
        },
      }
    },
  }
}
