import {
  analyticalModelIdSchema,
  type AnalyticalModelId,
  type AnalyticsDatasetTarget,
} from '@clinmesh/contracts/analytics'

const BUILT_IN_MODEL_IDS = new Set<string>(analyticalModelIdSchema.options)

export function isBuiltInSemanticModelId(value: string): value is AnalyticalModelId {
  return BUILT_IN_MODEL_IDS.has(value)
}

/**
 * Resolves any unified dataset key used across Data Studio, Research Studio, and `/apps`
 * into an executable `AnalyticsDatasetTarget`:
 * - Built-in 7 semantic models (`his_*`, `specialty_*`) -> `{ modelId }`
 * - Open-dataset shorthands (`open_*`) -> `{ assetId: 'lakehouse.open_*' }` (with optional `@version`)
 * - Catalog asset keys (`assetId@version` or `assetId`) -> `{ assetId, version? }`
 */
export function resolveDatasetKeyToTarget(datasetKey: string): AnalyticsDatasetTarget {
  const trimmed = datasetKey.trim()
  if (isBuiltInSemanticModelId(trimmed)) {
    return { modelId: trimmed }
  }
  const atIndex = trimmed.indexOf('@')
  const rawAssetId = atIndex > 0 ? trimmed.slice(0, atIndex) : trimmed
  const version = atIndex > 0 ? trimmed.slice(atIndex + 1) : undefined
  const normalizedAssetId = rawAssetId.startsWith('open_') && !rawAssetId.startsWith('lakehouse.')
    ? `lakehouse.${rawAssetId}`
    : rawAssetId
  return {
    assetId: normalizedAssetId,
    ...(version ? { version } : {}),
  }
}
