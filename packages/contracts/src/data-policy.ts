import { z } from 'zod'

export const dataNatureSchema = z.enum([
  'observed',
  'simulated',
  'mixed',
  'reference',
])

export const fieldDerivationSchema = z.enum([
  'observed',
  'normalized',
  'derived',
  'imputed',
  'annotated',
  'synthetic',
])

export const llmEgressPolicyRuleSchema = z.enum([
  'allow',
  'self-hosted-only',
  'schema-only',
  'deny',
])

export const usagePolicyRuleSchema = z.enum([
  'allow',
  'self-hosted-only',
  'deny',
])

export const dataUsagePolicySchema = z.object({
  read: usagePolicyRuleSchema,
  analysis: usagePolicyRuleSchema,
  llmEgress: llmEgressPolicyRuleSchema,
  remoteCompute: usagePolicyRuleSchema,
  modelTraining: usagePolicyRuleSchema,
  export: usagePolicyRuleSchema,
  redistribution: usagePolicyRuleSchema,
}).strict()

export const policyEnforcementModeSchema = z.enum([
  'advisory',
  'strict',
])

export const DEFAULT_POLICY_ENFORCEMENT_MODE = 'advisory' as const

export const providerEgressZoneSchema = z.enum([
  'self-hosted',
  'cloud',
])

export const egressZoneSchema = providerEgressZoneSchema

export const policyOperationKindSchema = z.enum([
  'read',
  'analysis',
  'observed-research',
  'observed-model-training',
  'llm-egress',
  'remote-compute',
  'export',
  'push-public-remote',
  'policy-mode-update',
])

export const policyDecisionSchema = z.enum([
  'allow',
  'advisory',
  'deny',
])

export const policyReasonCodeSchema = z.enum([
  'POLICY_ALLOWED',
  'POLICY_CASE_TRUTH_FORBIDDEN',
  'POLICY_RAW_PHI_FORBIDDEN',
  'POLICY_PUBLIC_REMOTE_REDISTRIBUTION_BLOCKED',
  'POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED',
  'POLICY_LLM_EGRESS_BLOCKED',
  'POLICY_LLM_EGRESS_ADVISORY',
  'POLICY_REMOTE_COMPUTE_BLOCKED',
  'POLICY_REMOTE_COMPUTE_ADVISORY',
  'POLICY_USAGE_RULE_BLOCKED',
  'POLICY_USAGE_RULE_ADVISORY',
  'POLICY_MODE_UPDATED',
  'POLICY_MODE_DOWNGRADED_TO_ADVISORY',
])

export const workspacePolicyConfigSchema = z.object({
  workspaceId: z.string().min(1).max(256),
  enforcementMode: policyEnforcementModeSchema.default('advisory'),
  updatedBy: z.string().min(1).max(256).optional(),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
}).strict()

export const updateWorkspacePolicyRequestSchema = z.object({
  enforcementMode: policyEnforcementModeSchema,
}).strict()

export const policyAuditEventSchema = z.object({
  eventId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(256),
  assetId: z.string().min(1).max(256).optional(),
  assetVersion: z.string().min(1).max(128).optional(),
  operation: policyOperationKindSchema,
  enforcementMode: policyEnforcementModeSchema,
  decision: policyDecisionSchema,
  reasonCode: policyReasonCodeSchema,
  permanentGuardTriggered: z.boolean(),
  targetEgressZone: providerEgressZoneSchema.optional(),
  providerId: z.string().min(1).max(256).optional(),
  actorId: z.string().min(1).max(256).optional(),
  message: z.string().min(1).max(2_000),
  advisoryWarnings: z.array(z.string().min(1).max(1_000)).default([]),
  recordedAt: z.iso.datetime({ offset: true }),
}).strict()

export const workspacePolicyResponseSchema = z.object({
  workspaceId: z.string().min(1).max(256),
  enforcementMode: policyEnforcementModeSchema,
  updatedBy: z.string().min(1).max(256).optional(),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  auditEvents: z.array(policyAuditEventSchema).optional(),
}).strict()

export const policyAssetClassificationSchema = z.enum([
  'synthetic',
  'public-deidentified',
  'controlled-deidentified',
  'reference-licensed',
])

export const policyAssetOriginSchema = z.enum([
  'authored-synthetic',
  'open-dataset',
  'deidentified-real',
  'reference-standard',
])

export const policyEvaluationAssetDescriptorSchema = z.object({
  assetId: z.string().min(1).max(256).optional(),
  assetVersion: z.string().min(1).max(128).optional(),
  classification: policyAssetClassificationSchema,
  origin: policyAssetOriginSchema.optional(),
  nature: dataNatureSchema.optional(),
  usagePolicy: dataUsagePolicySchema.optional(),
  licenseRedistribution: z.boolean().optional(),
  deidentificationNoDirectIdentifiers: z.boolean().optional(),
  containsCaseTruth: z.boolean().optional(),
  containsRawPhi: z.boolean().optional(),
  fieldDerivations: z.array(fieldDerivationSchema).optional(),
}).strict()

export const policyEvaluationRequestSchema = z.object({
  assetId: z.string().min(1).max(256).optional(),
  assetVersion: z.string().min(1).max(128).optional(),
  asset: policyEvaluationAssetDescriptorSchema.optional(),
  operation: policyOperationKindSchema,
  targetEgressZone: providerEgressZoneSchema.optional(),
  includesRowData: z.boolean().optional(),
  providerId: z.string().min(1).max(256).optional(),
  containsCaseTruth: z.boolean().optional(),
  containsRawPhi: z.boolean().optional(),
  fieldDerivations: z.array(fieldDerivationSchema).optional(),
}).strict().superRefine((value, ctx) => {
  const hasAssetId = value.assetId !== undefined
  const hasInlineAsset = value.asset !== undefined
  if (hasAssetId === hasInlineAsset) {
    ctx.addIssue({
      code: 'custom',
      path: hasAssetId ? ['asset'] : ['assetId'],
      message: hasAssetId
        ? 'Provide either assetId or inline asset descriptor, never both'
        : 'Either assetId or inline asset descriptor must be provided',
    })
  }
  if (!hasAssetId && value.assetVersion !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['assetVersion'],
      message: 'assetVersion may only be specified when assetId is provided',
    })
  }
})

export const policyEvaluationResultSchema = z.object({
  allowed: z.boolean(),
  decision: policyDecisionSchema,
  enforcementMode: policyEnforcementModeSchema,
  operation: policyOperationKindSchema,
  reasonCode: policyReasonCodeSchema,
  permanentGuardTriggered: z.boolean(),
  message: z.string().min(1).max(2_000),
  advisoryWarnings: z.array(z.string().min(1).max(1_000)),
  effectiveUsagePolicy: dataUsagePolicySchema,
  evaluatedAt: z.iso.datetime({ offset: true }),
  auditEventId: z.string().min(1).max(128).optional(),
}).strict()

export type DataNature = z.infer<typeof dataNatureSchema>
export type FieldDerivation = z.infer<typeof fieldDerivationSchema>
export type LlmEgressPolicyRule = z.infer<typeof llmEgressPolicyRuleSchema>
export type UsagePolicyRule = z.infer<typeof usagePolicyRuleSchema>
export type DataUsagePolicy = z.infer<typeof dataUsagePolicySchema>
export type PolicyEnforcementMode = z.infer<typeof policyEnforcementModeSchema>
export type ProviderEgressZone = z.infer<typeof providerEgressZoneSchema>
export type EgressZone = ProviderEgressZone
export type PolicyOperationKind = z.infer<typeof policyOperationKindSchema>
export type PolicyDecision = z.infer<typeof policyDecisionSchema>
export type PolicyReasonCode = z.infer<typeof policyReasonCodeSchema>
export type WorkspacePolicyConfig = z.infer<typeof workspacePolicyConfigSchema>
export type UpdateWorkspacePolicyRequest = z.infer<typeof updateWorkspacePolicyRequestSchema>
export type PolicyAuditEvent = z.infer<typeof policyAuditEventSchema>
export type WorkspacePolicyResponse = z.infer<typeof workspacePolicyResponseSchema>
export type PolicyEvaluationAssetDescriptor = z.infer<typeof policyEvaluationAssetDescriptorSchema>
export type PolicyEvaluationRequest = z.infer<typeof policyEvaluationRequestSchema>
export type PolicyEvaluationResult = z.infer<typeof policyEvaluationResultSchema>

export interface BuildDefaultDataUsagePolicyInput {
  readonly classification: z.infer<typeof policyAssetClassificationSchema>
  readonly nature?: DataNature | undefined
  readonly redistribution?: boolean | undefined
}

export function buildDefaultDataUsagePolicy(
  input: BuildDefaultDataUsagePolicyInput,
): DataUsagePolicy {
  switch (input.classification) {
    case 'controlled-deidentified':
      return {
        read: 'allow',
        analysis: 'self-hosted-only',
        llmEgress: 'self-hosted-only',
        remoteCompute: 'self-hosted-only',
        modelTraining: 'self-hosted-only',
        export: 'allow',
        redistribution: 'deny',
      }
    case 'reference-licensed': {
      // Fail-closed: licensed references default to non-redistributable unless explicitly allowed.
      const canRedistribute = input.redistribution === true
      return {
        read: 'allow',
        analysis: 'allow',
        llmEgress: 'allow',
        remoteCompute: canRedistribute ? 'allow' : 'self-hosted-only',
        modelTraining: canRedistribute ? 'allow' : 'self-hosted-only',
        export: canRedistribute ? 'allow' : 'deny',
        redistribution: canRedistribute ? 'allow' : 'deny',
      }
    }
    case 'public-deidentified': {
      const canRedistribute = input.redistribution !== false
      return {
        read: 'allow',
        analysis: 'allow',
        llmEgress: 'allow',
        remoteCompute: 'allow',
        modelTraining: input.nature === 'simulated' || input.nature === 'mixed' ? 'self-hosted-only' : 'allow',
        export: 'allow',
        redistribution: canRedistribute ? 'allow' : 'deny',
      }
    }
    case 'synthetic': {
      const canRedistribute = input.redistribution !== false
      return {
        read: 'allow',
        analysis: 'allow',
        llmEgress: 'allow',
        remoteCompute: 'allow',
        modelTraining: 'allow',
        export: 'allow',
        redistribution: canRedistribute ? 'allow' : 'deny',
      }
    }
  }
}
