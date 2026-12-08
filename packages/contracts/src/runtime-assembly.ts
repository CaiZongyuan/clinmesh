import { z } from 'zod'
import { worldModeSchema, type WorldMode } from './his.ts'

export { worldModeSchema, type WorldMode }

const nonBlankStringSchema = z.string().trim().min(1)

export const CAPABILITY_PORT_KEYS = [
  'staff-identity',
  'patient-encounter-feed',
  'service-request-feed',
  'diagnostic-report-feed',
  'critical-alert-status',
  'medication-list',
  'payment-gate-policy',
  'charge-capture',
  'external-clinical-write',
  'external-evidence-source',
  'patient-channel',
] as const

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

export const capabilityPortKeySchema = z.enum(CAPABILITY_PORT_KEYS)
export type CapabilityPortKey = z.infer<typeof capabilityPortKeySchema>

export const capabilityScopeSchema = z.enum(['full-hospital', 'specialist-lite'])
export type CapabilityScope = z.infer<typeof capabilityScopeSchema>

export const paymentGatePolicySchema = z.enum(['required', 'external', 'waived'])
export type PaymentGatePolicy = z.infer<typeof paymentGatePolicySchema>

export const CAPABILITY_PROVIDERS = ['internal', 'external-adapter', 'unconnected'] as const
export const capabilityProviderSchema = z.enum(CAPABILITY_PROVIDERS)
export type CapabilityProvider = z.infer<typeof capabilityProviderSchema>

export const CAPABILITY_ACCESS_LEVELS = [
  'L0.5-upload',
  'L1-readonly',
  'L2-context-launch',
  'L3-controlled-write',
  'full-internal',
] as const
export const capabilityAccessLevelSchema = z.enum(CAPABILITY_ACCESS_LEVELS)
export type CapabilityAccessLevel = z.infer<typeof capabilityAccessLevelSchema>

export const DEFAULT_INTERNAL_CAPABILITY_SOURCE_LABEL_ZH = 'ClinMesh 内置模块'
export const DEFAULT_UNCONNECTED_CAPABILITY_SOURCE_LABEL_ZH = '未接入'

export const capabilityBindingSchema = z.object({
  provider: capabilityProviderSchema,
  accessLevel: capabilityAccessLevelSchema,
  sourceLabelZh: nonBlankStringSchema,
}).strict()

export type CapabilityBinding = z.infer<typeof capabilityBindingSchema>

export const capabilityBindingsSchema = z.partialRecord(capabilityPortKeySchema, capabilityBindingSchema)

export type CapabilityBindings = z.infer<typeof capabilityBindingsSchema>

export const capabilityMatrixItemSchema = z.object({
  portKey: capabilityPortKeySchema,
  provider: capabilityProviderSchema,
  accessLevel: capabilityAccessLevelSchema,
  readOnly: z.boolean(),
  sourceLabelZh: nonBlankStringSchema,
}).strict()

export type CapabilityMatrixItem = z.infer<typeof capabilityMatrixItemSchema>

export const capabilityMatrixResponseSchema = z.object({
  items: z.array(capabilityMatrixItemSchema).length(CAPABILITY_PORT_KEYS.length),
}).strict()

export type CapabilityMatrixResponse = z.infer<typeof capabilityMatrixResponseSchema>
