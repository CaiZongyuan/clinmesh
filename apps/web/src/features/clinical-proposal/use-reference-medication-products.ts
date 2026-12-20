import type { ReferenceMedicationCatalogItem } from '@clinmesh/contracts/reference-data'
import { useQueries } from '@tanstack/react-query'
import { readReferenceMedication } from '../../shell/api-client.ts'

export function useReferenceMedicationProducts(ids: readonly string[], known: ReadonlyMap<string, ReferenceMedicationCatalogItem> = new Map()) {
  const productIds = [...new Set(ids)].sort()
  const queries = useQueries({ queries: productIds.map(productId => ({
    queryKey: ['reference-catalog', 'medications', 'product', productId],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const result = await readReferenceMedication(productId, signal)
      return result.items.find(item => item.id === productId) ?? null
    },
    initialData: () => known.get(productId),
    staleTime: 60_000,
    retry: false,
  })) })
  const products = new Map(known)
  for (const query of queries) if (query.data !== undefined && query.data !== null) products.set(query.data.id, query.data)
  const failedIds = new Set(productIds.filter((_, index) => queries[index]?.isError))
  return { products, failedIds, isPending: queries.some(query => query.isPending), error: queries.find(query => query.isError)?.error ?? null,
    retry: () => { for (const query of queries) void query.refetch() },
  }
}
