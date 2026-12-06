import type { ClinMeshDatabase, ModuleDefinition } from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { ResearchIntelligenceService } from './application/research-intelligence-service.ts'
import { createResearchRouter } from './http/routes.ts'
import type { FetchLike } from './infra/connectors/types.ts'
import type { DnsLookupLike } from './infra/firecrawl-adapter.ts'
import { createLocalResearchSecretsPort } from './infra/local-file-secrets-port.ts'
import {
  RESEARCH_PORT,
  type ResearchGuidelineReadPort,
  type ResearchPort,
  type ResearchSecretsPort,
} from './ports.ts'

export const RESEARCH_MODULE_METADATA = {
  id: 'research',
  layer: 4,
  tier: 'optional',
  dependsOn: ['identity', 'data-governance'],
  ownedTables: [
    'research_evidence_record',
    'research_paper',
    'research_paper_collection',
    'research_source_config',
    'research_topic',
    'research_wiki_page',
  ],
  providesPorts: [RESEARCH_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export interface CreateResearchModuleOptions {
  readonly database: ClinMeshDatabase
  readonly runtimeDataDir?: string | undefined
  readonly guidelineReadPort?: ResearchGuidelineReadPort | undefined
  readonly secretsPort?: ResearchSecretsPort | undefined
  readonly fetchImpl?: FetchLike | undefined
  readonly dnsLookup?: DnsLookupLike | undefined
  readonly onAttach?: (port: ResearchPort) => void
  readonly onDetach?: () => void
}

export function createResearchModule(options: CreateResearchModuleOptions): ModuleDefinition {
  return {
    ...RESEARCH_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const secretsPort = options.secretsPort
        ?? (options.runtimeDataDir
          ? createLocalResearchSecretsPort({ runtimeDataDir: options.runtimeDataDir })
          : undefined)
      const service = new ResearchIntelligenceService({
        database: options.database,
        guidelineReadPort: options.guidelineReadPort,
        secretsPort,
        fetchImpl: options.fetchImpl,
        dnsLookup: options.dnsLookup,
      })
      context.ports.register(RESEARCH_PORT, service, { providerModuleId: 'research' })
      const router = createResearchRouter({ identity, research: service })
      context.mountRoutes('/', router)
      options.onAttach?.(service)
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Research & Guideline Intelligence (Unified Academic APIs + Offline Guidelines + Evidence/Wiki + Clinical Knowledge Firewall)',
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
