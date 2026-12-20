import {
  DEPLOYMENT_POLICY_PORT,
  type DeploymentPolicyGuard,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT, REMOTE_DISTRIBUTION_PORT, type RemoteDistributionPort } from '../data-governance/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { RemoteDistributionService } from './application/remote-distribution-service.ts'
import { createRemoteDistributionRouter } from './http/routes.ts'

export interface CreateRemoteDistributionModuleOptions {
  readonly remoteDistribution?: RemoteDistributionPort | undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
}

const REMOTE_DISTRIBUTION_MODULE_METADATA = {
  id: 'remote-distribution',
  layer: 2,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog', 'data-governance'],
  ownedTables: [] as readonly string[],
  providesPorts: [REMOTE_DISTRIBUTION_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createRemoteDistributionModule(
  options: CreateRemoteDistributionModuleOptions = {},
): ModuleDefinition {
  return {
    ...REMOTE_DISTRIBUTION_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const hospitalCatalog = context.ports.resolve(HOSPITAL_CATALOG_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const deploymentPolicy = options.deploymentPolicy
        ?? context.deploymentPolicy
        ?? context.ports.tryResolve(DEPLOYMENT_POLICY_PORT)

      const service: RemoteDistributionPort = options.remoteDistribution ?? new RemoteDistributionService({
        dataGovernance,
        hospitalCatalog,
        ...(deploymentPolicy === undefined ? {} : { deploymentPolicy }),
      })

      context.ports.register(REMOTE_DISTRIBUTION_PORT, service, {
        providerModuleId: 'remote-distribution',
      })
      context.mountRoutes('/', createRemoteDistributionRouter({
        identity,
        remoteDistribution: service,
      }))

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Remote distribution plugin ready',
        }),
      }
    },
  }
}

export const remoteDistributionModule: ModuleDefinition = createRemoteDistributionModule()
