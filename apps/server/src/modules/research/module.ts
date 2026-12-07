import type { ClinMeshDatabase, ModuleDefinition } from '../../kernel/index.ts'
import { ANALYTICS_PORT } from '../analytics/ports.ts'
import { AUTOMATION_PORT } from '../automation/ports.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { RETRIEVAL_PORT } from '../retrieval/ports.ts'
import type { IsolatedResearchReviewerLlmPort } from './application/independent-verifier-service.ts'
import { ResearchIntelligenceService } from './application/research-intelligence-service.ts'
import { ResearchRadarService } from './application/research-radar-service.ts'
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
  dependsOn: ['identity', 'data-governance', 'analytics'],
  ownedTables: [
    'research_actor_feed_item',
    'research_digest',
    'research_evidence_record',
    'research_experiment',
    'research_model_registry',
    'research_paper',
    'research_paper_collection',
    'research_project',
    'research_source_config',
    'research_subscription',
    'research_topic',
    'research_wiki_page',
  ],
  providesPorts: [RESEARCH_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT, ANALYTICS_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export interface CreateResearchModuleOptions {
  readonly database: ClinMeshDatabase
  readonly runtimeDataDir?: string | undefined
  readonly guidelineReadPort?: ResearchGuidelineReadPort | undefined
  readonly secretsPort?: ResearchSecretsPort | undefined
  readonly layer2Reviewer?: IsolatedResearchReviewerLlmPort | undefined
  readonly fetchImpl?: FetchLike | undefined
  readonly dnsLookup?: DnsLookupLike | undefined
  readonly onAttach?: (port: ResearchPort) => void
  readonly onDetach?: () => void
}

export function createResearchModule(options: CreateResearchModuleOptions): ModuleDefinition {
  return {
    ...RESEARCH_MODULE_METADATA,
    async register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const dataGovernance = context.ports.has(DATA_GOVERNANCE_PORT)
        ? context.ports.resolve(DATA_GOVERNANCE_PORT)
        : undefined
      const analytics = context.ports.has(ANALYTICS_PORT)
        ? context.ports.resolve(ANALYTICS_PORT)
        : undefined
      const retrieval = context.ports.has(RETRIEVAL_PORT)
        ? context.ports.resolve(RETRIEVAL_PORT)
        : undefined
      const automation = context.ports.has(AUTOMATION_PORT)
        ? context.ports.resolve(AUTOMATION_PORT)
        : undefined
      const secretsPort = options.secretsPort
        ?? (options.runtimeDataDir
          ? createLocalResearchSecretsPort({ runtimeDataDir: options.runtimeDataDir })
          : undefined)
      const service = new ResearchIntelligenceService({
        database: options.database,
        dataGovernance,
        analytics,
        layer2Reviewer: options.layer2Reviewer,
        guidelineReadPort: options.guidelineReadPort,
        secretsPort,
        fetchImpl: options.fetchImpl,
        dnsLookup: options.dnsLookup,
      })
      const radar = new ResearchRadarService({
        database: options.database,
        retrieval,
        automation,
      })
      radar.registerAutomationHandlers()

      // Provision out-of-the-box starter clinical frontier, library, PICO evidence, and wiki note
      // for the demo workspace so clinicians never land on blank pages (idempotent).
      try {
        service.seedStarterEvidenceAndNotes('workspace-demo')
      } catch {
        // Non-fatal in minimal test databases without full schema
      }
      if (retrieval && automation) {
        const starterActors = [
          {
            actorId: 'actor-outpatient-doctor',
            workspaceId: 'workspace-demo',
            epoch: 'epoch-1',
            roleCode: 'outpatient-doctor' as const,
            displayName: '合成门诊医生',
          },
          {
            actorId: 'actor-inpatient-doctor',
            workspaceId: 'workspace-demo',
            epoch: 'epoch-1',
            roleCode: 'inpatient-doctor' as const,
            displayName: '合成住院医生',
          },
          {
            actorId: 'actor-administrator',
            workspaceId: 'workspace-demo',
            epoch: 'epoch-1',
            roleCode: 'administrator' as const,
            displayName: '合成管理员',
          },
        ]
        for (const actor of starterActors) {
          try {
            await radar.bootstrapDefaultSubscriptions(actor)
          } catch {
            // Non-fatal if automation/retrieval tables are mocked
          }
        }
      }

      service.radar = radar
      context.ports.register(RESEARCH_PORT, service, { providerModuleId: 'research' })
      const router = createResearchRouter({ identity, research: service, radar })
      context.mountRoutes('/', router)
      options.onAttach?.(service)
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Research & Guideline Intelligence + Research Studio (Immutable Research Bundles + Two-Layer Independent Verifier + Clinical Knowledge Firewall)',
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
