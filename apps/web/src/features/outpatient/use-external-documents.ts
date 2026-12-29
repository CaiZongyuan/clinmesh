import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import { invalidateReportedFactQueries } from '../cds/index.ts'
import { apiGet } from '../../shell/api-client.ts'
import { encounterReviewQueryKey } from './encounter-review-store.ts'

export function useExternalDocuments(caseId: string, scope: unknown, enabled: boolean) {
  const client = useQueryClient()
  const query = useQuery({
    refetchInterval: enabled ? 3000 : false,
    queryKey: ['external-documents', scope, caseId],
    gcTime: 0,
    retry: false,
    enabled,
    queryFn: ({ signal }) => apiGet(
      `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/external-documents`,
      externalDocumentsSchema,
      signal,
    ),
  })
  const changed = query.data?.documents.filter(doc => doc.withdrawn).map(doc => doc.documentId).join(',')
  useEffect(() => {
    if (!enabled || !changed) return
    void invalidateReportedFactQueries(client, scope, { kind: 'outpatient', caseId })
    void client.invalidateQueries({ queryKey: ['clinical-proposal', 'changeset', 'outpatient', caseId] })
    void client.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) })
  }, [enabled, changed, client, scope, caseId])
  return query
}
