import { createPortToken } from '../../kernel/index.ts'

export interface ImagingViewerPort {
  readonly enabled: true
}

export const IMAGING_VIEWER_PORT = createPortToken<ImagingViewerPort>('imaging-viewer.port', {
  owner: 'imaging-viewer',
  description: 'Optional L4 frontend DICOM imaging and WSI pathology slide viewer plugin shell',
})
