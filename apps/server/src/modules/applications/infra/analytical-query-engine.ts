import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import { AnalyticsQueryEngine } from '../../analytics/index.ts'
import type { ApplicationsReadPort } from '../ports.ts'

/**
 * Backward-compatible alias wrapping the shared L3 `AnalyticsQueryEngine`.
 * Prefer consuming `ANALYTICS_PORT` from `modules/analytics/` via `PortRegistry`.
 */
export class AnalyticalQueryEngine extends AnalyticsQueryEngine {
  constructor(options: {
    readonly runtimeDataDir: string
    readonly catalogStore?: DataCatalogStore | undefined
    readonly readPort: ApplicationsReadPort
  }) {
    super({
      runtimeDataDir: options.runtimeDataDir,
      catalogStore: options.catalogStore,
      readPort: options.readPort,
    })
  }
}
