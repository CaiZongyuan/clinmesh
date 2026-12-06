import type { PolicyEnforcementMode } from '@clinmesh/contracts/data-policy'
import { RESEARCH_CLINICAL_FIREWALL_NOTICE } from '@clinmesh/contracts/research'
import {
  independentVerificationReportSchema,
  layer2VerifierReviewSchema,
  type ExperimentOutputPayload,
  type IndependentVerificationReport,
  type Layer2VerifierReview,
  type LockedDatasetEntry,
  type StudyProtocol,
} from '@clinmesh/contracts/research-studio'
import type {
  IsolatedResearchReviewerLlmPort,
  IsolatedResearchReviewInput,
  IsolatedResearchReviewOutput,
} from '../ports.ts'
export type {
  IsolatedResearchReviewerLlmPort,
  IsolatedResearchReviewInput,
  IsolatedResearchReviewOutput,
}
import {
  buildDeterministicIsolatedMethodologyReview,
  evaluateLayer1DeterministicGates,
  type LockedDatasetPolicyContext,
} from '../domain/independent-verifier.ts'
import { computeMetricsReproducibilityHash } from '../infra/local-python-runner.ts'

export class DefaultIsolatedMethodologyReviewer implements IsolatedResearchReviewerLlmPort {
  readonly modelId = 'clinmesh-isolated-methodology-reviewer-v1'

  async reviewIsolatedReadOnly(
    input: IsolatedResearchReviewInput,
  ): Promise<IsolatedResearchReviewOutput> {
    return buildDeterministicIsolatedMethodologyReview({
      protocol: input.protocol,
      datasetLock: input.datasetLock,
      sanitizedAggregateMetrics: input.sanitizedAggregateMetrics,
      subgroups: input.subgroups,
      layer1Checks: input.layer1Checks,
    })
  }
}

export interface IndependentVerifierServiceOptions {
  readonly layer2Reviewer?: IsolatedResearchReviewerLlmPort | undefined
}

function summarizeAnalysisScriptForReview(script: string): string {
  const lines = script.split(/\r?\n/)
  const maxLines = 80
  const preview = lines.slice(0, maxLines).join('\n')
  if (lines.length <= maxLines) return preview
  return `${preview}\n... [truncated ${lines.length - maxLines} lines for read-only review]`
}

/**
 * Two-Layer Independent Verifier:
 * - Layer 1: 100% deterministic pure-code hard gates (ZERO LLM).
 * - Layer 2: Optional isolated read-only methodology reviewer (zero shared chat history,
 *            zero write tools, NEVER overrides a Layer 1 failure, and errors gracefully
 *            degrade to deterministic fallback notes without aborting verification).
 */
export class IndependentVerifierService {
  readonly #layer2Reviewer: IsolatedResearchReviewerLlmPort

  constructor(options?: IndependentVerifierServiceOptions) {
    this.#layer2Reviewer = options?.layer2Reviewer ?? new DefaultIsolatedMethodologyReviewer()
  }

  async verify(input: {
    readonly protocol: StudyProtocol
    readonly datasetLock: readonly LockedDatasetEntry[]
    readonly datasetPolicyContexts?: readonly LockedDatasetPolicyContext[] | undefined
    readonly enforcementMode?: PolicyEnforcementMode | undefined
    readonly analysisScript: string
    readonly outputs: ExperimentOutputPayload
    readonly rerunMetricsHash?: string | undefined
    readonly runLayer2Review?: boolean | undefined
  }): Promise<{
    readonly report: IndependentVerificationReport
    readonly computedPrimaryHash: string
  }> {
    const verifiedAt = new Date().toISOString()
    const computedPrimaryHash = computeMetricsReproducibilityHash(input.outputs)
    const effectiveRerunHash = input.rerunMetricsHash ?? input.outputs.rerunMetricsHash

    // Layer 1: 100% deterministic hard gates
    const layer1 = evaluateLayer1DeterministicGates({
      protocol: input.protocol,
      datasetLock: input.datasetLock,
      datasetPolicyContexts: input.datasetPolicyContexts,
      enforcementMode: input.enforcementMode,
      analysisScript: input.analysisScript,
      outputs: input.outputs,
      computedPrimaryHash,
      computedRerunHash: effectiveRerunHash,
      evaluatedAt: verifiedAt,
    })

    // Layer 2: Optional isolated read-only reviewer (strictly zero shared context, zero write tools)
    let layer2Review: Layer2VerifierReview | undefined
    if (input.runLayer2Review !== false) {
      const reviewInput: IsolatedResearchReviewInput = Object.freeze({
        protocol: structuredClone(input.protocol),
        datasetLock: structuredClone([...input.datasetLock]),
        analysisCodeSummary: summarizeAnalysisScriptForReview(input.analysisScript),
        sanitizedAggregateMetrics: structuredClone([...input.outputs.metrics]),
        subgroups: structuredClone([...input.outputs.subgroups]),
        layer1Checks: structuredClone([...layer1.layer1Checks]),
      })

      try {
        const rawReview = await this.#layer2Reviewer.reviewIsolatedReadOnly(reviewInput)
        layer2Review = layer2VerifierReviewSchema.parse({
          reviewedAt: new Date().toISOString(),
          modelId: this.#layer2Reviewer.modelId,
          isolatedContext: true,
          readOnlyVerified: true,
          verdict: rawReview.verdict,
          methodologyLimitations: [...rawReview.methodologyLimitations],
          counterexamples: [...rawReview.counterexamples],
          recommendations: [...rawReview.recommendations],
        })
      } catch (error) {
        const fallback = buildDeterministicIsolatedMethodologyReview({
          protocol: reviewInput.protocol,
          datasetLock: reviewInput.datasetLock,
          sanitizedAggregateMetrics: reviewInput.sanitizedAggregateMetrics,
          subgroups: reviewInput.subgroups,
          layer1Checks: reviewInput.layer1Checks,
        })
        const rawReason = error instanceof Error ? error.message : 'external reviewer unavailable'
        const sanitizedReason = rawReason.replace(/\s+/g, ' ').trim().slice(0, 240) || 'external reviewer unavailable'
        const fallbackModelId = `${this.#layer2Reviewer.modelId.slice(0, 100)}:deterministic-fallback`

        layer2Review = layer2VerifierReviewSchema.parse({
          reviewedAt: new Date().toISOString(),
          modelId: fallbackModelId,
          isolatedContext: true,
          readOnlyVerified: true,
          verdict: fallback.verdict,
          methodologyLimitations: [
            `外部 Layer 2 审稿适配器异常，已自动降级为确定性隔离方法学审稿（原因：${sanitizedReason}）。`,
            ...fallback.methodologyLimitations,
          ].slice(0, 24),
          counterexamples: [...fallback.counterexamples].slice(0, 24),
          recommendations: [...fallback.recommendations].slice(0, 24),
        })
      }
    }

    // HARD INVARIANT: overallPassed strictly equals layer1Passed — Layer 2 NEVER overrides Layer 1!
    const report = independentVerificationReportSchema.parse({
      verifiedAt,
      layer1Passed: layer1.layer1Passed,
      layer1Checks: [...layer1.layer1Checks],
      ...(layer2Review !== undefined ? { layer2Review } : {}),
      overallPassed: layer1.layer1Passed,
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    })

    return { report, computedPrimaryHash }
  }
}
