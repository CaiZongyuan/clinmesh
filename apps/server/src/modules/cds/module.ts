import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { listGuidelineTopicDefinitions } from './application/guideline-topic-service.ts'
import { createCdsRouter } from './http/routes.ts'
import {
  CDS_GUIDELINE_TOPIC_PORT,
  CDS_PORT,
  type CdsPort,
} from './ports.ts'

export interface CreateCdsModuleOptions {
  readonly cds: CdsPort
}

const CDS_MODULE_METADATA = {
  id: 'cds',
  layer: 2,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  ownedTables: getTablesByOwner('cds'),
  providesPorts: [CDS_PORT, CDS_GUIDELINE_TOPIC_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createCdsModule(options: CreateCdsModuleOptions): ModuleDefinition {
  return {
    ...CDS_MODULE_METADATA,
    register(context) {
      context.ports.register(CDS_PORT, options.cds, { providerModuleId: 'cds' })
      context.ports.register(CDS_GUIDELINE_TOPIC_PORT, options.cds.guidelineTopics, {
        providerModuleId: 'cds',
      })

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)

      context.mountRoutes('/', createCdsRouter({
        identity,
        cds: options.cds,
      }))

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Clinical Decision Support module ready',
          details: {
            guidelineTopicCount: listGuidelineTopicDefinitions().length,
          },
        }),
      }
    },
  }
}

export const cdsModule: ModuleDefinition = {
  ...CDS_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(CDS_PORT)) {
      throw new Error('cdsModule requires createCdsModule({ cds }) to supply a CdsPort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const cds = context.ports.resolve(CDS_PORT)
    context.mountRoutes('/', createCdsRouter({ identity, cds }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Clinical Decision Support module ready',
        details: {
          guidelineTopicCount: listGuidelineTopicDefinitions().length,
        },
      }),
    }
  },
}
