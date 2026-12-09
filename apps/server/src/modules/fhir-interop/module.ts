import {
  FHIR_ACCESS_PREDICATE_PORT,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { FhirInteropService } from './application/fhir-interop-service.ts'
import { createFhirInteropRouter } from './http/routes.ts'
import {
  FHIR_INTEROP_PORT,
  type FhirInteropPort,
  type FhirInteropRuntime,
} from './ports.ts'

export interface CreateFhirInteropModuleOptions {
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly fhir?: FhirInteropPort | FhirInteropRuntime | undefined
  readonly onAttach?: (port: FhirInteropPort) => void
  readonly onDetach?: () => void
}

const FHIR_INTEROP_MODULE_METADATA = {
  id: 'fhir-interop',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  ownedTables: [] as readonly string[],
  providesPorts: [FHIR_INTEROP_PORT],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function isFhirInteropPort(input: FhirInteropPort | FhirInteropRuntime): input is FhirInteropPort {
  return 'exposedResourceTypes' in input
    && typeof input.capabilityStatement === 'function'
    && typeof input.getExposurePolicy === 'function'
}

function toFhirInteropPort(input: FhirInteropPort | FhirInteropRuntime): FhirInteropPort {
  return isFhirInteropPort(input) ? input : new FhirInteropService(input)
}

export function createFhirInteropModule(options: CreateFhirInteropModuleOptions = {}): ModuleDefinition {
  return {
    ...FHIR_INTEROP_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)

      const explicitFhir = options.fhir
      const hasExplicitFhir = explicitFhir !== undefined
      let fhirPort: FhirInteropPort
      if (explicitFhir !== undefined) {
        fhirPort = toFhirInteropPort(explicitFhir)
      } else {
        const repository = context.fhir ?? context.unitOfWork?.fhir
        if (repository === undefined) {
          throw new Error('fhir-interop module self-assembly requires kernel fhir repository')
        }
        fhirPort = new FhirInteropService({
          repository,
          exposure: {
            capabilityScope: context.capabilityScope,
            preset: context.preset,
          },
          resolveContext: request => identity.resolveRequestActor(
            request.headers,
            request.method,
            new URL(request.url).pathname,
          ),
        })
      }

      context.ports.register(FHIR_INTEROP_PORT, fhirPort, { providerModuleId: 'fhir-interop' })
      context.mountRoutes('/', createFhirInteropRouter({ fhir: fhirPort }))
      options.onAttach?.(fhirPort)

      return {
        link(linkContext) {
          fhirPort.setAccessPredicatePort?.(linkContext.ports.tryResolve(FHIR_ACCESS_PREDICATE_PORT))
          if (!hasExplicitFhir) {
            fhirPort.setExposure?.({
              bootedModules: linkContext.bootedModules,
              capabilityScope: linkContext.capabilityScope,
              preset: linkContext.preset,
            })
          }
        },
        healthCheck: () => ({
          ok: true,
          message: 'FHIR R5 5.0.0 optional read-only interoperability module ready',
          details: {
            fhirVersion: '5.0.0',
            readOnly: true,
            exposedResourceCount: fhirPort.exposedResourceTypes.length,
            exposedResourceTypes: [...fhirPort.exposedResourceTypes],
          },
        }),
        shutdown: () => {
          fhirPort.setAccessPredicatePort?.(undefined)
          options.onDetach?.()
        },
      }
    },
  }
}

export const fhirInteropModule: ModuleDefinition = createFhirInteropModule()
