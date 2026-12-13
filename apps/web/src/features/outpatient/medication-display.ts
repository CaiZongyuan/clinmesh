import type { ReferenceMedicationProduct } from '@clinmesh/contracts/reference-data'
import { formatMedicationSpec } from '../pharmacy/index.ts'

export function resolveMedicationDisplayMeta(
  item: {
    packageDescription?: string | undefined
    referenceProduct?: ReferenceMedicationProduct | undefined
    strength?: string | undefined
    unit?: string | undefined
  },
  catalogEntry?: {
    packageDescription?: string | undefined
    strength?: string | undefined
    unit?: string | undefined
  },
) {
  const strength = item.referenceProduct?.strength ?? item.strength ?? catalogEntry?.strength
  const packageDescription = item.referenceProduct?.packageDescription ?? item.packageDescription ?? catalogEntry?.packageDescription
  const unit = item.unit ?? (item.referenceProduct === undefined ? catalogEntry?.unit : undefined)
  return { packageDescription, specText: formatMedicationSpec(strength, packageDescription), unit }
}
