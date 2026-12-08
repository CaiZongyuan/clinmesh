import { z } from 'zod'

export const CONTRACT_MODULE_IDS = [
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'diagnostics',
  'pharmacy',
  'billing',
  'drg-cn',
  'remote-distribution',
  'outpatient',
  'inpatient',
  'case-simulation',
  'agent-runtime',
  'voice',
  'fhir-interop',
  'collaboration-canvas',
  'imaging-viewer',
  'lakehouse',
  'agent-mirage',
] as const

export const contractModuleIdSchema = z.enum(CONTRACT_MODULE_IDS)
export type ContractModuleId = z.infer<typeof contractModuleIdSchema>

export const OPERATION_OWNER_MODULES = ['kernel', ...CONTRACT_MODULE_IDS] as const
export const operationOwnerModuleSchema = z.enum(OPERATION_OWNER_MODULES)
export type OperationOwnerModule = z.infer<typeof operationOwnerModuleSchema>
