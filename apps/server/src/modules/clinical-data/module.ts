import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { BlobStorePort } from '@clinmesh/data-foundation/storage'
import type { ClinMeshDatabase, ModuleDefinition } from '../../kernel/index.ts'
import { DATA_GOVERNANCE_PORT } from '../data-governance/ports.ts'
import { IDENTITY_PORT } from '../identity/ports.ts'
import { ClinicalDataService } from './application/clinical-data-service.ts'
import { createClinicalDataRouter } from './http/routes.ts'
import {
  CLINICAL_DATA_PORT,
  type ClinicalDataPort,
  type ClinicalDataReadPort,
} from './ports.ts'

export const CLINICAL_DATA_MODULE_METADATA = {
  id: 'clinical-data',
  layer: 3,
  tier: 'domain',
  dependsOn: ['identity', 'data-governance'],
  ownedTables: ['staged_draft_edit_diff', 'clinical_export_snapshot'],
  providesPorts: [CLINICAL_DATA_PORT],
  consumesPorts: [IDENTITY_PORT, DATA_GOVERNANCE_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

export interface CreateClinicalDataModuleOptions {
  readonly database: ClinMeshDatabase
  readonly readPort: ClinicalDataReadPort
  readonly blobStore?: BlobStorePort | undefined
  readonly catalogStore?: DataCatalogStore | undefined
  readonly now?: (() => Date) | undefined
  readonly onAttach?: (port: ClinicalDataPort) => void
  readonly onDetach?: () => void
}

export function createClinicalDataModule(
  options: CreateClinicalDataModuleOptions,
): ModuleDefinition {
  return {
    ...CLINICAL_DATA_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const dataGovernance = context.ports.resolve(DATA_GOVERNANCE_PORT)
      const service = new ClinicalDataService({
        database: options.database,
        readPort: options.readPort,
        blobStore: options.blobStore ?? dataGovernance.blobStore,
        catalogStore: options.catalogStore ?? dataGovernance.catalog,
        now: options.now,
      })
      context.ports.register(CLINICAL_DATA_PORT, service, {
        providerModuleId: 'clinical-data',
      })
      const router = createClinicalDataRouter({ identity, clinicalData: service })
      context.mountRoutes('/', router)
      options.onAttach?.(service)
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Patient Record Snapshot v1 & lightweight Collaboration Trajectory v1 Projector',
        }),
        shutdown: () => {
          options.onDetach?.()
        },
      }
    },
  }
}
