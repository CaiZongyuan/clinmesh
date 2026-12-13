import { useQueries, useQuery } from '@tanstack/react-query'
import { getCaseExaminationServices, getCaseImagingServices, getCasePathologyServices, readReferenceDiagnosis, searchReferenceLaboratory } from '../../shell/api-client.ts'

export function useDiagnosisReferences(referenceIds: string[]) {
  const resolvedReferences = useQueries({ queries: referenceIds.map(conceptId => ({
    queryKey: ['reference-catalog', 'diagnoses', 'concept', conceptId],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const result = await readReferenceDiagnosis(conceptId, signal)
      return result.items.find(item => item.id === conceptId) ?? null
    },
    staleTime: 60_000,
    retry: false,
  })) })
  const referenceById = new Map(resolvedReferences.flatMap(query => query.data == null ? [] : [[query.data.id, query.data] as const]))
  return { referenceById, isPending: resolvedReferences.some(query => query.isPending) }
}

export function useLaboratoryReferences(caseId: string, unresolvedLabIds: string[], active: boolean) {
  const hydratedLabCatalog = useQuery({
    enabled: active && unresolvedLabIds.length > 0,
    queryKey: ['doctor-case-lab-catalog-hydrate', caseId, unresolvedLabIds],
    queryFn: async ({ signal }) => {
      const first = await searchReferenceLaboratory(caseId, '', 1, signal)
      const items = [...first.items]
      const missing = new Set(unresolvedLabIds)
      first.items.forEach(item => missing.delete(item.id))
      for (let page = 2; missing.size > 0 && (page - 1) * first.pageSize < first.total; page += 1) {
        const next = await searchReferenceLaboratory(caseId, '', page, signal)
        items.push(...next.items)
        next.items.forEach(item => missing.delete(item.id))
      }
      return { ...first, items }
    },
    retry: false,
    staleTime: 60_000,
  })
  return hydratedLabCatalog
}

export function useExaminationServices(caseId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['examination-services', caseId],
    queryFn: ({ signal }) => getCaseExaminationServices(caseId, signal),
    enabled,
  })
}

export function useImagingServices(caseId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['doctor-case-imaging-services', caseId],
    queryFn: ({ signal }) => getCaseImagingServices(caseId, signal),
    enabled,
  })
}

export function usePathologyServices(caseId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['doctor-case-pathology-services', caseId],
    queryFn: ({ signal }) => getCasePathologyServices(caseId, signal),
    enabled,
  })
}
