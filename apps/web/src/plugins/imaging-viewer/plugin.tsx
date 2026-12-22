import type { ImagingViewerPluginModule } from '../../shell/plugin-contracts.ts'
import { ImagingViewer } from './imaging-viewer.tsx'
import { lazy } from 'react'

const Workspace = lazy(() => import('./imaging-workspace.tsx'))

export const imagingViewerPlugin: ImagingViewerPluginModule = {
  ImagingViewer,
  ImagingWorkspace: props => <Workspace {...props} />,
}

export default imagingViewerPlugin
