import type { ClinicalChangesetSignPreviewResult, ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalCatalog } from '@clinmesh/contracts/his'
import { z } from 'zod'
import { useReferenceMedicationProducts, type ClinicalSignBarProps } from '../clinical-proposal/index.ts'
import { useDiagnosisReferences, useExaminationServices, useImagingServices, useLaboratoryReferences, usePathologyServices } from './outpatient-reference-queries.ts'

const catalogRows = z.object({ items: z.array(z.object({ catalogItemId: z.string() })) })

export function useSignItemName(
  changeset: ClinicalChangesetView | null,
  preview: ClinicalChangesetSignPreviewResult | null,
  catalog: ClinicalCatalog | undefined,
  zh: boolean,
  catalogError: boolean,
): NonNullable<ClinicalSignBarProps['getItemName']> {
  const groups = changeset && preview && changeset.changesetId === preview.changesetId && changeset.rev === preview.rev
    ? changeset.groups.filter(group => preview.selectedGroupIds.includes(group.groupId))
    : []
  const caseId = changeset?.subjectId ?? ''
  const missingIds = (kind: 'diagnosis-set' | 'prescription-sheet' | 'laboratory', local: readonly { id: string }[] = []) => {
    const ids = groups.filter(group => kind === 'laboratory' ? group.investigationKind === kind : group.groupKind === kind)
      .flatMap(group => catalogRows.safeParse(group.payload).data?.items.map(item => item.catalogItemId) ?? [])
    return [...new Set(ids)].filter(id => !local.some(item => item.id === id)).sort()
  }
  const medications = useReferenceMedicationProducts(missingIds('prescription-sheet', catalog?.medications))
  const diagnoses = useDiagnosisReferences(missingIds('diagnosis-set', catalog?.diagnoses))
  const labs = useLaboratoryReferences(caseId, missingIds('laboratory', catalog?.laboratory), true)
  const examination = useExaminationServices(caseId, groups.some(group => group.investigationKind === 'examination'))
  const imaging = useImagingServices(caseId, groups.some(group => group.investigationKind === 'imaging'))
  const pathology = usePathologyServices(caseId, groups.some(group => group.investigationKind === 'pathology'))
  const missing = (query: { isPending: boolean }) => query.isPending ? undefined : null
  return (group, id) => {
    const local = (items: readonly { id: string; nameZh: string; nameEn?: string | undefined }[] | undefined) => {
      const item = items?.find(entry => entry.id === id)
      return zh ? item?.nameZh : item?.nameEn ?? item?.nameZh
    }
    if (group.groupKind === 'prescription-sheet') {
      if (catalogError || medications.failedIds.has(id)) return null
      return local(catalog?.medications) ?? medications.products.get(id)?.genericName ?? missing(medications)
    }
    if (group.groupKind === 'diagnosis-set') return local(catalog?.diagnoses) ?? diagnoses.referenceById.get(id)?.display ?? missing(diagnoses)
    if (group.investigationKind === 'laboratory') return local(catalog?.laboratory) ?? local(labs.data?.items) ?? missing(labs)
    const services = group.investigationKind === 'examination' ? examination : group.investigationKind === 'imaging' ? imaging : pathology
    return services.data?.items.find(item => item.service.id === id)?.service.name ?? missing(services)
  }
}
