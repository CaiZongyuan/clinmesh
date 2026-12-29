import type { MedicalSpatialPluginModule } from '../../shell/plugin-contracts.ts'
import { probeMedicalSpatialClinicalAvailable } from './medical-spatial-api.ts'
import { MedicalSpatialClinicalViewer } from './medical-spatial-clinical-viewer.tsx'
import { MedicalSpatialWorkbench } from './medical-spatial-workbench.tsx'
import {
  MedicalSpatialEngineSettings,
  MedicalSpatialViewerPreferencesSettings,
} from './settings/medical-spatial-settings.tsx'

export const medicalSpatialPlugin: MedicalSpatialPluginModule = {
  MedicalSpatialWorkbench,
  MedicalSpatialClinicalViewer,
  MedicalSpatialEngineSettings,
  MedicalSpatialViewerPreferencesSettings,
  probeClinicalBridgeAvailable: probeMedicalSpatialClinicalAvailable,
}

export default medicalSpatialPlugin
