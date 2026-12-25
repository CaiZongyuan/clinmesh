import type {
  CaseLaboratoryCatalogSearch,
  ClinicalCatalog,
  DiagnosisDraftEntry,
} from '@clinmesh/contracts/his'
import type {
  ReferenceConcept,
  ReferenceDiagnosisCatalogSearch,
  ReferenceMedicationCatalogItem,
  ReferenceMedicationCatalogSearch,
  ReferenceMedicationProduct,
} from '@clinmesh/contracts/reference-data'
import {
  formatMedicationSpec,
  medicationPackageSummary,
  type MedicationPackageInsertTarget,
} from '../pharmacy/index.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export { formatMedicationSpec, medicationPackageSummary }
export { resolveMedicationDisplayMeta } from './medication-display.ts'

type PrescriptionCatalog = Extract<ClinicalCatalog, { prescriptionConclusionSupported: true }>
type PrescriptionMedication = PrescriptionCatalog['medications'][number]

export type MedicationCatalogSource = 'local' | 'reference'

export interface ReferenceCatalogSearchModel<Data> {
  data: Data | undefined
  error: Error | null
  isError: boolean
  isFetching: boolean
  isPending: boolean
  onSearch: (query: string, page: number) => void
}

export interface ReferenceCatalogSearches {
  diagnoses: ReferenceCatalogSearchModel<ReferenceDiagnosisCatalogSearch>
  laboratory: ReferenceCatalogSearchModel<CaseLaboratoryCatalogSearch>
  medications: ReferenceCatalogSearchModel<ReferenceMedicationCatalogSearch>
}

export interface DiagnosisCatalogSelection {
  catalogItemId: string
  code: string
  display: string
  referenceConcept?: DiagnosisDraftEntry['referenceConcept']
}

export function diagnosisReferenceSnapshot(concept: ReferenceConcept) {
  return {
    code: concept.code,
    display: concept.display,
    id: concept.id,
    sourceLocator: concept.sourceLocator,
    system: concept.system,
    version: concept.version,
  }
}

export interface MedicationComposerFields {
  courseDays: number | null
  doseText: string
  frequencyCode: string
  instructions?: string | undefined
  quantity: number | null
  routeCode: string
}

export type MedicationCatalogSelection =
  | { kind: 'local'; medication: PrescriptionMedication }
  | { kind: 'reference'; product: ReferenceMedicationCatalogItem }

export function localMedicationInsertTarget(
  item: PrescriptionMedication,
  locale: WorkspaceLocale,
): MedicationPackageInsertTarget {
  const strength = item.strength ?? item.defaultDoseText
  const specText = formatMedicationSpec(strength, item.packageDescription)
  return {
    packageInsert: item.packageInsert,
    subtitle: [item.dosageForm, specText].filter(Boolean).join(' · ') || undefined,
    title: locale === 'zh-CN' ? item.nameZh : item.nameEn,
  }
}

export function referenceProductInsertTarget(product: ReferenceMedicationProduct): MedicationPackageInsertTarget {
  return {
    subtitle: [product.dosageForm, formatMedicationSpec(product.strength, product.packageDescription), product.manufacturer]
      .filter(Boolean)
      .join(' · ') || undefined,
    title: product.genericName,
  }
}
