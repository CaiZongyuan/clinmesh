import type { LlmLocalSource } from '@clinmesh/contracts/agent-sessions'
import type { ClinMeshAssetManifest } from '@clinmesh/contracts/data-foundation'
import type {
  PolicyEnforcementMode,
  PolicyEvaluationAssetDescriptor,
  PolicyEvaluationResult,
  ProviderEgressZone,
} from '@clinmesh/contracts/data-policy'
import {
  assetManifestToPolicyDescriptor,
  evaluateDataPolicy,
} from '@clinmesh/data-foundation/policy-evaluator'
import { classifyProviderEgressZone } from '../../../infrastructure/agents/provider-egress-zone.ts'
import { DataGovernanceError, type DataGovernancePort } from '../../data-governance/ports.ts'
import { AgentSessionError } from '../ports.ts'

export interface AgentEgressProviderDescriptor {
  readonly publicProvider?: string | undefined
  readonly providerId?: string | undefined
  readonly provider?: string | undefined
  readonly source?: LlmLocalSource | undefined
  readonly baseUrl?: string | undefined
  readonly egressZone?: ProviderEgressZone | undefined
  readonly isMock?: boolean | undefined
  readonly isInjected?: boolean | undefined
}

export type AgentEgressAssetInput =
  | { readonly assetId: string; readonly assetVersion?: string | undefined }
  | { readonly manifest: ClinMeshAssetManifest }
  | { readonly descriptor: PolicyEvaluationAssetDescriptor }

export interface EvaluateAgentAssetEgressInput {
  readonly workspaceId: string
  readonly actorId?: string | undefined
  readonly provider: AgentEgressProviderDescriptor
  readonly asset: AgentEgressAssetInput
  readonly includesRowData?: boolean | undefined
  readonly enforcementMode?: PolicyEnforcementMode | undefined
  readonly policyGateway?: Pick<DataGovernancePort, 'evaluatePolicy'> | undefined
}

function resolveProviderId(provider: AgentEgressProviderDescriptor): string | undefined {
  return provider.publicProvider ?? provider.providerId ?? provider.provider
}

function resolveEgressZone(provider: AgentEgressProviderDescriptor): ProviderEgressZone {
  if (provider.egressZone !== undefined) {
    return provider.egressZone
  }
  return classifyProviderEgressZone({
    provider: resolveProviderId(provider),
    source: provider.source,
    baseUrl: provider.baseUrl,
    isMock: provider.isMock,
    isInjected: provider.isInjected,
  })
}

/**
 * Evaluates whether sending a governed Data Asset to a resolved LLM provider is permitted
 * under the workspace's Data Policy Gateway (`advisory` default vs `strict`).
 *
 * When `policyGateway` (`DataGovernancePort`) is supplied, uses the authoritative workspace
 * enforcement mode from Data Catalog SQLite and records audit events for `advisory` and `deny`.
 */
export function evaluateAgentAssetEgress(
  input: EvaluateAgentAssetEgressInput,
): PolicyEvaluationResult {
  const targetEgressZone = resolveEgressZone(input.provider)
  const providerId = resolveProviderId(input.provider)
  const includesRowData = input.includesRowData ?? true

  if (input.policyGateway !== undefined) {
    const actor = {
      workspaceId: input.workspaceId,
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
    }
    try {
      if ('assetId' in input.asset) {
        return input.policyGateway.evaluatePolicy(actor, {
          assetId: input.asset.assetId,
          ...(input.asset.assetVersion === undefined ? {} : { assetVersion: input.asset.assetVersion }),
          operation: 'llm-egress',
          targetEgressZone,
          includesRowData,
          ...(providerId === undefined ? {} : { providerId }),
        })
      }
      const descriptor = 'manifest' in input.asset
        ? assetManifestToPolicyDescriptor(input.asset.manifest)
        : input.asset.descriptor
      return input.policyGateway.evaluatePolicy(actor, {
        asset: descriptor,
        operation: 'llm-egress',
        targetEgressZone,
        includesRowData,
        ...(providerId === undefined ? {} : { providerId }),
      })
    } catch (error) {
      if (error instanceof DataGovernanceError) {
        const status = error.status === 404 ? 404 : error.status === 403 ? 403 : 400
        throw new AgentSessionError('AGENT_SESSION_INVALID', error.message, status)
      }
      throw error
    }
  }

  if ('assetId' in input.asset) {
    throw new AgentSessionError(
      'POLICY_LLM_EGRESS_BLOCKED',
      `Cannot verify catalog asset "${input.asset.assetId}" egress without a configured policyGateway port.`,
      403,
    )
  }

  const descriptor = 'manifest' in input.asset
    ? assetManifestToPolicyDescriptor(input.asset.manifest)
    : input.asset.descriptor

  return evaluateDataPolicy({
    asset: descriptor,
    operation: 'llm-egress',
    enforcementMode: input.enforcementMode ?? 'advisory',
    targetEgressZone,
    includesRowData,
  })
}

/**
 * Evaluates agent LLM egress policy and throws `AgentSessionError('POLICY_LLM_EGRESS_BLOCKED', ..., 403)`
 * when blocked (e.g. `controlled-deidentified` asset sent to cloud APIs or `~/.claude`/`~/.codex` in `strict` mode).
 */
export function assertAgentAssetEgressAllowed(
  input: EvaluateAgentAssetEgressInput,
): PolicyEvaluationResult {
  const result = evaluateAgentAssetEgress(input)
  if (!result.allowed) {
    throw new AgentSessionError('POLICY_LLM_EGRESS_BLOCKED', result.message, 403)
  }
  return result
}
