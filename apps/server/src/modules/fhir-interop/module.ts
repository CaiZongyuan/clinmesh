import type { ModuleDefinition } from '../../kernel/index.ts'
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
  readonly fhir: FhirInteropPort | FhirInteropRuntime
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

function toFhirInteropPort(input: FhirInteropPort | FhirInteropRuntime): FhirInteropPort {
  return 'capabilityStatement' in input ? input : new FhirInteropService(input)
}

export function createFhirInteropModule(options: CreateFhirInteropModuleOptions): ModuleDefinition {
  return {
    ...FHIR_INTEROP_MODULE_METADATA,
    register(context) {
      context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)

      const fhirPort = toFhirInteropPort(options.fhir)
      context.ports.register(FHIR_INTEROP_PORT, fhirPort, { providerModuleId: 'fhir-interop' })

      context.mountRoutes('/', createFhirInteropRouter({ fhir: fhirPort }))
      options.onAttach?.(fhirPort)

      return {
        healthCheck: () => ({
          ok: true,
          message: 'FHIR R5 5.0.0 optional read-only interoperability module ready',
          details: {
            fhirVersion: '5.0.0',
            readOnly: true,
          },
        }),
        shutdown: () => {
          options.onDetach?.()
        },
      }
    },
  }
}

export const fhirInteropModule: ModuleDefinition = {
  ...FHIR_INTEROP_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(FHIR_INTEROP_PORT)) {
      throw new Error('fhirInteropModule requires createFhirInteropModule({ fhir }) to supply a FhirInteropPort implementation')
    }
    context.ports.resolve(IDENTITY_PORT)
    context.ports.resolve(HOSPITAL_CATALOG_PORT)
    const fhir = context.ports.resolve(FHIR_INTEROP_PORT)

    context.mountRoutes('/', createFhirInteropRouter({ fhir }))

    return {
      healthCheck: () => ({
        ok: true,
        message: 'FHIR R5 5.0.0 optional read-only interoperability module ready',
        details: {
          fhirVersion: '5.0.0',
          readOnly: true,
        },
      }),
    }
  },
}
