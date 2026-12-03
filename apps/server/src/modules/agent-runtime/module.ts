import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { CASE_SIMULATION_PORT } from '../case-simulation/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { INPATIENT_PORT } from '../inpatient/ports.ts'
import { OUTPATIENT_PORT } from '../outpatient/ports.ts'
import { createAgentRuntimeRouter } from './http/routes.ts'
import { AGENT_RUNTIME_PORT, type AgentRuntimePort } from './ports.ts'

export interface CreateAgentRuntimeModuleOptions {
  readonly agentRuntime: AgentRuntimePort
  readonly closeOnShutdown?: boolean
}

const AGENT_RUNTIME_OWNED_TABLES = getTablesByOwner('agent-runtime')

const AGENT_RUNTIME_MODULE_METADATA = {
  id: 'agent-runtime',
  layer: 4,
  tier: 'domain',
  dependsOn: ['identity', 'hospital-catalog', 'outpatient', 'inpatient', 'case-simulation'],
  ownedTables: AGENT_RUNTIME_OWNED_TABLES,
  providesPorts: [AGENT_RUNTIME_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT, OUTPATIENT_PORT, INPATIENT_PORT, CASE_SIMULATION_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createAgentRuntimeModule(options: CreateAgentRuntimeModuleOptions): ModuleDefinition {
  const closeOnShutdown = options.closeOnShutdown ?? true
  return {
    ...AGENT_RUNTIME_MODULE_METADATA,
    register(context) {
      context.ports.register(AGENT_RUNTIME_PORT, options.agentRuntime, {
        providerModuleId: 'agent-runtime',
      })

      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)
      context.ports.resolve(OUTPATIENT_PORT)
      context.ports.resolve(INPATIENT_PORT)
      context.ports.resolve(CASE_SIMULATION_PORT)

      context.mountRoutes('/', createAgentRuntimeRouter({
        identity,
        agentRuntime: options.agentRuntime,
      }))

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Agent runtime module ready',
          details: {
            ownedTableCount: AGENT_RUNTIME_OWNED_TABLES.length,
            artifactsEnabled: options.agentRuntime.artifacts !== undefined,
            openArtifactEnabled: options.agentRuntime.openArtifact !== undefined,
            modelUsageEnabled: options.agentRuntime.modelUsage !== undefined,
          },
        }),
        shutdown: async () => {
          if (closeOnShutdown) {
            await options.agentRuntime.close()
          }
        },
      }
    },
  }
}

export const agentRuntimeModule: ModuleDefinition = {
  ...AGENT_RUNTIME_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(AGENT_RUNTIME_PORT)) {
      throw new Error('agentRuntimeModule requires createAgentRuntimeModule({ agentRuntime }) to supply an AgentRuntimePort implementation')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    context.ports.resolve(OUTPATIENT_PORT)
    context.ports.resolve(INPATIENT_PORT)
    context.ports.resolve(CASE_SIMULATION_PORT)
    const agentRuntime = context.ports.resolve(AGENT_RUNTIME_PORT)

    context.mountRoutes('/', createAgentRuntimeRouter({
      identity,
      agentRuntime,
    }))

    return {
      healthCheck: () => ({
        ok: true,
        message: 'Agent runtime module ready',
        details: {
          ownedTableCount: AGENT_RUNTIME_OWNED_TABLES.length,
          artifactsEnabled: agentRuntime.artifacts !== undefined,
          openArtifactEnabled: agentRuntime.openArtifact !== undefined,
          modelUsageEnabled: agentRuntime.modelUsage !== undefined,
        },
      }),
      shutdown: async () => {
        await agentRuntime.close()
      },
    }
  },
}
