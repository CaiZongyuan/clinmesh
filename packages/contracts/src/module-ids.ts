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
  'previsit',
  'outpatient',
  'inpatient',
  'clinical-proposal',
  'longitudinal-care',
  'case-simulation',
  'agent-runtime',
  'voice',
  'fhir-interop',
  'collaboration-canvas',
  'imaging-viewer',
  'lakehouse',
  'agent-mirage',
  'medical-spatial',
] as const

export const contractModuleIdSchema = z.enum(CONTRACT_MODULE_IDS)
export type ContractModuleId = z.infer<typeof contractModuleIdSchema>

export const OPERATION_OWNER_MODULES = ['kernel', ...CONTRACT_MODULE_IDS] as const
export const operationOwnerModuleSchema = z.enum(OPERATION_OWNER_MODULES)
export type OperationOwnerModule = z.infer<typeof operationOwnerModuleSchema>

export const worldModeSchema = z.enum(['sandbox', 'live'])
export type WorldMode = z.infer<typeof worldModeSchema>

export const capabilityScopeSchema = z.enum(['full-hospital', 'specialist-lite'])
export type CapabilityScope = z.infer<typeof capabilityScopeSchema>

export const paymentGatePolicySchema = z.enum(['required', 'external', 'waived'])
export type PaymentGatePolicy = z.infer<typeof paymentGatePolicySchema>

export const ASSEMBLY_PRESET_IDS = ['full-hospital', 'specialist-lite', 'p-01', 'p-02', 'p-03', 'previsit-only'] as const
export const assemblyPresetIdSchema = z.enum(ASSEMBLY_PRESET_IDS)
export type AssemblyPresetId = z.infer<typeof assemblyPresetIdSchema>

export const DEMO_PROFILE_IDS = ['full-hospital', 'm1-outpatient'] as const
export const demoProfileIdSchema = z.enum(DEMO_PROFILE_IDS)
export type DemoProfileId = z.infer<typeof demoProfileIdSchema>

export const DEMO_PROFILE_ERROR_CODE = 'DEMO_PROFILE_CAPABILITY_DISABLED' as const

export const DEMO_PROFILE_CAPABILITY_KEYS = [
  'care-plan',
  'followup-work-items',
  'followup-nurse',
  'patient-followup-and-results',
  'longitudinal-enrollment-and-multi-pack',
  'pathology-consultation',
  'inpatient',
] as const
export const demoProfileCapabilityKeySchema = z.enum(DEMO_PROFILE_CAPABILITY_KEYS)
export type DemoProfileCapabilityKey = z.infer<typeof demoProfileCapabilityKeySchema>

export const DEMO_PROFILE_CAPABILITY_LABELS_ZH: Readonly<Record<DemoProfileCapabilityKey, string>> = Object.freeze({
  'care-plan': '照护计划',
  'followup-work-items': '随访工作项与运营台',
  'followup-nurse': '随访护士岗',
  'patient-followup-and-results': '患者随访与结果页',
  'longitudinal-enrollment-and-multi-pack': '长期入组与多包操作',
  'pathology-consultation': '病理会诊',
  inpatient: '住院岗位',
})

export const DEMO_PROFILE_DISABLED_CAPABILITIES: Readonly<Record<DemoProfileId, readonly DemoProfileCapabilityKey[]>> = Object.freeze({
  'full-hospital': Object.freeze([]),
  'm1-outpatient': Object.freeze([...DEMO_PROFILE_CAPABILITY_KEYS]),
})

export function resolveDemoProfile(profile: DemoProfileId | undefined): DemoProfileId {
  return profile ?? 'full-hospital'
}

export function isDemoProfileCapabilityDisabled(
  profile: DemoProfileId | undefined,
  capability: DemoProfileCapabilityKey,
): boolean {
  return DEMO_PROFILE_DISABLED_CAPABILITIES[resolveDemoProfile(profile)].includes(capability)
}

export function isDemoProfileNoiseReductionEnabled(profile: DemoProfileId | undefined): boolean {
  return resolveDemoProfile(profile) === 'm1-outpatient'
}

export interface AssemblyPresetDefinition {
  readonly id: AssemblyPresetId
  readonly labelZh: string
  readonly worldMode: WorldMode
  readonly capabilityScope: CapabilityScope
  readonly defaultPaymentGatePolicy: PaymentGatePolicy
  readonly defaultEnabledModules: readonly ContractModuleId[]
  readonly optionalOutpatientSupported?: true
}

const FULL_HOSPITAL_PRESET_DEFAULT_MODULES: readonly ContractModuleId[] = Object.freeze([
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'diagnostics',
  'pharmacy',
  'billing',
  'drg-cn',
  'previsit',
  'outpatient',
  'inpatient',
  'clinical-proposal',
  'longitudinal-care',
  'case-simulation',
  'agent-runtime',
  'voice',
  'fhir-interop',
  'imaging-viewer',
])

const SPECIALIST_LITE_PRESET_DEFAULT_MODULES: readonly ContractModuleId[] = Object.freeze([
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'outpatient',
  'clinical-proposal',
  'longitudinal-care',
  'agent-runtime',
  'case-simulation',
])

const LIVE_PILOT_P01_DEFAULT_MODULES: readonly ContractModuleId[] = Object.freeze([
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'outpatient',
  'clinical-proposal',
  'agent-runtime',
])

const LIVE_PILOT_P02_DEFAULT_MODULES: readonly ContractModuleId[] = Object.freeze([
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'clinical-proposal',
  'longitudinal-care',
  'agent-runtime',
])

/** 规范装配预设。 */
export const ASSEMBLY_PRESET_DEFINITIONS: Readonly<Record<AssemblyPresetId, AssemblyPresetDefinition>> = Object.freeze({
  'previsit-only': Object.freeze({
    id: 'previsit-only',
    labelZh: '独立预问诊',
    worldMode: 'sandbox',
    capabilityScope: 'specialist-lite',
    defaultPaymentGatePolicy: 'external',
    defaultEnabledModules: Object.freeze(['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'previsit', 'agent-runtime'] as const),
  }),
  'full-hospital': Object.freeze({
    id: 'full-hospital',
    labelZh: '全院全景',
    worldMode: 'sandbox',
    capabilityScope: 'full-hospital',
    defaultPaymentGatePolicy: 'required',
    defaultEnabledModules: FULL_HOSPITAL_PRESET_DEFAULT_MODULES,
  }),
  'specialist-lite': Object.freeze({
    id: 'specialist-lite',
    labelZh: '专科轻切面',
    worldMode: 'sandbox',
    capabilityScope: 'specialist-lite',
    defaultPaymentGatePolicy: 'external',
    defaultEnabledModules: SPECIALIST_LITE_PRESET_DEFAULT_MODULES,
  }),
  'p-01': Object.freeze({
    id: 'p-01',
    labelZh: 'P-01 诊前与诊中协作',
    worldMode: 'live',
    capabilityScope: 'specialist-lite',
    defaultPaymentGatePolicy: 'external',
    defaultEnabledModules: LIVE_PILOT_P01_DEFAULT_MODULES,
  }),
  'p-02': Object.freeze({
    id: 'p-02',
    labelZh: 'P-02 检查结果闭环',
    worldMode: 'live',
    capabilityScope: 'specialist-lite',
    defaultPaymentGatePolicy: 'external',
    defaultEnabledModules: LIVE_PILOT_P02_DEFAULT_MODULES,
  }),
  'p-03': Object.freeze({
    id: 'p-03',
    labelZh: 'P-03 智能随访',
    worldMode: 'live',
    capabilityScope: 'specialist-lite',
    defaultPaymentGatePolicy: 'external',
    defaultEnabledModules: LIVE_PILOT_P02_DEFAULT_MODULES,
    optionalOutpatientSupported: true,
  }),
})

export function getAssemblyPresetDefinition(id: AssemblyPresetId): AssemblyPresetDefinition {
  return ASSEMBLY_PRESET_DEFINITIONS[id]
}
