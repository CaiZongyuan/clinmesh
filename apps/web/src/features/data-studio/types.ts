import type {
  AnalyticsDatasetDescriptor,
  AnalyticsEngineKind,
  ExplorerGeneratedViewSpec,
  ExplorerTelemetryRecord,
} from '@clinmesh/contracts/analytics'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { ReactNode } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export type DataStudioTab =
  | 'overview'
  | 'sources'
  | 'virtual-patients'
  | 'clinical-exports'
  | 'explorer'
  | 'quality-jobs'

export type ExplorerTransportKind =
  | 'columnar-json'
  | 'arrow-ipc'
  | 'mosaic-sandbox'
  | 'semantic-batch'

export interface ExplorerTelemetrySample extends ExplorerTelemetryRecord {
  readonly transport: ExplorerTransportKind
  readonly cacheHit?: boolean | undefined
}

export interface DataExplorerEngineProps {
  readonly dataset: AnalyticsDatasetDescriptor
  readonly locale: WorkspaceLocale
  readonly onTelemetry: (sample: ExplorerTelemetrySample) => void
  readonly pushedViewSpec?: ExplorerGeneratedViewSpec | null | undefined
}

export interface DataStudioWorkspaceProps {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  readonly onNavigate: (path: string) => void
  readonly virtualPatientsSlot: ReactNode
  readonly initialTab?: DataStudioTab | undefined
}

export const DATA_STUDIO_TABS: readonly DataStudioTab[] = [
  'overview',
  'sources',
  'virtual-patients',
  'clinical-exports',
  'explorer',
  'quality-jobs',
]

export const EXPLORER_ENGINE_ORDER: readonly AnalyticsEngineKind[] = [
  'chartjs',
  'vegalite',
  'perspective',
  'mosaic',
]
