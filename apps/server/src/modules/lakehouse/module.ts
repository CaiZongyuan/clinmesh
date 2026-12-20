import {
  DEPLOYMENT_POLICY_PORT,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { AGENT_RUNTIME_PORT, type AgentRuntimePort } from '../agent-runtime/ports.ts'
import { DATA_GOVERNANCE_PORT, REMOTE_DISTRIBUTION_PORT } from '../data-governance/ports.ts'
import { ACCESS_JUDGMENT_PORT, IDENTITY_PORT, type AccessJudgmentPort } from '../identity/ports.ts'
import { LakehouseService } from './application/lakehouse-service.ts'
import { createLakehouseRouter } from './http/routes.ts'
import { LAKEHOUSE_PORT, type LakehousePort } from './ports.ts'

export interface CreateLakehouseModuleOptions {
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly lakehouse?: LakehousePort | undefined
  readonly onAttach?: (port: LakehousePort) => void
  readonly onDetach?: () => void
}

const LAKEHOUSE_MODULE_METADATA = {
  id: 'lakehouse',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['data-governance'],
  optionalConsumes: ['remote-distribution', 'agent-runtime'],
  ownedTables: [] as readonly string[],
  providesPorts: [LAKEHOUSE_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createLakehouseModule(options: CreateLakehouseModuleOptions = {}): ModuleDefinition {
  return {
    ...LAKEHOUSE_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const deploymentPolicy = context.deploymentPolicy ?? context.ports.tryResolve(DEPLOYMENT_POLICY_PORT)
      const commands = context.commands ?? context.unitOfWork?.commands
      const fhir = context.fhir ?? context.unitOfWork?.fhir
      const businessClock = context.businessClock ?? context.unitOfWork?.businessClock
      let accessJudgmentRef: AccessJudgmentPort | undefined = context.ports.tryResolve(ACCESS_JUDGMENT_PORT)

      const lakehouse = options.lakehouse ?? new LakehouseService({ dataGovernance })

      context.ports.register(LAKEHOUSE_PORT, lakehouse, { providerModuleId: 'lakehouse' })
      context.mountRoutes('/', createLakehouseRouter({
        identity,
        lakehouse,
        ...(deploymentPolicy === undefined ? {} : { deploymentPolicy }),
        ...(commands === undefined ? {} : { commands }),
        ...(fhir === undefined ? {} : { fhir }),
        ...(businessClock === undefined ? {} : { businessClock }),
        getAccessJudgment: () => accessJudgmentRef,
      }))
      options.onAttach?.(lakehouse)

      let linkedAgentRuntime: AgentRuntimePort | undefined

      return {
        link(linkContext) {
          accessJudgmentRef = linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT)
          if (lakehouse instanceof LakehouseService) {
            lakehouse.attachRemoteDistribution(linkContext.ports.tryResolve(REMOTE_DISTRIBUTION_PORT))
          }
          const agentRuntime = linkContext.ports.tryResolve(AGENT_RUNTIME_PORT)
          if (agentRuntime !== undefined) {
            agentRuntime.attachLakehouseBridge?.(lakehouse)
            linkedAgentRuntime = agentRuntime
          }
        },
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
          try {
            accessJudgmentRef = undefined
            linkedAgentRuntime?.attachLakehouseBridge?.(undefined)
            linkedAgentRuntime = undefined
            lakehouse.close()
          } finally {
            options.onDetach?.()
          }
        },
      }
    },
  }
}

export const lakehouseModule: ModuleDefinition = createLakehouseModule()
