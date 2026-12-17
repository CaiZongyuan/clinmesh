import { useQuery } from '@tanstack/react-query'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import { apiGet } from '../../shell/api-client.ts'

export function useExternalDocuments(caseId: string, scope: unknown, enabled: boolean) {
  return useQuery({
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
}
