import { z } from 'zod'
import { commandResponseSchema, roleCodeSchema, type RoleCode } from './his.ts'
import {
  ASSEMBLY_PRESET_DEFINITIONS,
  ASSEMBLY_PRESET_IDS,
  CONTRACT_MODULE_IDS,
  DEMO_PROFILE_CAPABILITY_KEYS,
  DEMO_PROFILE_CAPABILITY_LABELS_ZH,
  DEMO_PROFILE_DISABLED_CAPABILITIES,
  DEMO_PROFILE_ERROR_CODE,
  DEMO_PROFILE_IDS,
  OPERATION_OWNER_MODULES,
  assemblyPresetIdSchema,
  capabilityScopeSchema,
  contractModuleIdSchema,
  demoProfileCapabilityKeySchema,
  demoProfileIdSchema,
  getAssemblyPresetDefinition,
  isDemoProfileCapabilityDisabled,
  isDemoProfileNoiseReductionEnabled,
  operationOwnerModuleSchema,
  paymentGatePolicySchema,
  resolveDemoProfile,
  worldModeSchema,
  type AssemblyPresetDefinition,
  type AssemblyPresetId,
  type CapabilityScope,
  type ContractModuleId,
  type DemoProfileCapabilityKey,
  type DemoProfileId,
  type OperationOwnerModule,
  type PaymentGatePolicy,
  type WorldMode,
} from './module-ids.ts'

export {
  ASSEMBLY_PRESET_DEFINITIONS,
  ASSEMBLY_PRESET_IDS,
  CONTRACT_MODULE_IDS,
  DEMO_PROFILE_CAPABILITY_KEYS,
  DEMO_PROFILE_CAPABILITY_LABELS_ZH,
  DEMO_PROFILE_DISABLED_CAPABILITIES,
  DEMO_PROFILE_ERROR_CODE,
  DEMO_PROFILE_IDS,
  OPERATION_OWNER_MODULES,
  assemblyPresetIdSchema,
  capabilityScopeSchema,
  contractModuleIdSchema,
  demoProfileCapabilityKeySchema,
  demoProfileIdSchema,
  getAssemblyPresetDefinition,
  isDemoProfileCapabilityDisabled,
  isDemoProfileNoiseReductionEnabled,
  operationOwnerModuleSchema,
  paymentGatePolicySchema,
  resolveDemoProfile,
  worldModeSchema,
  type AssemblyPresetDefinition,
  type AssemblyPresetId,
  type CapabilityScope,
  type ContractModuleId,
  type DemoProfileCapabilityKey,
  type DemoProfileId,
  type OperationOwnerModule,
  type PaymentGatePolicy,
  type WorldMode,
}

const nonBlankStringSchema = z.string().trim().min(1)

export const DEPLOYMENT_POLICY_ERROR_CODE = 'DEPLOYMENT_POLICY_DISABLED' as const

export const DEPLOYMENT_POLICY_KEYS = [
  'external-llm',
  'cloud-and-browser-voice',
  'remote-distribution',
  'local-file-export',
  'plugin-write-business-db',
  'byok-model-keys',
  'local-cli-credentials',
  'external-agent-grants',
] as const

export const deploymentPolicyKeySchema = z.enum(DEPLOYMENT_POLICY_KEYS)
export type DeploymentPolicyKey = z.infer<typeof deploymentPolicyKeySchema>

export const maxPatientDocumentBytes = 20 * 1024 * 1024
export const patientDocumentPolicySchema = z.strictObject({
  fileBytes: z.int().min(1).max(maxPatientDocumentBytes),
  sessionBytes: z.int().min(1).max(400 * 1024 * 1024),
  retentionDays: z.int().min(1).max(3650),
}).refine(policy => policy.sessionBytes >= policy.fileBytes)
export const defaultPatientDocumentPolicy = { fileBytes: 8 * 1024 * 1024, sessionBytes: 32 * 1024 * 1024, retentionDays: 30 }

export const deploymentPolicySchema = z.object({
  patientDocuments: patientDocumentPolicySchema.optional(),
  externalLlm: z.boolean(),
  cloudAndBrowserVoice: z.boolean(),
  remoteDistribution: z.boolean(),
  localFileExport: z.boolean(),
  localFileExportAllowedRoles: z.array(roleCodeSchema).default([]),
  pluginWriteBusinessDb: z.boolean(),
  byokModelKeys: z.boolean(),
  localCliCredentials: z.boolean(),
  externalAgentGrants: z.boolean(),
}).strict()

export type DeploymentPolicy = z.infer<typeof deploymentPolicySchema>

export const updateDeploymentPolicyRequestSchema = z.object({
  patientDocuments: patientDocumentPolicySchema.optional(),
  externalLlm: z.boolean().optional(),
  cloudAndBrowserVoice: z.boolean().optional(),
  remoteDistribution: z.boolean().optional(),
  localFileExport: z.boolean().optional(),
  localFileExportAllowedRoles: z.array(roleCodeSchema).optional(),
  pluginWriteBusinessDb: z.boolean().optional(),
  byokModelKeys: z.boolean().optional(),
  localCliCredentials: z.boolean().optional(),
  externalAgentGrants: z.boolean().optional(),
}).strict().refine(
  value => Object.values(value).some(entry => entry !== undefined),
  { message: 'At least one deployment policy field must be provided' },
)

export type UpdateDeploymentPolicyRequest = z.infer<typeof updateDeploymentPolicyRequestSchema>

export const deploymentPolicyResponseSchema = z.object({
  worldMode: worldModeSchema,
  policy: deploymentPolicySchema,
  isCustom: z.boolean(),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()

export type DeploymentPolicyResponse = z.infer<typeof deploymentPolicyResponseSchema>

export const updateDeploymentPolicyResponseSchema = commandResponseSchema(deploymentPolicyResponseSchema)
export type UpdateDeploymentPolicyResponse = z.infer<typeof updateDeploymentPolicyResponseSchema>

export function createDefaultDeploymentPolicy(
  worldMode: WorldMode,
  options: { readonly isDevelopmentMode?: boolean | undefined } = {},
): DeploymentPolicy {
  if (worldMode === 'live') {
    return {
      externalLlm: false,
      cloudAndBrowserVoice: false,
      remoteDistribution: false,
      localFileExport: false,
      localFileExportAllowedRoles: [],
      pluginWriteBusinessDb: false,
      byokModelKeys: false,
      localCliCredentials: false,
      externalAgentGrants: false,
    }
  }
  return {
    externalLlm: true,
    cloudAndBrowserVoice: true,
    remoteDistribution: true,
    localFileExport: true,
    localFileExportAllowedRoles: [],
    pluginWriteBusinessDb: true,
    byokModelKeys: true,
    localCliCredentials: options.isDevelopmentMode ?? true,
    externalAgentGrants: true,
  }
}

export function resolveDeploymentPolicy(
  policy: DeploymentPolicy | undefined,
  worldMode: WorldMode,
  options: { readonly isDevelopmentMode?: boolean | undefined } = {},
): DeploymentPolicy {
  if (policy === undefined) {
    return createDefaultDeploymentPolicy(worldMode, options)
  }
  return {
    ...policy,
    localFileExportAllowedRoles: [...new Set(policy.localFileExportAllowedRoles)].toSorted(),
  }
}

export function isDeploymentPolicyKeyAllowed(
  policy: DeploymentPolicy,
  key: DeploymentPolicyKey,
  options: { readonly roleCode?: RoleCode | string | undefined } = {},
): boolean {
  switch (key) {
    case 'external-llm':
      return policy.externalLlm
    case 'cloud-and-browser-voice':
      return policy.cloudAndBrowserVoice
    case 'remote-distribution':
      return policy.remoteDistribution
    case 'local-file-export': {
      if (policy.localFileExport) return true
      if (options.roleCode !== undefined && policy.localFileExportAllowedRoles.includes(options.roleCode as RoleCode)) {
        return true
      }
      return false
    }
    case 'plugin-write-business-db':
      return policy.pluginWriteBusinessDb
    case 'byok-model-keys':
      return policy.byokModelKeys
    case 'local-cli-credentials':
      return policy.localCliCredentials
    case 'external-agent-grants':
      return policy.externalAgentGrants
  }
}

export const credentialProviderKindSchema = z.enum(['openai-compatible', 'anthropic', 'gemini'])
export type CredentialProviderKind = z.infer<typeof credentialProviderKindSchema>

export const llmCredentialUpsertRequestSchema = z.object({
  provider: credentialProviderKindSchema,
  apiKey: z.string().trim().min(1).max(2_048),
  baseUrl: z.string().trim().max(500).optional(),
}).strict()
export type LlmCredentialUpsertRequest = z.infer<typeof llmCredentialUpsertRequestSchema>

export const voiceCredentialUpsertRequestSchema = z.object({
  apiKey: z.string().trim().min(1).max(2_048),
  workspace: z.string().trim().max(128).optional(),
}).strict()
export type VoiceCredentialUpsertRequest = z.infer<typeof voiceCredentialUpsertRequestSchema>

export const storedCredentialEntryStatusSchema = z.object({
  configured: z.boolean(),
  keyPreview: z.string().nullable(),
  updatedAt: z.string().nullable(),
}).strict()
export type StoredCredentialEntryStatus = z.infer<typeof storedCredentialEntryStatusSchema>

export const llmCredentialStatusSchema = storedCredentialEntryStatusSchema.extend({
  provider: credentialProviderKindSchema,
  baseUrl: z.string().nullable().optional(),
}).strict()
export type LlmCredentialStatus = z.infer<typeof llmCredentialStatusSchema>

export const voiceCredentialStatusSchema = storedCredentialEntryStatusSchema.extend({
  workspace: z.string().nullable(),
}).strict()
export type VoiceCredentialStatus = z.infer<typeof voiceCredentialStatusSchema>

export const serverCredentialsStatusResponseSchema = z.object({
  llm: z.record(credentialProviderKindSchema, llmCredentialStatusSchema),
  voice: voiceCredentialStatusSchema,
}).strict()
export type ServerCredentialsStatusResponse = z.infer<typeof serverCredentialsStatusResponseSchema>

export const llmCredentialUpsertResponseSchema = z.object({
  credential: llmCredentialStatusSchema,
}).strict()
export type LlmCredentialUpsertResponse = z.infer<typeof llmCredentialUpsertResponseSchema>

export const llmCredentialDeleteResponseSchema = z.object({
  deleted: z.boolean(),
  provider: credentialProviderKindSchema,
}).strict()
export type LlmCredentialDeleteResponse = z.infer<typeof llmCredentialDeleteResponseSchema>

export const voiceCredentialUpsertResponseSchema = z.object({
  credential: voiceCredentialStatusSchema,
}).strict()
export type VoiceCredentialUpsertResponse = z.infer<typeof voiceCredentialUpsertResponseSchema>

export const voiceCredentialDeleteResponseSchema = z.object({
  deleted: z.boolean(),
}).strict()
export type VoiceCredentialDeleteResponse = z.infer<typeof voiceCredentialDeleteResponseSchema>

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

export const capabilityPortKeySchema = z.enum(CAPABILITY_PORT_KEYS)
export type CapabilityPortKey = z.infer<typeof capabilityPortKeySchema>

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
export const DEFAULT_UNCONNECTED_PATIENT_CHANNEL_SOURCE_LABEL_ZH = '未接入（采用人工触达）'

export const CAPABILITY_OUTREACH_MODES = ['manual-contact', 'automatic-port'] as const
export const capabilityOutreachModeSchema = z.enum(CAPABILITY_OUTREACH_MODES)
export type CapabilityOutreachMode = z.infer<typeof capabilityOutreachModeSchema>

export const capabilityBindingSchema = z.object({
  provider: capabilityProviderSchema,
  accessLevel: capabilityAccessLevelSchema,
  sourceLabelZh: nonBlankStringSchema,
}).strict()

export type CapabilityBinding = z.infer<typeof capabilityBindingSchema>

export const capabilityBindingsSchema = z.partialRecord(capabilityPortKeySchema, capabilityBindingSchema)

export type CapabilityBindings = z.infer<typeof capabilityBindingsSchema>

export const CAPABILITY_SYNC_STATUSES = ['ok', 'interrupted'] as const
export const capabilitySyncStatusSchema = z.enum(CAPABILITY_SYNC_STATUSES)
export type CapabilitySyncStatus = z.infer<typeof capabilitySyncStatusSchema>

export const capabilityMatrixItemSchema = z.object({
  portKey: capabilityPortKeySchema,
  provider: capabilityProviderSchema,
  configuredProvider: capabilityProviderSchema.optional(),
  accessLevel: capabilityAccessLevelSchema,
  readOnly: z.boolean(),
  sourceLabelZh: nonBlankStringSchema,
  syncStatus: capabilitySyncStatusSchema.optional(),
  outreachMode: capabilityOutreachModeSchema.optional(),
}).strict()

export type CapabilityMatrixItem = z.infer<typeof capabilityMatrixItemSchema>

export const capabilityPluginStatusSchema = z.object({
  moduleId: contractModuleIdSchema,
  enabled: z.boolean(),
  readOnlyDegraded: z.boolean().optional(),
  writeDisabledByPolicy: deploymentPolicyKeySchema.optional(),
}).strict()

export type CapabilityPluginStatus = z.infer<typeof capabilityPluginStatusSchema>

export const capabilityDeploymentPolicyItemSchema = z.object({
  item: deploymentPolicyKeySchema,
  allowed: z.boolean(),
}).strict()

export type CapabilityDeploymentPolicyItem = z.infer<typeof capabilityDeploymentPolicyItemSchema>

export const launchSignatureModeSchema = z.enum(['asymmetric', 'hmac-degraded', 'disabled'])
export type LaunchSignatureMode = z.infer<typeof launchSignatureModeSchema>

export const AGENT_WRITE_APPROVAL_MODES = ['per-item', 'batch', 'auto'] as const
export const agentWriteApprovalModeSchema = z.enum(AGENT_WRITE_APPROVAL_MODES)
export type AgentWriteApprovalMode = z.infer<typeof agentWriteApprovalModeSchema>

export const agentWriteApprovalConfigSchema = z.object({
  operations: z.record(z.string().min(1), agentWriteApprovalModeSchema),
}).strict()
export type AgentWriteApprovalConfig = z.infer<typeof agentWriteApprovalConfigSchema>

export const capabilityAgentWriteApprovalItemSchema = z.object({
  operationId: z.string().min(1),
  mode: agentWriteApprovalModeSchema,
}).strict()
export type CapabilityAgentWriteApprovalItem = z.infer<typeof capabilityAgentWriteApprovalItemSchema>

export const referenceDataLevelSchema = z.enum(['full', 'builtin-seed', 'fixture'])
export type ReferenceDataLevel = z.infer<typeof referenceDataLevelSchema>
export const DEFAULT_REFERENCE_DATA_LEVEL = referenceDataLevelSchema.enum.fixture

export const guidelineVerificationLevelSchema = z.enum(['full-text', 'anchor-fingerprint', 'unavailable'])
export type GuidelineVerificationLevel = z.infer<typeof guidelineVerificationLevelSchema>
export const DEFAULT_GUIDELINE_VERIFICATION_LEVEL = guidelineVerificationLevelSchema.enum.unavailable

export const capabilityMatrixResponseSchema = z.object({
  items: z.array(capabilityMatrixItemSchema).length(CAPABILITY_PORT_KEYS.length),
  referenceDataLevel: referenceDataLevelSchema.default(DEFAULT_REFERENCE_DATA_LEVEL),
  guidelineVerificationLevel: guidelineVerificationLevelSchema.default(DEFAULT_GUIDELINE_VERIFICATION_LEVEL),
  plugins: z.array(capabilityPluginStatusSchema),
  deploymentPolicy: z.array(capabilityDeploymentPolicyItemSchema).length(DEPLOYMENT_POLICY_KEYS.length),
  launchSignature: launchSignatureModeSchema,
  agentWriteApproval: z.array(capabilityAgentWriteApprovalItemSchema).default([]),
}).strict()

export type CapabilityMatrixResponse = z.infer<typeof capabilityMatrixResponseSchema>
