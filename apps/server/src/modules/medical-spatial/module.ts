import type { MedicalSpatialRuntimeConfig } from '@clinmesh/contracts/medical-spatial'
import {
  DEPLOYMENT_POLICY_PORT,
  type DeploymentPolicyGuard,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { DIAGNOSTICS_PORT } from '../diagnostics/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import {
  MedicalSpatialService,
  type MedicalSpatialServiceOptions,
} from './application/medical-spatial-service.ts'
import { createMedicalSpatialRouter } from './http/routes.ts'
import {
  MEDICAL_SPATIAL_PORT,
  type MedicalSpatialClinicalAiAdvisoryRunner,
  type MedicalSpatialPort,
  type MedicalSpatialRuntimeFactory,
  type MedicalSpatialStudyImporter,
} from './ports.ts'

export interface CreateMedicalSpatialModuleOptions {
  readonly medicalSpatial?: {
    readonly config?: MedicalSpatialRuntimeConfig | undefined
    readonly runtimeFactory?: MedicalSpatialRuntimeFactory | undefined
    readonly studyImporter?: MedicalSpatialStudyImporter | undefined
    readonly advisoryRunner?: MedicalSpatialClinicalAiAdvisoryRunner | undefined
    readonly simulatedPythonWorkerAvailable?: boolean | undefined
    readonly env?: Readonly<Record<string, string | undefined>> | undefined
    readonly now?: (() => Date) | undefined
  } | undefined
  readonly trustedOrigins?: readonly string[] | undefined
  readonly runtimeDataDir?: string | undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly service?: MedicalSpatialPort | undefined
  readonly now?: (() => Date) | undefined
}

const MEDICAL_SPATIAL_MODULE_METADATA = {
  id: 'medical-spatial',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  ownedTables: [] as readonly string[],
  providesPorts: [MEDICAL_SPATIAL_PORT],
  consumesPorts: [IDENTITY_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createMedicalSpatialModule(
  options: CreateMedicalSpatialModuleOptions = {},
): ModuleDefinition {
  return {
    ...MEDICAL_SPATIAL_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const deploymentPolicy = options.deploymentPolicy
        ?? context.deploymentPolicy
        ?? context.ports.tryResolve(DEPLOYMENT_POLICY_PORT)
      const trustedOrigins = options.trustedOrigins ?? []

      const serviceOptions: MedicalSpatialServiceOptions = {
        config: options.medicalSpatial?.config,
        trustedOrigins,
        runtimeDataDir: options.runtimeDataDir,
        deploymentPolicy,
        runtimeFactory: options.medicalSpatial?.runtimeFactory,
        studyImporter: options.medicalSpatial?.studyImporter,
        advisoryRunner: options.medicalSpatial?.advisoryRunner,
        simulatedPythonWorkerAvailable: options.medicalSpatial?.simulatedPythonWorkerAvailable,
        env: options.medicalSpatial?.env,
        now: options.medicalSpatial?.now ?? options.now,
      }

      const concreteService = options.service === undefined
        ? new MedicalSpatialService(serviceOptions)
        : undefined
      const service: MedicalSpatialPort = options.service ?? concreteService!

      context.ports.register(MEDICAL_SPATIAL_PORT, service, {
        providerModuleId: 'medical-spatial',
      })

      context.mountRoutes('/', createMedicalSpatialRouter({
        identity,
        medicalSpatial: service,
        trustedOrigins,
      }))

      return {
        link(linkContext) {
          if (concreteService !== undefined) {
            const diagnostics = linkContext.ports.tryResolve(DIAGNOSTICS_PORT)
            concreteService.attachDiagnostics(diagnostics)
          }
        },
        healthCheck: () => service.getHealthStatus(),
        async shutdown() {
          concreteService?.attachDiagnostics(undefined)
          await service.shutdown()
        },
      }
    },
  }
}

export const medicalSpatialModule: ModuleDefinition = createMedicalSpatialModule()
