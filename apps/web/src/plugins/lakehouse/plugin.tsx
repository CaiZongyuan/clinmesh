import type { LakehousePluginModule } from '../../shell/plugin-contracts.ts'
import { ResearchSpace } from './research-space.tsx'

export const lakehousePlugin: LakehousePluginModule = {
  ClinicalResearchSpace: ResearchSpace,
}

export default lakehousePlugin
