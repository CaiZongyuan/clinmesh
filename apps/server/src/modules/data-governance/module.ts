import {
  CAPABILITY_PORT_KEYS,
  getCapabilityPortToken,
  getTablesByOwner,
  type CapabilityPortKey,
  type CapabilityProvider,
  type ModuleDefinition,
  type ModuleStartContext,
  type PortRegistry,
} from '../../kernel/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import {
  DataGovernanceService,
  type DataGovernanceServiceOptions,
} from './application/data-governance-service.ts'
import { createDataGovernanceRouter } from './http/routes.ts'
import {
  DATA_GOVERNANCE_PORT,
  type DataGovernancePort,
} from './ports.ts'

export interface CreateDataGovernanceInjectedModuleOptions {
  readonly dataGovernance: DataGovernancePort
  readonly syncOnBoot?: boolean
  readonly closeOnShutdown?: boolean
}

export interface CreateDataGovernanceSelfAssembleModuleOptions
  extends Omit<DataGovernanceServiceOptions, 'hospitalCatalog'> {
  readonly syncOnBoot?: boolean
  readonly closeOnShutdown?: boolean
}

export type CreateDataGovernanceModuleOptions =
  | CreateDataGovernanceInjectedModuleOptions
  | CreateDataGovernanceSelfAssembleModuleOptions

function isInjectedDataGovernanceOptions(
  options: CreateDataGovernanceModuleOptions,
): options is CreateDataGovernanceInjectedModuleOptions {
  return 'dataGovernance' in options && options.dataGovernance !== undefined
}

const DATA_GOVERNANCE_MODULE_METADATA = {
  id: 'data-governance',
  layer: 1,
  tier: 'core',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  ownedTables: getTablesByOwner('data-governance'),
  providesPorts: [DATA_GOVERNANCE_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function resolveSingleCapabilityPortProvider<K extends CapabilityPortKey>(
  ports: PortRegistry,
  portKey: K,
): CapabilityProvider {
  return ports.tryResolve(getCapabilityPortToken(portKey))?.provider ?? 'unconnected'
}

function resolveActualPortProviders(
  startContext: ModuleStartContext,
): Partial<Record<CapabilityPortKey, CapabilityProvider>> {
  const actual: Partial<Record<CapabilityPortKey, CapabilityProvider>> = {}
  for (const portKey of CAPABILITY_PORT_KEYS) {
    actual[portKey] = resolveSingleCapabilityPortProvider(startContext.ports, portKey)
  }
  return actual
}

export function createDataGovernanceModule(options: CreateDataGovernanceModuleOptions): ModuleDefinition {
  return {
    ...DATA_GOVERNANCE_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const hospitalCatalog = context.ports.resolve(HOSPITAL_CATALOG_PORT)

      const dataGovernance: DataGovernancePort = isInjectedDataGovernanceOptions(options)
        ? options.dataGovernance
        : new DataGovernanceService({
            ...options,
            hospitalCatalog,
            launchSignatureModeProvider: () => identity.getLaunchSignatureMode(),
            ...(context.commands === undefined ? {} : { commands: context.commands }),
            ...(context.deploymentPolicy === undefined ? {} : { deploymentPolicy: context.deploymentPolicy }),
          })

      context.ports.register(DATA_GOVERNANCE_PORT, dataGovernance, {
        providerModuleId: 'data-governance',
      })

      context.mountRoutes('/', createDataGovernanceRouter({
        identity,
        dataGovernance,
        deploymentPolicy: context.deploymentPolicy,
        credentials: context.credentials,
      }))

      return {
        link(linkContext) {
          if (dataGovernance instanceof DataGovernanceService) {
            dataGovernance.setBootedModuleHostModules(linkContext.bootedModules)
          }
          const inboundReliability = linkContext.kernel.inboundReliability
          if (inboundReliability !== undefined) {
            dataGovernance.setPortSyncStatusProvider?.(scope => inboundReliability.getPortSyncStatuses(scope))
          }
          dataGovernance.setLaunchSignatureModeProvider?.(() => identity.getLaunchSignatureMode())
        },
        start(startContext) {
          dataGovernance.setActualPortProviders?.(resolveActualPortProviders(startContext))
          if (options.syncOnBoot !== false) {
            dataGovernance.syncCatalog()
          }
        },
        healthCheck: () => ({
          ok: true,
          message: 'Data governance catalog and assembly store ready',
          details: {
            assetCount: dataGovernance.listAssets().length,
          },
        }),
        shutdown: () => {
          if (options.closeOnShutdown !== false) {
            dataGovernance.close()
          }
        },
      }
    },
  }
}

export const dataGovernanceModule: ModuleDefinition = {
  ...DATA_GOVERNANCE_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(DATA_GOVERNANCE_PORT)) {
      throw new Error(
        'dataGovernanceModule requires createDataGovernanceModule(...) to supply a DataGovernancePort',
      )
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
    context.mountRoutes('/', createDataGovernanceRouter({
      identity,
      dataGovernance,
      deploymentPolicy: context.deploymentPolicy,
      credentials: context.credentials,
    }))
    return {
      link(linkContext) {
        const inboundReliability = linkContext.kernel.inboundReliability
        if (inboundReliability !== undefined) {
          dataGovernance.setPortSyncStatusProvider?.(scope => inboundReliability.getPortSyncStatuses(scope))
        }
        dataGovernance.setLaunchSignatureModeProvider?.(() => identity.getLaunchSignatureMode())
      },
      start(startContext) {
        dataGovernance.setActualPortProviders?.(resolveActualPortProviders(startContext))
      },
      healthCheck: () => ({
        ok: true,
        message: 'Data governance catalog ready',
      }),
      shutdown: () => {
        dataGovernance.close()
      },
    }
  },
}
