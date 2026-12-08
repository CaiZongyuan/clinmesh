import { createPortToken } from '../../kernel/index.ts'
import type { InpatientCatalogSearch } from './application/inpatient-catalog-search.ts'
import type { LaboratoryServicePublisher } from './application/laboratory-service-publisher.ts'
import type { ReferenceDataService } from './application/reference-data-service.ts'
import type { HospitalCatalogRepository } from './infra/hospital-catalog-repository.ts'

export const REFERENCE_DATA_PORT = createPortToken<ReferenceDataService>('hospital-catalog.reference-data', {
  owner: 'hospital-catalog',
  description: 'ReferenceDataService for diagnosis, medication, laboratory, and offline inventory lookup',
})

export const HOSPITAL_CATALOG_REPOSITORY_PORT = createPortToken<HospitalCatalogRepository>('hospital-catalog.repository', {
  owner: 'hospital-catalog',
  description: 'HospitalCatalogRepository for hospital-owned catalog tables',
})

export const LABORATORY_SERVICE_PUBLISHER_PORT = createPortToken<LaboratoryServicePublisher>('hospital-catalog.lab-publisher', {
  owner: 'hospital-catalog',
  description: 'LaboratoryServicePublisher for laboratory-cn catalog publication and defaults',
})

export const INPATIENT_CATALOG_SEARCH_PORT = createPortToken<InpatientCatalogSearch>('hospital-catalog.inpatient-catalog-search', {
  owner: 'hospital-catalog',
  description: 'InpatientCatalogSearch for inpatient hospital and reference catalog search',
})
