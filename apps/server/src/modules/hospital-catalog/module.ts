import {
  getTablesByOwner,
  type ModuleDefinition,
} from '../../kernel/index.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import type { HospitalPackService } from './application/hospital-pack-service.ts'
import type { LaboratoryServicePublisher } from './application/laboratory-service-publisher.ts'
import type { ReferenceDataService } from './application/reference-data-service.ts'
import { createHospitalCatalogRouter } from './http/routes.ts'
import {
  HOSPITAL_CATALOG_PORT,
  REFERENCE_PROVIDER_PORT,
} from './ports.ts'

export interface HospitalCatalogModuleOptions {
  readonly hospitalPackService: HospitalPackService
  readonly referenceData?: ReferenceDataService
  readonly laboratoryServicePublisher?: LaboratoryServicePublisher
}

const HOSPITAL_CATALOG_MODULE_METADATA = {
  id: 'hospital-catalog',
  layer: 1,
  tier: 'core',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  ownedTables: getTablesByOwner('hospital-catalog'),
  providesPorts: [HOSPITAL_CATALOG_PORT, REFERENCE_PROVIDER_PORT],
  consumesPorts: [IDENTITY_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createHospitalCatalogModule(options: HospitalCatalogModuleOptions): ModuleDefinition {
  return {
    ...HOSPITAL_CATALOG_MODULE_METADATA,
    register(context) {
      context.ports.register(HOSPITAL_CATALOG_PORT, options.hospitalPackService, {
        providerModuleId: 'hospital-catalog',
      })
      context.ports.register(REFERENCE_PROVIDER_PORT, options.hospitalPackService.referenceProvider, {
        providerModuleId: 'hospital-catalog',
      })

      const identity = context.ports.resolve(IDENTITY_PORT)
      const router = createHospitalCatalogRouter({
        identity,
        ...(options.referenceData === undefined ? {} : { referenceData: options.referenceData }),
        ...(options.laboratoryServicePublisher === undefined
          ? {}
          : { laboratoryServicePublisher: options.laboratoryServicePublisher }),
      })
      context.mountRoutes('/', router)

      return {
        healthCheck: () => ({
          ok: true,
          message: 'Hospital catalog service ready',
          details: {
            activePack: `${options.hospitalPackService.getActivePack().packId}@${options.hospitalPackService.getActivePack().version}`,
          },
        }),
      }
    },
  }
}

export const hospitalCatalogModule: ModuleDefinition = {
  ...HOSPITAL_CATALOG_MODULE_METADATA,
  register(context) {
    if (!context.ports.has(HOSPITAL_CATALOG_PORT)) {
      throw new Error(
        'hospitalCatalogModule requires createHospitalCatalogModule({ hospitalPackService, ... }) to supply services',
      )
    }
    const identity = context.ports.resolve(IDENTITY_PORT)
    context.mountRoutes('/', createHospitalCatalogRouter({ identity }))
    return {
      healthCheck: () => ({
        ok: true,
        message: 'Hospital catalog service ready',
      }),
    }
  },
}
