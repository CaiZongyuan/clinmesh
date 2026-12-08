import type { ModuleDefinition } from '../../kernel/index.ts'
import { IMAGING_VIEWER_PORT, type ImagingViewerPort } from './ports.ts'

const IMAGING_VIEWER_MODULE_METADATA = {
  id: 'imaging-viewer',
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: [] as readonly [],
  ownedTables: [] as readonly string[],
  providesPorts: [IMAGING_VIEWER_PORT],
  consumesPorts: [] as readonly [],
} as const satisfies Omit<ModuleDefinition, 'register'>

export function createImagingViewerModule(): ModuleDefinition {
  return {
    ...IMAGING_VIEWER_MODULE_METADATA,
    register(context) {
      const port: ImagingViewerPort = { enabled: true }
      context.ports.register(IMAGING_VIEWER_PORT, port, {
        providerModuleId: 'imaging-viewer',
      })
      return {
        healthCheck: () => ({
          ok: true,
          message: 'Imaging and pathology viewer plugin ready',
        }),
      }
    },
  }
}

export const imagingViewerModule: ModuleDefinition = createImagingViewerModule()
