import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { ClinMeshDatabase, ModuleDefinition } from '../../kernel/index.ts'
import { ANALYTICS_PORT, type AnalyticsPort } from '../analytics/ports.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { RETRIEVAL_PORT } from '../retrieval/ports.ts'
import { ApplicationsService } from './application/applications-service.ts'
import { createApplicationsRouter } from './http/routes.ts'
import { APPLICATIONS_PORT, type ApplicationsPort, type ApplicationsReadPort } from './ports.ts'

export const APPLICATIONS_MODULE_METADATA = {
  id: 'applications',
  layer: 4,
  tier: 'optional',
  dependsOn: ['identity', 'data-governance', 'analytics'],
  ownedTables: ['app_definition', 'app_version', 'app_telemetry_event'],
  providesPorts: [APPLICATIONS_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT, ANALYTICS_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export interface CreateApplicationsModuleOptions {
  readonly database: ClinMeshDatabase
  readonly runtimeDataDir: string
  readonly catalogStore?: DataCatalogStore | undefined
  readonly readPort: ApplicationsReadPort
  readonly analytics?: AnalyticsPort | undefined
  readonly onAttach?: (port: ApplicationsPort) => void
  readonly onDetach?: () => void
}

export function createApplicationsModule(options: CreateApplicationsModuleOptions): ModuleDefinition {
  return {
    ...APPLICATIONS_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const analytics = options.analytics
        ?? (context.ports.has(ANALYTICS_PORT) ? context.ports.resolve(ANALYTICS_PORT) : undefined)
      const service = new ApplicationsService({
        database: options.database,
        runtimeDataDir: options.runtimeDataDir,
        catalogStore: options.catalogStore,
        readPort: options.readPort,
        analytics,
      })
      if (context.ports.has(RETRIEVAL_PORT)) {
        const retrieval = context.ports.resolve(RETRIEVAL_PORT)
        service.attachRetrievalBridge({
          search: (actor, input) => retrieval.search(actor, input as never),
          getItemSection: (actor, itemId, locator) => retrieval.getItemSection(actor, itemId, locator),
        })
      }
      context.ports.register(APPLICATIONS_PORT, service, { providerModuleId: 'applications' })
      const router = createApplicationsRouter({ identity, applications: service })
      context.mountRoutes('/', router)
      options.onAttach?.(service)
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Agent-native Application Platform (Host-Native + Shared Analytics Gateway + esbuild TSX Sandbox)',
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
