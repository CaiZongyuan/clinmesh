import type { ModuleDefinition } from '../../kernel/index.ts'
import { AGENT_RUNTIME_PORT } from '../agent-runtime/ports.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { LAKEHOUSE_PORT } from '../lakehouse/ports.ts'
import type { AgentMirageService } from './application/agent-mirage-service.ts'
import { createAgentMirageRouter } from './http/routes.ts'
import { AGENT_MIRAGE_PORT, type AgentMiragePort } from './ports.ts'

export interface CreateAgentMirageModuleOptions {
  readonly agentMirage: AgentMirageService
  readonly onAttach?: (port: AgentMiragePort) => void
  readonly onDetach?: () => void
}

const AGENT_MIRAGE_MODULE_METADATA = {
  id: 'agent-mirage',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox'],
  requires: ['data-governance', 'agent-runtime'],
  optionalConsumes: ['lakehouse'],
  ownedTables: [] as readonly string[],
  providesPorts: [AGENT_MIRAGE_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT, AGENT_RUNTIME_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createAgentMirageModule(options: CreateAgentMirageModuleOptions): ModuleDefinition {
  return {
    ...AGENT_MIRAGE_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(DATA_GOVERNANCE_PORT)
      context.ports.resolve(AGENT_RUNTIME_PORT)

      options.agentMirage.attachLakehouseResolver(() => (
        context.ports.has(LAKEHOUSE_PORT)
          ? context.ports.resolve(LAKEHOUSE_PORT)
          : undefined
      ))

      context.ports.register(AGENT_MIRAGE_PORT, options.agentMirage, {
        providerModuleId: 'agent-mirage',
      })
      context.mountRoutes('/', createAgentMirageRouter({
        identity,
        agentMirage: options.agentMirage,
      }))
      options.onAttach?.(options.agentMirage)

      return {
        healthCheck: () => {
          const status = options.agentMirage.getStatus()
          return {
            ok: true,
            message: `Agent Mirage ready (${status.mounts.length} mounts, lakehouse=${status.lakehouseAttached ? 'attached' : 'inactive'})`,
            details: {
              mounts: [...status.mounts],
              virtualCli: status.virtualCli,
              lakehouseAttached: status.lakehouseAttached,
              operationClientAttached: status.operationClientAttached,
            },
          }
        },
        shutdown: () => {
          try {
            options.agentMirage.close()
          } finally {
            options.onDetach?.()
          }
        },
      }
    },
  }
}

export const agentMirageModule: ModuleDefinition = {
  ...AGENT_MIRAGE_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(AGENT_MIRAGE_PORT)) {
      throw new Error('agentMirageModule requires createAgentMirageModule({ agentMirage }) to supply an AgentMirageService')
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(DATA_GOVERNANCE_PORT)
    context.ports.resolve(AGENT_RUNTIME_PORT)
    const agentMirage = context.ports.resolve(AGENT_MIRAGE_PORT)

    context.mountRoutes('/', createAgentMirageRouter({
      identity,
      agentMirage,
    }))

    return {
      healthCheck: () => {
        const status = agentMirage.getStatus()
        return {
          ok: true,
          message: `Agent Mirage ready (${status.mounts.length} mounts, lakehouse=${status.lakehouseAttached ? 'attached' : 'inactive'})`,
          details: {
            mounts: [...status.mounts],
            virtualCli: status.virtualCli,
            lakehouseAttached: status.lakehouseAttached,
            operationClientAttached: status.operationClientAttached,
          },
        }
      },
      shutdown: () => {
        agentMirage.close()
      },
    }
  },
}
