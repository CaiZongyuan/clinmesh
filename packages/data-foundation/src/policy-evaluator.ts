import type {
  AssetOrigin,
  ClinMeshAssetManifest,
  ClinMeshDataContract,
  DataClassification,
} from '@clinmesh/contracts/data-foundation'
import {
  DEFAULT_POLICY_ENFORCEMENT_MODE,
  buildDefaultDataUsagePolicy,
  policyEvaluationResultSchema,
  type DataNature,
  type DataUsagePolicy,
  type FieldDerivation,
  type PolicyDecision,
  type PolicyEnforcementMode,
  type PolicyEvaluationAssetDescriptor,
  type PolicyEvaluationResult,
  type PolicyOperationKind,
  type PolicyReasonCode,
  type ProviderEgressZone,
  type UsagePolicyRule,
} from '@clinmesh/contracts/data-policy'

export interface PolicyAssetInput {
  readonly assetId?: string | undefined
  readonly assetVersion?: string | undefined
  readonly classification: DataClassification
  readonly origin?: AssetOrigin | undefined
  readonly nature?: DataNature | undefined
  readonly usagePolicy?: DataUsagePolicy | undefined
  readonly license?: { readonly id?: string | undefined; readonly redistribution: boolean } | undefined
  readonly licenseRedistribution?: boolean | undefined
  readonly deidentification?: { readonly noDirectIdentifiers?: boolean | undefined } | undefined
  readonly deidentificationNoDirectIdentifiers?: boolean | undefined
  readonly containsCaseTruth?: boolean | undefined
  readonly containsRawPhi?: boolean | undefined
  readonly fieldDerivations?: readonly FieldDerivation[] | undefined
}

export interface EvaluateDataPolicyInput {
  readonly asset: PolicyAssetInput
  readonly operation: PolicyOperationKind
  readonly enforcementMode?: PolicyEnforcementMode | undefined
  readonly targetEgressZone?: ProviderEgressZone | undefined
  readonly includesRowData?: boolean | undefined
  readonly containsCaseTruth?: boolean | undefined
  readonly containsRawPhi?: boolean | undefined
  readonly fieldDerivations?: readonly FieldDerivation[] | undefined
  readonly evaluatedAt?: string | undefined
}

/**
 * Resolves effective `DataNature` fail-closed: synthetic or authored-synthetic assets
 * can NEVER impersonate `'observed'` data (even if `nature: 'observed'` is supplied).
 */
export function inferEffectiveDataNature(asset: {
  readonly classification: DataClassification
  readonly origin?: AssetOrigin | undefined
  readonly nature?: DataNature | undefined
}): DataNature {
  if (asset.classification === 'synthetic' || asset.origin === 'authored-synthetic') {
    return asset.nature === 'mixed' ? 'mixed' : 'simulated'
  }
  if (asset.nature !== undefined) return asset.nature
  if (asset.classification === 'reference-licensed' || asset.origin === 'reference-standard') {
    return 'reference'
  }
  return 'observed'
}

export function resolveEffectiveLicenseRedistribution(asset: PolicyAssetInput): boolean {
  const defaultRedistribution =
    asset.classification !== 'controlled-deidentified'
    && asset.classification !== 'reference-licensed'
  return asset.license?.redistribution ?? asset.licenseRedistribution ?? defaultRedistribution
}

export function resolveEffectiveUsagePolicy(asset: PolicyAssetInput): DataUsagePolicy {
  const redistribution = resolveEffectiveLicenseRedistribution(asset)
  return asset.usagePolicy ?? buildDefaultDataUsagePolicy({
    classification: asset.classification,
    nature: asset.nature,
    redistribution,
  })
}

/**
 * Shared Guard 3 checker used by both `evaluateDataPolicy` and `assertRemoteVisibilityAllowed`.
 * Returns human-readable reasons why an asset cannot be redistributed to a public remote.
 */
export function findPublicRemoteRedistributionViolations(
  asset: PolicyAssetInput,
  effectiveUsagePolicy?: DataUsagePolicy,
): string[] {
  const reasons: string[] = []
  const licenseRedistribution = resolveEffectiveLicenseRedistribution(asset)
  const usagePolicy = effectiveUsagePolicy ?? resolveEffectiveUsagePolicy(asset)

  if (asset.origin === 'deidentified-real') {
    reasons.push('asset origin is "deidentified-real" and requires a private remote')
  }
  if (asset.classification === 'controlled-deidentified') {
    reasons.push('asset classification is "controlled-deidentified" and requires a private remote')
  }
  if (!licenseRedistribution) {
    const licenseSuffix = asset.license?.id !== undefined ? ` "${asset.license.id}"` : ''
    reasons.push(`asset license${licenseSuffix} forbids redistribution (redistribution: false)`)
  }
  if (usagePolicy.redistribution !== 'allow') {
    reasons.push(`asset usagePolicy.redistribution is "${usagePolicy.redistribution}" and requires a private remote`)
  }
  return reasons
}

export function assetManifestToPolicyDescriptor(
  manifest: ClinMeshAssetManifest,
  contracts?: readonly ClinMeshDataContract[],
): PolicyEvaluationAssetDescriptor {
  const fieldDerivations: FieldDerivation[] = []
  if (contracts !== undefined) {
    for (const contract of contracts) {
      for (const field of contract.fields) {
        if (field.derivation !== undefined) {
          fieldDerivations.push(field.derivation)
        }
      }
    }
  }

  return {
    assetId: manifest.id,
    assetVersion: manifest.version,
    classification: manifest.classification,
    ...(manifest.origin === undefined ? {} : { origin: manifest.origin }),
    ...(manifest.nature === undefined ? {} : { nature: manifest.nature }),
    ...(manifest.usagePolicy === undefined ? {} : { usagePolicy: manifest.usagePolicy }),
    licenseRedistribution: manifest.license.redistribution,
    ...(manifest.deidentification === undefined
      ? {}
      : { deidentificationNoDirectIdentifiers: manifest.deidentification.noDirectIdentifiers }),
    ...(fieldDerivations.length > 0 ? { fieldDerivations } : {}),
  }
}

function buildResult(input: {
  readonly allowed: boolean
  readonly decision: PolicyDecision
  readonly enforcementMode: PolicyEnforcementMode
  readonly operation: PolicyOperationKind
  readonly reasonCode: PolicyReasonCode
  readonly permanentGuardTriggered: boolean
  readonly message: string
  readonly advisoryWarnings?: readonly string[]
  readonly effectiveUsagePolicy: DataUsagePolicy
  readonly evaluatedAt: string
}): PolicyEvaluationResult {
  return policyEvaluationResultSchema.parse({
    allowed: input.allowed,
    decision: input.decision,
    enforcementMode: input.enforcementMode,
    operation: input.operation,
    reasonCode: input.reasonCode,
    permanentGuardTriggered: input.permanentGuardTriggered,
    message: input.message,
    advisoryWarnings: [...(input.advisoryWarnings ?? [])],
    effectiveUsagePolicy: input.effectiveUsagePolicy,
    evaluatedAt: input.evaluatedAt,
  })
}

function buildConfigurableRestrictedResult(input: {
  readonly enforcementMode: PolicyEnforcementMode
  readonly operation: PolicyOperationKind
  readonly strictReasonCode: PolicyReasonCode
  readonly advisoryReasonCode: PolicyReasonCode
  readonly label: string
  readonly detail: string
  readonly effectiveUsagePolicy: DataUsagePolicy
  readonly evaluatedAt: string
}): PolicyEvaluationResult {
  if (input.enforcementMode === 'strict') {
    return buildResult({
      allowed: false,
      decision: 'deny',
      enforcementMode: input.enforcementMode,
      operation: input.operation,
      reasonCode: input.strictReasonCode,
      permanentGuardTriggered: false,
      message: `Blocked ${input.label} in strict mode: ${input.detail}`,
      effectiveUsagePolicy: input.effectiveUsagePolicy,
      evaluatedAt: input.evaluatedAt,
    })
  }
  return buildResult({
    allowed: true,
    decision: 'advisory',
    enforcementMode: input.enforcementMode,
    operation: input.operation,
    reasonCode: input.advisoryReasonCode,
    permanentGuardTriggered: false,
    message: `Advisory ${input.label} warning (allowed in advisory mode): ${input.detail}`,
    advisoryWarnings: [input.detail],
    effectiveUsagePolicy: input.effectiveUsagePolicy,
    evaluatedAt: input.evaluatedAt,
  })
}

/**
 * Fail-closed usage rule evaluation: omitting `targetEgressZone` defaults conservatively to `'cloud'`.
 */
function isUsageRuleRestricted(
  rule: UsagePolicyRule,
  targetEgressZone: ProviderEgressZone | undefined,
): boolean {
  if (rule === 'deny') return true
  if (rule === 'self-hosted-only') {
    return (targetEgressZone ?? 'cloud') === 'cloud'
  }
  return false
}

/**
 * Pure deterministic Policy Gateway evaluator.
 *
 * Enforces:
 * 1. Four permanent hard guards (ALWAYS fail-closed, regardless of `advisory` vs `strict`):
 *    - `POLICY_CASE_TRUTH_FORBIDDEN`
 *    - `POLICY_RAW_PHI_FORBIDDEN`
 *    - `POLICY_PUBLIC_REMOTE_REDISTRIBUTION_BLOCKED`
 *    - `POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED`
 * 2. Configurable egress, remote-compute, and usage-rule guards (`advisory` default vs `strict`).
 */
export function evaluateDataPolicy(input: EvaluateDataPolicyInput): PolicyEvaluationResult {
  const enforcementMode: PolicyEnforcementMode = input.enforcementMode ?? DEFAULT_POLICY_ENFORCEMENT_MODE
  const evaluatedAt = input.evaluatedAt ?? new Date().toISOString()
  const asset = input.asset
  const effectiveUsagePolicy = resolveEffectiveUsagePolicy(asset)

  const containsCaseTruth = input.containsCaseTruth === true || asset.containsCaseTruth === true
  const containsRawPhi = input.containsRawPhi === true || asset.containsRawPhi === true
  const deidNoDirect = asset.deidentification?.noDirectIdentifiers ?? asset.deidentificationNoDirectIdentifiers
  const isDeidentifiedAsset =
    asset.classification === 'public-deidentified'
    || asset.classification === 'controlled-deidentified'
    || asset.origin === 'deidentified-real'

  const mergedFieldDerivations: readonly FieldDerivation[] = [
    ...(asset.fieldDerivations ?? []),
    ...(input.fieldDerivations ?? []),
  ]

  // ── Permanent Guard 1: Case Truth isolation ───────────────────────────────
  if (containsCaseTruth) {
    return buildResult({
      allowed: false,
      decision: 'deny',
      enforcementMode,
      operation: input.operation,
      reasonCode: 'POLICY_CASE_TRUTH_FORBIDDEN',
      permanentGuardTriggered: true,
      message: 'Case Truth and undisclosed Hidden Facts are permanently forbidden from reads, analytics, exports, and agent context.',
      effectiveUsagePolicy,
      evaluatedAt,
    })
  }

  // ── Permanent Guard 2: Raw PHI prohibition & de-identification attestation ─
  if (containsRawPhi || (isDeidentifiedAsset && deidNoDirect !== true)) {
    return buildResult({
      allowed: false,
      decision: 'deny',
      enforcementMode,
      operation: input.operation,
      reasonCode: 'POLICY_RAW_PHI_FORBIDDEN',
      permanentGuardTriggered: true,
      message: containsRawPhi
        ? 'Unredacted raw PHI is permanently forbidden in ClinMesh.'
        : `Asset with classification "${asset.classification}" requires a verified de-identification attestation (noDirectIdentifiers: true).`,
      effectiveUsagePolicy,
      evaluatedAt,
    })
  }

  // ── Permanent Guard 3: Public remote redistribution restriction ───────────
  if (input.operation === 'push-public-remote') {
    const blockedReasons = findPublicRemoteRedistributionViolations(asset, effectiveUsagePolicy)
    if (blockedReasons.length > 0) {
      return buildResult({
        allowed: false,
        decision: 'deny',
        enforcementMode,
        operation: input.operation,
        reasonCode: 'POLICY_PUBLIC_REMOTE_REDISTRIBUTION_BLOCKED',
        permanentGuardTriggered: true,
        message: `Refusing to push restricted asset to a public remote: ${blockedReasons.join('; ')}.`,
        effectiveUsagePolicy,
        evaluatedAt,
      })
    }
  }

  // ── Permanent Guard 4: No simulated/mixed/synthetic data in observed research ─
  if (input.operation === 'observed-research' || input.operation === 'observed-model-training') {
    const effectiveNature = inferEffectiveDataNature(asset)
    const hasSyntheticField = mergedFieldDerivations.includes('synthetic')
    if (effectiveNature === 'simulated' || effectiveNature === 'mixed' || hasSyntheticField) {
      const cause = hasSyntheticField
        ? 'fieldDerivations contains synthetic columns'
        : `effective data nature is "${effectiveNature}"`
      return buildResult({
        allowed: false,
        decision: 'deny',
        enforcementMode,
        operation: input.operation,
        reasonCode: 'POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED',
        permanentGuardTriggered: true,
        message: `Simulated or mixed data cannot enter "${input.operation}" (${cause}).`,
        effectiveUsagePolicy,
        evaluatedAt,
      })
    }
  }

  // ── Configurable Guard A: LLM egress ──────────────────────────────────────
  if (input.operation === 'llm-egress') {
    const targetEgressZone: ProviderEgressZone = input.targetEgressZone ?? 'cloud'
    const includesRowData = input.includesRowData ?? true
    const rule = effectiveUsagePolicy.llmEgress
    const restricted =
      rule === 'deny'
      || (rule === 'self-hosted-only' && targetEgressZone === 'cloud')
      || (rule === 'schema-only' && includesRowData && targetEgressZone === 'cloud')

    if (restricted) {
      const detail = rule === 'deny'
        ? 'Asset usagePolicy.llmEgress is "deny".'
        : rule === 'schema-only'
          ? `Asset usagePolicy.llmEgress is "schema-only" and row data cannot be sent to egress zone "${targetEgressZone}".`
          : `Asset usagePolicy.llmEgress is "self-hosted-only" and target egress zone is "${targetEgressZone}".`
      return buildConfigurableRestrictedResult({
        enforcementMode,
        operation: input.operation,
        strictReasonCode: 'POLICY_LLM_EGRESS_BLOCKED',
        advisoryReasonCode: 'POLICY_LLM_EGRESS_ADVISORY',
        label: 'LLM egress',
        detail,
        effectiveUsagePolicy,
        evaluatedAt,
      })
    }

    return buildResult({
      allowed: true,
      decision: 'allow',
      enforcementMode,
      operation: input.operation,
      reasonCode: 'POLICY_ALLOWED',
      permanentGuardTriggered: false,
      message: `LLM egress allowed for egress zone "${targetEgressZone}".`,
      effectiveUsagePolicy,
      evaluatedAt,
    })
  }

  // ── Configurable Guard B: Remote compute ──────────────────────────────────
  if (input.operation === 'remote-compute') {
    const targetEgressZone: ProviderEgressZone = input.targetEgressZone ?? 'cloud'
    const rule = effectiveUsagePolicy.remoteCompute
    if (isUsageRuleRestricted(rule, targetEgressZone)) {
      const detail = rule === 'deny'
        ? 'Asset usagePolicy.remoteCompute is "deny".'
        : `Asset usagePolicy.remoteCompute is "self-hosted-only" and target compute egress zone is "${targetEgressZone}".`
      return buildConfigurableRestrictedResult({
        enforcementMode,
        operation: input.operation,
        strictReasonCode: 'POLICY_REMOTE_COMPUTE_BLOCKED',
        advisoryReasonCode: 'POLICY_REMOTE_COMPUTE_ADVISORY',
        label: 'remote compute',
        detail,
        effectiveUsagePolicy,
        evaluatedAt,
      })
    }

    return buildResult({
      allowed: true,
      decision: 'allow',
      enforcementMode,
      operation: input.operation,
      reasonCode: 'POLICY_ALLOWED',
      permanentGuardTriggered: false,
      message: `Remote compute allowed for egress zone "${targetEgressZone}".`,
      effectiveUsagePolicy,
      evaluatedAt,
    })
  }

  // ── Configurable Guard C: General usage rules (read / analysis / observed-* / export) ─
  const mappedRule: UsagePolicyRule | undefined =
    input.operation === 'read'
      ? effectiveUsagePolicy.read
      : input.operation === 'analysis' || input.operation === 'observed-research'
        ? effectiveUsagePolicy.analysis
        : input.operation === 'observed-model-training'
          ? effectiveUsagePolicy.modelTraining
          : input.operation === 'export'
            ? effectiveUsagePolicy.export
            : undefined

  if (mappedRule !== undefined && isUsageRuleRestricted(mappedRule, input.targetEgressZone)) {
    const effectiveZone = input.targetEgressZone ?? 'cloud'
    const detail = mappedRule === 'deny'
      ? `Asset usage policy denies operation "${input.operation}".`
      : `Asset usage policy restricts "${input.operation}" to self-hosted environments (resolved egress zone: "${effectiveZone}").`
    return buildConfigurableRestrictedResult({
      enforcementMode,
      operation: input.operation,
      strictReasonCode: 'POLICY_USAGE_RULE_BLOCKED',
      advisoryReasonCode: 'POLICY_USAGE_RULE_ADVISORY',
      label: `operation "${input.operation}"`,
      detail,
      effectiveUsagePolicy,
      evaluatedAt,
    })
  }

  return buildResult({
    allowed: true,
    decision: 'allow',
    enforcementMode,
    operation: input.operation,
    reasonCode: 'POLICY_ALLOWED',
    permanentGuardTriggered: false,
    message: `Operation "${input.operation}" allowed by Data Usage Policy.`,
    effectiveUsagePolicy,
    evaluatedAt,
  })
}
