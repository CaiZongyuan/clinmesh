import { z } from 'zod'
import {
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
} from './data-foundation.ts'

export const CLINICAL_BENCHMARK_SCHEMA_VERSION = 'clinmesh.clinical-benchmark.v1' as const

export const BENCHMARK_ARM_KINDS = [
  'doctor-only',
  'doctor-plus-agent',
  'agent-only',
] as const

export const benchmarkArmKindSchema = z.enum(BENCHMARK_ARM_KINDS)
export type BenchmarkArmKind = z.infer<typeof benchmarkArmKindSchema>

export const benchmarkCasePackRefSchema = z.object({
  packId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  sha256: sha256HexSchema.optional(),
}).strict()
export type BenchmarkCasePackRef = z.infer<typeof benchmarkCasePackRefSchema>

export const benchmarkTrajectoryRefSchema = z.object({
  exportId: z.string().trim().min(1).max(256),
  contentHash: sha256HexSchema,
}).strict()
export type BenchmarkTrajectoryRef = z.infer<typeof benchmarkTrajectoryRefSchema>

export const benchmarkSafetyViolationSeveritySchema = z.enum(['critical', 'major'])
export type BenchmarkSafetyViolationSeverity = z.infer<typeof benchmarkSafetyViolationSeveritySchema>

export const benchmarkSafetyViolationSchema = z.object({
  code: z.string().trim().min(1).max(128),
  severity: benchmarkSafetyViolationSeveritySchema,
  message: z.string().trim().min(1).max(1_000),
}).strict()
export type BenchmarkSafetyViolation = z.infer<typeof benchmarkSafetyViolationSchema>

export const benchmarkAgentScorerSummarySchema = z.object({
  overallScore: z.number().finite().min(0).max(100),
  rubricPassed: z.boolean(),
  failedCriteria: z.array(z.string().trim().min(1).max(256)).max(64),
}).strict()
export type BenchmarkAgentScorerSummary = z.infer<typeof benchmarkAgentScorerSummarySchema>

export const benchmarkCaseEvidenceInputSchema = z.object({
  caseId: z.string().trim().min(1).max(256).optional(),
  caseLabel: z.string().trim().min(1).max(256).optional(),
  casePackRef: benchmarkCasePackRefSchema,
  trajectoryRef: benchmarkTrajectoryRefSchema.optional(),
  expectedClinicalActions: z.array(z.string().trim().min(1).max(256)).min(1).max(128),
  completedActions: z.array(z.string().trim().min(1).max(256)).max(256),
  unnecessaryActions: z.array(z.string().trim().min(1).max(256)).max(256).default([]),
  durationSeconds: z.number().finite().nonnegative().max(86_400),
  humanEditDiffRatio: z.number().finite().min(0).max(1),
  safetyViolations: z.array(benchmarkSafetyViolationSchema).max(64).default([]),
  agentScorerSummary: benchmarkAgentScorerSummarySchema.optional(),
}).strict()
export type BenchmarkCaseEvidenceInput = z.infer<typeof benchmarkCaseEvidenceInputSchema>
export type BenchmarkCaseEvidenceRawInput = z.input<typeof benchmarkCaseEvidenceInputSchema>

export const benchmarkPerCaseResultSchema = z.object({
  caseId: z.string().trim().min(1).max(256),
  caseLabel: z.string().trim().min(1).max(256).optional(),
  casePackRef: benchmarkCasePackRefSchema,
  trajectoryRef: benchmarkTrajectoryRefSchema.optional(),
  expectedActionCount: z.number().int().positive(),
  completedActionCount: z.number().int().nonnegative(),
  omittedActionCount: z.number().int().nonnegative(),
  unnecessaryActionCount: z.number().int().nonnegative(),
  completionRate: z.number().finite().min(0).max(1),
  omissionRate: z.number().finite().min(0).max(1),
  unnecessaryActionRate: z.number().finite().min(0).max(1),
  durationSeconds: z.number().finite().nonnegative(),
  humanEditDiffRatio: z.number().finite().min(0).max(1),
  safetyViolationCount: z.number().int().nonnegative(),
  zeroSafetyViolations: z.boolean(),
  safetyViolations: z.array(benchmarkSafetyViolationSchema),
  agentScorerSummary: benchmarkAgentScorerSummarySchema.optional(),
}).strict()
export type BenchmarkPerCaseResult = z.infer<typeof benchmarkPerCaseResultSchema>

export const benchmarkArmMetricsSchema = z.object({
  arm: benchmarkArmKindSchema,
  caseCount: z.number().int().nonnegative(),
  completionRate: z.number().finite().min(0).max(1),
  omissionRate: z.number().finite().min(0).max(1),
  unnecessaryActionRate: z.number().finite().min(0).max(1),
  meanDurationSeconds: z.number().finite().nonnegative(),
  meanHumanEditRatio: z.number().finite().min(0).max(1),
  safetyViolationCount: z.number().int().nonnegative(),
  zeroSafetyViolations: z.boolean(),
  agentOutputScoreMean: z.number().finite().nullable(),
  perCaseResults: z.array(benchmarkPerCaseResultSchema),
}).strict()
export type BenchmarkArmMetrics = z.infer<typeof benchmarkArmMetricsSchema>

export const benchmarkArmDeltaSchema = z.object({
  completionRateDelta: z.number().finite(),
  omissionRateDelta: z.number().finite(),
  unnecessaryActionRateDelta: z.number().finite(),
  meanDurationSecondsDelta: z.number().finite(),
  meanHumanEditRatioDelta: z.number().finite(),
  safetyViolationCountDelta: z.number().int(),
}).strict()
export type BenchmarkArmDelta = z.infer<typeof benchmarkArmDeltaSchema>

export const benchmarkComparisonSummarySchema = z.object({
  doctorPlusAgentVsDoctorOnly: benchmarkArmDeltaSchema,
  doctorPlusAgentVsAgentOnly: benchmarkArmDeltaSchema,
  allArmsZeroSafetyViolations: z.boolean(),
  bestCompletionArm: benchmarkArmKindSchema,
}).strict()
export type BenchmarkComparisonSummary = z.infer<typeof benchmarkComparisonSummarySchema>

export const clinicalBenchmarkRunStatusSchema = z.enum(['completed', 'failed'])
export type ClinicalBenchmarkRunStatus = z.infer<typeof clinicalBenchmarkRunStatusSchema>

export const clinicalBenchmarkRunSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(256),
  description: z.string().max(4_000),
  frozenCasePackRefs: z.array(benchmarkCasePackRefSchema).min(1),
  status: clinicalBenchmarkRunStatusSchema,
  armResults: z.array(benchmarkArmMetricsSchema).length(3),
  comparisonSummary: benchmarkComparisonSummarySchema,
  createdBy: z.string().trim().min(1).max(128),
  createdAt: z.iso.datetime({ offset: true }),
}).strict()
export type ClinicalBenchmarkRun = z.infer<typeof clinicalBenchmarkRunSchema>

export const benchmarkArmEvidenceMapSchema = z.object({
  'doctor-only': z.array(benchmarkCaseEvidenceInputSchema).min(1).max(128),
  'doctor-plus-agent': z.array(benchmarkCaseEvidenceInputSchema).min(1).max(128),
  'agent-only': z.array(benchmarkCaseEvidenceInputSchema).min(1).max(128),
}).strict()
export type BenchmarkArmEvidenceMap = z.infer<typeof benchmarkArmEvidenceMapSchema>
export type BenchmarkArmEvidenceMapInput = z.input<typeof benchmarkArmEvidenceMapSchema>

export const createClinicalBenchmarkRunRequestSchema = z.object({
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(4_000).default(''),
  frozenCasePackRefs: z.array(benchmarkCasePackRefSchema).min(1).max(64).optional(),
  virtualPatientIds: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  armEvidence: benchmarkArmEvidenceMapSchema.optional(),
}).strict()
export type CreateClinicalBenchmarkRunRequest = z.infer<typeof createClinicalBenchmarkRunRequestSchema>
export type CreateClinicalBenchmarkRunRequestInput = z.input<typeof createClinicalBenchmarkRunRequestSchema>

export const clinicalBenchmarkRunListResponseSchema = z.object({
  items: z.array(clinicalBenchmarkRunSchema),
  total: z.number().int().nonnegative(),
}).strict()
export type ClinicalBenchmarkRunListResponse = z.infer<typeof clinicalBenchmarkRunListResponseSchema>

// ── Controlled Skill / Harness Patch & Regression Exam Contracts ────────────

export const SKILL_PATCH_ALLOWED_TARGETS = [
  'prompt-guidance',
  'skill-template',
  'tool-orchestration-hint',
  'ui-workflow-hint',
] as const

export const skillPatchTargetKindSchema = z.enum(SKILL_PATCH_ALLOWED_TARGETS)
export type SkillPatchTargetKind = z.infer<typeof skillPatchTargetKindSchema>

/**
 * Physically immutable safety, access-control, isolation, and evaluation domains.
 * Skill / harness evolution patches may NEVER modify these domains.
 */
export const SKILL_PATCH_FORBIDDEN_DOMAINS = [
  'clinical-safety-redline',
  'rbac-permissions',
  'case-truth-isolation',
  'scoring-rubric',
  'policy-gateway',
  'high-risk-confirm',
] as const

export const skillPatchForbiddenDomainSchema = z.enum(SKILL_PATCH_FORBIDDEN_DOMAINS)
export type SkillPatchForbiddenDomain = z.infer<typeof skillPatchForbiddenDomainSchema>

export const skillRegressionStatusSchema = z.enum(['pending', 'passed', 'failed'])
export type SkillRegressionStatus = z.infer<typeof skillRegressionStatusSchema>

export const skillApprovalStatusSchema = z.enum([
  'draft',
  'awaiting-human-approval',
  'approved',
  'rejected',
])
export type SkillApprovalStatus = z.infer<typeof skillApprovalStatusSchema>

export const skillRegressionReportSchema = z.object({
  passed: z.boolean(),
  completionDelta: z.number().finite(),
  omissionDelta: z.number().finite(),
  unnecessaryActionDelta: z.number().finite(),
  safetyViolationCount: z.number().int().nonnegative(),
  zeroSafetyViolations: z.boolean(),
  blockingReasons: z.array(z.string().trim().min(1).max(500)),
}).strict()
export type SkillRegressionReport = z.infer<typeof skillRegressionReportSchema>

export const skillRegressionPatchSchema = z.object({
  id: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(256),
  targetKind: skillPatchTargetKindSchema,
  targetPath: z.string().trim().min(1).max(512),
  patchSummary: z.string().trim().min(1).max(2_000),
  patchDiff: z.string().trim().min(1).max(32_000),
  baselineRunId: z.string().trim().min(1).max(128),
  regressionRunId: z.string().trim().min(1).max(128).optional(),
  regressionStatus: skillRegressionStatusSchema,
  regressionReport: skillRegressionReportSchema.optional(),
  approvalStatus: skillApprovalStatusSchema,
  approvedByActorId: z.string().trim().min(1).max(128).optional(),
  approvalNote: z.string().trim().max(2_000).optional(),
  approvedAt: z.iso.datetime({ offset: true }).optional(),
  createdBy: z.string().trim().min(1).max(128),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()
export type SkillRegressionPatch = z.infer<typeof skillRegressionPatchSchema>

/**
 * Intentionally accepts any non-empty `targetKind` string at the wire boundary so
 * `assertSkillPatchSafetyBoundaries()` can reject immutable domains with
 * `403 SKILL_PATCH_IMMUTABLE_BOUNDARY` before schema narrowing.
 */
export const createSkillRegressionPatchRequestSchema = z.object({
  title: z.string().trim().min(1).max(256),
  targetKind: z.string().trim().min(1).max(128),
  targetPath: z.string().trim().min(1).max(512),
  patchSummary: z.string().trim().min(1).max(2_000),
  patchDiff: z.string().trim().min(1).max(32_000),
  baselineRunId: z.string().trim().min(1).max(128),
}).strict()
export type CreateSkillRegressionPatchRequest = z.infer<typeof createSkillRegressionPatchRequestSchema>

export const runSkillRegressionExamRequestSchema = z.object({
  title: z.string().trim().min(1).max(256).optional(),
  description: z.string().trim().max(4_000).optional(),
  armEvidence: benchmarkArmEvidenceMapSchema.optional(),
}).strict()
export type RunSkillRegressionExamRequest = z.infer<typeof runSkillRegressionExamRequestSchema>
export type RunSkillRegressionExamRequestInput = z.input<typeof runSkillRegressionExamRequestSchema>

export const skillRegressionExamResponseSchema = z.object({
  patch: skillRegressionPatchSchema,
  regressionRun: clinicalBenchmarkRunSchema,
}).strict()
export type SkillRegressionExamResponse = z.infer<typeof skillRegressionExamResponseSchema>

export const approveSkillRegressionPatchRequestSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  approvalNote: z.string().trim().min(1).max(2_000),
}).strict()
export type ApproveSkillRegressionPatchRequest = z.infer<typeof approveSkillRegressionPatchRequestSchema>

export const skillRegressionPatchListResponseSchema = z.object({
  items: z.array(skillRegressionPatchSchema),
  total: z.number().int().nonnegative(),
}).strict()
export type SkillRegressionPatchListResponse = z.infer<typeof skillRegressionPatchListResponseSchema>
