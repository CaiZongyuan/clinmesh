import type { FetchLike, GuidelineCorpusAdapter } from '@clinmesh/retrieval'
import type { ClinMeshDatabase, ModuleDefinition } from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { RetrievalService } from './application/retrieval-service.ts'
import { createRetrievalRouter } from './http/routes.ts'
import { RETRIEVAL_PORT, type RetrievalPort } from './ports.ts'

export const RETRIEVAL_MODULE_METADATA = {
  id: 'retrieval',
  layer: 3,
  tier: 'domain',
  dependsOn: ['identity', 'data-governance'],
  ownedTables: [
    'retrieval_item_record',
    'retrieval_provider_setting',
    'retrieval_source',
  ],
  providesPorts: [RETRIEVAL_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export interface CreateRetrievalModuleOptions {
  readonly database: ClinMeshDatabase
  readonly indexDatabasePath?: string | undefined
  readonly guidelineCorpus?: GuidelineCorpusAdapter | undefined
  readonly fetchImpl?: FetchLike | undefined
  readonly now?: (() => Date) | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly onAttach?: (port: RetrievalPort) => void
  readonly onDetach?: () => void
}

export function createRetrievalModule(options: CreateRetrievalModuleOptions): ModuleDefinition {
  return {
    ...RETRIEVAL_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const service = new RetrievalService({
        database: options.database,
        dataGovernance,
        indexDatabasePath: options.indexDatabasePath,
        guidelineCorpus: options.guidelineCorpus,
        fetchImpl: options.fetchImpl,
        now: options.now,
        env: options.env,
      })
      context.ports.register(RETRIEVAL_PORT, service, {
        providerModuleId: 'retrieval',
      })
      const router = createRetrievalRouter({ identity, retrieval: service })
      context.mountRoutes('/', router)
      options.onAttach?.(service)
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Unified medical retrieval engine & SQLite FTS5 derived index',
        }),
        shutdown: () => {
          options.onDetach?.()
          service.close()
        },
      }
    },
  }
}
