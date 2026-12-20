import type { ImagingViewerPluginModule } from '../../shell/plugin-contracts.ts'
import { ImagingViewer } from './imaging-viewer.tsx'

export const imagingViewerPlugin: ImagingViewerPluginModule = {
  ImagingViewer,
}

export default imagingViewerPlugin
