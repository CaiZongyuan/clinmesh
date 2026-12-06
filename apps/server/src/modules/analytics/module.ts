import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { BlobStorePort } from '@clinmesh/data-foundation/storage'
import type { ModuleDefinition } from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { AnalyticsService } from './application/analytics-service.ts'
import { createAnalyticsRouter } from './http/routes.ts'
import {
  ANALYTICS_PORT,
  type AnalyticsPort,
  type AnalyticsReadPort,
} from './ports.ts'

export const ANALYTICS_MODULE_METADATA = {
  id: 'analytics',
  layer: 3,
  tier: 'domain',
  dependsOn: ['identity', 'data-governance'],
  ownedTables: [],
  providesPorts: [ANALYTICS_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export interface CreateAnalyticsModuleOptions {
  readonly runtimeDataDir: string
  readonly dataDir?: string | undefined
  readonly readPort: AnalyticsReadPort
  readonly catalogStore?: DataCatalogStore | undefined
  readonly blobStore?: BlobStorePort | undefined
  readonly protectedPaths?: readonly string[] | undefined
  readonly maxConcurrentReads?: number | undefined
  readonly mosaicTimeoutMs?: number | undefined
  readonly onAttach?: (port: AnalyticsPort) => void
  readonly onDetach?: () => void
}

export function createAnalyticsModule(options: CreateAnalyticsModuleOptions): ModuleDefinition {
  return {
    ...ANALYTICS_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const service = new AnalyticsService({
        runtimeDataDir: options.runtimeDataDir,
        dataDir: options.dataDir ?? dataGovernance.dataDir,
        catalogStore: options.catalogStore ?? dataGovernance.catalog,
        blobStore: options.blobStore ?? dataGovernance.blobStore,
        dataGovernance,
        readPort: options.readPort,
        protectedPaths: options.protectedPaths,
        maxConcurrentReads: options.maxConcurrentReads,
        mosaicTimeoutMs: options.mosaicTimeoutMs,
      })
      context.ports.register(ANALYTICS_PORT, service, {
        providerModuleId: 'analytics',
      })
      const router = createAnalyticsRouter({ identity, analytics: service })
      context.mountRoutes('/', router)
      options.onAttach?.(service)
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Shared DuckDB Neo Analytics Gateway (Read/Write Split + Watermark Cache + Perspective Virtual Server + Sandboxed Mosaic)',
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
