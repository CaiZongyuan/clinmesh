import { z } from 'zod'
import {
  dataClassificationSchema,
  safeRelativePosixPathSchema,
  safeSingleSegmentIdSchema,
  safeSingleSegmentVersionSchema,
  sha256HexSchema,
} from './data-foundation.ts'
import { dataNatureSchema } from './data-policy.ts'
import {
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  researchClinicalFirewallNoticeSchema,
} from './research.ts'

export const RESEARCH_BUNDLE_SCHEMA_VERSION = 'clinmesh.research-bundle.v1' as const
export const RESEARCH_APP_DRAFT_HANDOFF_SCHEMA_VERSION = 'clinmesh.research-app-draft-handoff.v1' as const
export const RESEARCH_OPEN_ARTIFACT_HANDOFF_SCHEMA_VERSION = 'clinmesh.research-open-artifact-handoff.v1' as const

export { RESEARCH_CLINICAL_FIREWALL_NOTICE }

export const RESEARCH_STUDY_DESIGN_TYPES = [
  'cross-sectional-survey',
  'retrospective-cohort',
  'diagnostic-accuracy',
  'prediction-model',
  'meta-analysis',
  'exploratory',
] as const
export const researchStudyDesignTypeSchema = z.enum(RESEARCH_STUDY_DESIGN_TYPES)
export type ResearchStudyDesignType = z.infer<typeof researchStudyDesignTypeSchema>

export const RESEARCH_PROJECT_STATUSES = [
  'draft',
  'feasible',
  'in-progress',
  'verified',
  'archived',
] as const
export const researchProjectStatusSchema = z.enum(RESEARCH_PROJECT_STATUSES)
export type ResearchProjectStatus = z.infer<typeof researchProjectStatusSchema>

export const RESEARCH_EXPERIMENT_STATUSES = [
  'draft',
  'running',
  'failed-verification',
  'verified',
  'bundled',
] as const
export const researchExperimentStatusSchema = z.enum(RESEARCH_EXPERIMENT_STATUSES)
export type ResearchExperimentStatus = z.infer<typeof researchExperimentStatusSchema>

export const RESEARCH_MODEL_REGISTRY_STATUSES = [
  'experimental',
  'candidate',
  'archived',
] as const
export const researchModelRegistryStatusSchema = z.enum(RESEARCH_MODEL_REGISTRY_STATUSES)
export type ResearchModelRegistryStatus = z.infer<typeof researchModelRegistryStatusSchema>

export const RESEARCH_STUDY_DATA_MODES = ['observed-only', 'exploratory-any'] as const
export const researchStudyDataModeSchema = z.enum(RESEARCH_STUDY_DATA_MODES)
export type ResearchStudyDataMode = z.infer<typeof researchStudyDataModeSchema>

const shortIdentifierSchema = z.string().trim().min(1).max(128)
const variableNameSchema = z.string().trim().min(1).max(128)

export const studyDatasetRefSchema = z.object({
  assetId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  alias: z.string().trim().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
  role: z.enum(['primary', 'linked']),
}).strict()
export type StudyDatasetRef = z.infer<typeof studyDatasetRefSchema>

export const studySurveyDesignSchema = z.object({
  weightColumn: variableNameSchema.optional(),
  strataColumn: variableNameSchema.optional(),
  psuColumn: variableNameSchema.optional(),
  required: z.boolean(),
}).strict()
export type StudySurveyDesign = z.infer<typeof studySurveyDesignSchema>

export const studySplitPolicySchema = z.object({
  patientIdColumn: variableNameSchema.optional(),
  trainRatio: z.number().min(0.1).max(0.95).optional(),
  valRatio: z.number().min(0).max(0.5).optional(),
  testRatio: z.number().min(0.05).max(0.5).optional(),
}).strict().superRefine((val, ctx) => {
  if (val.trainRatio !== undefined && val.valRatio !== undefined && val.testRatio !== undefined) {
    const sum = val.trainRatio + val.valRatio + val.testRatio
    if (Math.abs(sum - 1) > 0.01) {
      ctx.addIssue({
        code: 'custom',
        path: ['trainRatio'],
        message: `Split ratios must sum to 1.0 (got ${sum.toFixed(3)})`,
      })
    }
  }
})
export type StudySplitPolicy = z.infer<typeof studySplitPolicySchema>

export const studyProtocolSchema = z.object({
  title: z.string().trim().min(1).max(256),
  researchQuestion: z.string().trim().min(1).max(2_000),
  studyDesign: researchStudyDesignTypeSchema,
  dataMode: researchStudyDataModeSchema.default('observed-only'),
  datasetRefs: z.array(studyDatasetRefSchema).min(1).max(12),
  exposureVariable: variableNameSchema,
  outcomeVariable: variableNameSchema,
  covariates: z.array(variableNameSchema).max(64).default([]),
  indexTimeColumn: variableNameSchema.optional(),
  patientIdColumn: variableNameSchema.optional(),
  surveyDesign: studySurveyDesignSchema.optional(),
  splitPolicy: studySplitPolicySchema.optional(),
  expectedPrimaryRowCount: z.number().int().positive().max(100_000_000).optional(),
  linkedPaperIds: z.array(shortIdentifierSchema).max(64).default([]),
  linkedEvidenceIds: z.array(shortIdentifierSchema).max(64).default([]),
}).strict()
export type StudyProtocol = z.infer<typeof studyProtocolSchema>
export type StudyProtocolInput = z.input<typeof studyProtocolSchema>

export const feasibilityCheckStatusSchema = z.enum(['pass', 'warn', 'fail'])
export type FeasibilityCheckStatus = z.infer<typeof feasibilityCheckStatusSchema>

export const feasibilityCheckSchema = z.object({
  code: z.string().trim().min(1).max(128),
  status: feasibilityCheckStatusSchema,
  message: z.string().trim().min(1).max(1_000),
  details: z.record(z.string(), z.unknown()).optional(),
}).strict()
export type FeasibilityCheck = z.infer<typeof feasibilityCheckSchema>

export const feasibilityDatasetSummarySchema = z.object({
  assetId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  rowCount: z.number().int().nonnegative().nullable(),
  matchedVariables: z.array(variableNameSchema),
  missingVariables: z.array(variableNameSchema),
}).strict()
export type FeasibilityDatasetSummary = z.infer<typeof feasibilityDatasetSummarySchema>

export const studyFeasibilityReportSchema = z.object({
  feasible: z.boolean(),
  checks: z.array(feasibilityCheckSchema),
  datasetSummaries: z.array(feasibilityDatasetSummarySchema),
  blockingIssues: z.array(z.string().trim().min(1).max(1_000)),
  warnings: z.array(z.string().trim().min(1).max(1_000)),
  policyAllowed: z.boolean(),
  checkedAt: z.iso.datetime({ offset: true }),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type StudyFeasibilityReport = z.infer<typeof studyFeasibilityReportSchema>

export const VERIFIER_GATE_CODES = [
  'JOIN_ROW_INFLATION',
  'UNIT_AND_CODE_CONSISTENCY',
  'AVAILABLE_AT_FUTURE_LEAK',
  'PATIENT_SPLIT_LEAKAGE',
  'NHANES_SURVEY_WEIGHT_REQUIRED',
  'DATA_USAGE_POLICY_COMPLIANCE',
  'OBSERVED_RESEARCH_DATA_NATURE',
  'FIXED_SNAPSHOT_REPRODUCIBILITY_HASH',
] as const
export const verifierGateCodeSchema = z.enum(VERIFIER_GATE_CODES)
export type VerifierGateCode = z.infer<typeof verifierGateCodeSchema>

export const verifierGateCheckSchema = z.object({
  code: verifierGateCodeSchema,
  status: z.enum(['pass', 'warn', 'fail']),
  blocking: z.boolean(),
  message: z.string().trim().min(1).max(1_000),
  details: z.record(z.string(), z.unknown()).optional(),
}).strict()
export type VerifierGateCheck = z.infer<typeof verifierGateCheckSchema>

export const layer2VerifierVerdictSchema = z.enum([
  'pass',
  'pass-with-limitations',
  'needs-revision',
])
export type Layer2VerifierVerdict = z.infer<typeof layer2VerifierVerdictSchema>

export const layer2VerifierReviewSchema = z.object({
  reviewedAt: z.iso.datetime({ offset: true }),
  modelId: z.string().trim().min(1).max(128),
  isolatedContext: z.literal(true),
  readOnlyVerified: z.literal(true),
  verdict: layer2VerifierVerdictSchema,
  methodologyLimitations: z.array(z.string().trim().min(1).max(1_000)).max(24),
  counterexamples: z.array(z.string().trim().min(1).max(1_000)).max(24),
  recommendations: z.array(z.string().trim().min(1).max(1_000)).max(24),
}).strict()
export type Layer2VerifierReview = z.infer<typeof layer2VerifierReviewSchema>

export const independentVerificationReportSchema = z.object({
  verifiedAt: z.iso.datetime({ offset: true }),
  layer1Passed: z.boolean(),
  layer1Checks: z.array(verifierGateCheckSchema).min(1),
  layer2Review: layer2VerifierReviewSchema.optional(),
  overallPassed: z.boolean(),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict().superRefine((report, ctx) => {
  if (!report.layer1Passed && report.overallPassed) {
    ctx.addIssue({
      code: 'custom',
      path: ['overallPassed'],
      message: 'overallPassed cannot be true when layer1Passed is false (Layer 2 never overrides Layer 1 hard gates)',
    })
  }
  if (report.layer1Passed !== report.overallPassed) {
    ctx.addIssue({
      code: 'custom',
      path: ['overallPassed'],
      message: 'overallPassed must strictly equal layer1Passed',
    })
  }
})
export type IndependentVerificationReport = z.infer<typeof independentVerificationReportSchema>

export const experimentMetricItemSchema = z.object({
  key: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(256),
  value: z.union([z.number().finite(), z.string().max(256), z.boolean(), z.null()]),
  unit: z.string().trim().max(64).optional(),
  ciLower: z.number().finite().optional(),
  ciUpper: z.number().finite().optional(),
  pValue: z.number().min(0).max(1).optional(),
  weighted: z.boolean().optional(),
}).strict()
export type ExperimentMetricItem = z.infer<typeof experimentMetricItemSchema>

export const experimentSubgroupRowSchema = z.object({
  group: z.string().trim().min(1).max(128),
  n: z.number().int().nonnegative(),
  weightedN: z.number().nonnegative().optional(),
  estimate: z.number().finite(),
  se: z.number().nonnegative().optional(),
  ciLower: z.number().finite().optional(),
  ciUpper: z.number().finite().optional(),
  unit: z.string().trim().max(64).optional(),
}).strict()
export type ExperimentSubgroupRow = z.infer<typeof experimentSubgroupRowSchema>

export const experimentUnitConflictSchema = z.object({
  variable: variableNameSchema,
  observedUnits: z.array(z.string().trim().min(1).max(64)).min(1).max(16),
  expectedUnit: z.string().trim().min(1).max(64).optional(),
}).strict()
export type ExperimentUnitConflict = z.infer<typeof experimentUnitConflictSchema>

export const experimentSplitPatientIdsSchema = z.object({
  train: z.array(z.string().trim().min(1).max(128)).max(100_000).default([]),
  val: z.array(z.string().trim().min(1).max(128)).max(100_000).default([]),
  test: z.array(z.string().trim().min(1).max(128)).max(100_000).default([]),
}).strict()
export type ExperimentSplitPatientIds = z.infer<typeof experimentSplitPatientIdsSchema>

export const experimentVerificationTelemetrySchema = z.object({
  sourceRowCount: z.number().int().nonnegative(),
  analyticRowCount: z.number().int().nonnegative(),
  uniqueEntityCount: z.number().int().nonnegative().optional(),
  duplicateEntityCount: z.number().int().nonnegative().optional(),
  unitConflicts: z.array(experimentUnitConflictSchema).max(64).default([]),
  featureColumns: z.array(variableNameSchema).max(256).default([]),
  futureLeakRowCount: z.number().int().nonnegative().default(0),
  splitPatientIds: experimentSplitPatientIdsSchema.optional(),
  surveyWeightsApplied: z.boolean().optional(),
  surveyWeightColumnUsed: variableNameSchema.optional(),
  surveyStrataColumnUsed: variableNameSchema.optional(),
  surveyPsuColumnUsed: variableNameSchema.optional(),
}).strict()
export type ExperimentVerificationTelemetry = z.infer<typeof experimentVerificationTelemetrySchema>

export const experimentOutputPayloadSchema = z.object({
  metrics: z.array(experimentMetricItemSchema).min(1).max(128),
  subgroups: z.array(experimentSubgroupRowSchema).max(128).default([]),
  summaryMarkdown: z.string().max(64_000).default(''),
  telemetry: experimentVerificationTelemetrySchema,
  primaryMetricsHash: sha256HexSchema.optional(),
  rerunMetricsHash: sha256HexSchema.optional(),
}).strict()
export type ExperimentOutputPayload = z.infer<typeof experimentOutputPayloadSchema>
export type ExperimentOutputPayloadInput = z.input<typeof experimentOutputPayloadSchema>

export const lockedDatasetEntrySchema = z.object({
  assetId: safeSingleSegmentIdSchema,
  version: safeSingleSegmentVersionSchema,
  alias: z.string().trim().min(1).max(64),
  role: z.enum(['primary', 'linked']),
  sha256: sha256HexSchema.optional(),
  nature: dataNatureSchema,
  classification: dataClassificationSchema,
  storageFormat: z.string().trim().min(1).max(128).optional(),
  storageUri: z.string().trim().min(1).max(2_000).optional(),
}).strict()
export type LockedDatasetEntry = z.infer<typeof lockedDatasetEntrySchema>

export const researchBundleFileEntrySchema = z.object({
  path: safeRelativePosixPathSchema,
  sha256: sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  mediaType: z.string().trim().min(1).max(128),
}).strict()
export type ResearchBundleFileEntry = z.infer<typeof researchBundleFileEntrySchema>

export const researchBundleManifestSchema = z.object({
  schemaVersion: z.literal(RESEARCH_BUNDLE_SCHEMA_VERSION),
  bundleAssetId: safeSingleSegmentIdSchema,
  bundleVersion: safeSingleSegmentVersionSchema,
  packKind: z.literal('research-bundle'),
  workspaceId: shortIdentifierSchema,
  projectId: shortIdentifierSchema,
  experimentId: shortIdentifierSchema,
  experimentNumber: z.number().int().positive(),
  title: z.string().trim().min(1).max(256),
  studyDesign: researchStudyDesignTypeSchema,
  reproducibilityHash: sha256HexSchema,
  bundleSha256: sha256HexSchema,
  datasetLock: z.array(lockedDatasetEntrySchema).min(1),
  files: z.array(researchBundleFileEntrySchema).min(7),
  layer1Passed: z.literal(true),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
  createdBy: shortIdentifierSchema,
  createdAt: z.iso.datetime({ offset: true }),
}).strict()
export type ResearchBundleManifest = z.infer<typeof researchBundleManifestSchema>

export const researchProjectSchema = z.object({
  id: shortIdentifierSchema,
  workspaceId: shortIdentifierSchema,
  ownerId: shortIdentifierSchema,
  title: z.string().trim().min(1).max(256),
  description: z.string().max(4_000),
  studyDesign: researchStudyDesignTypeSchema,
  status: researchProjectStatusSchema,
  protocol: studyProtocolSchema,
  feasibility: studyFeasibilityReportSchema.nullable(),
  experimentCount: z.number().int().nonnegative().default(0),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
}).strict()
export type ResearchProject = z.infer<typeof researchProjectSchema>

export const researchExperimentSchema = z.object({
  id: shortIdentifierSchema,
  workspaceId: shortIdentifierSchema,
  projectId: shortIdentifierSchema,
  experimentNumber: z.number().int().positive(),
  title: z.string().trim().min(1).max(256),
  status: researchExperimentStatusSchema,
  datasetLock: z.array(lockedDatasetEntrySchema),
  analysisScript: z.string().max(256_000),
  pyprojectToml: z.string().max(64_000),
  uvLock: z.string().max(256_000),
  computeJobId: shortIdentifierSchema.nullable(),
  outputs: experimentOutputPayloadSchema.nullable(),
  verification: independentVerificationReportSchema.nullable(),
  bundleAssetId: safeSingleSegmentIdSchema.nullable(),
  bundleVersion: safeSingleSegmentVersionSchema.nullable(),
  bundleBlobKey: z.string().max(1_024).nullable(),
  bundleSha256: sha256HexSchema.nullable(),
  reproducibilityHash: sha256HexSchema.nullable(),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
  createdBy: shortIdentifierSchema,
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
}).strict()
export type ResearchExperiment = z.infer<typeof researchExperimentSchema>

export const researchModelManifestSchema = z.object({
  schemaVersion: z.literal('clinmesh.research-model.v1'),
  modelType: z.string().trim().min(1).max(128),
  framework: z.string().trim().min(1).max(128),
  targetVariable: variableNameSchema,
  featureColumns: z.array(variableNameSchema).max(256).default([]),
  datasetLock: z.array(lockedDatasetEntrySchema).default([]),
  evaluationMetrics: z.record(z.string(), z.union([z.number().finite(), z.string(), z.boolean(), z.null()])).default({}),
  bundleAssetId: safeSingleSegmentIdSchema.optional(),
  bundleVersion: safeSingleSegmentVersionSchema.optional(),
  intendedUseNotice: z.string().trim().min(1).max(512).default('Experimental research model only; not cleared for clinical execution'),
}).strict()
export type ResearchModelManifest = z.infer<typeof researchModelManifestSchema>

export const researchModelRegistryEntrySchema = z.object({
  id: shortIdentifierSchema,
  workspaceId: shortIdentifierSchema,
  projectId: shortIdentifierSchema,
  experimentId: shortIdentifierSchema,
  modelName: z.string().trim().min(1).max(128),
  version: safeSingleSegmentVersionSchema,
  status: researchModelRegistryStatusSchema,
  manifest: researchModelManifestSchema,
  artifactSha256: sha256HexSchema,
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
  createdBy: shortIdentifierSchema,
  createdAt: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
}).strict()
export type ResearchModelRegistryEntry = z.infer<typeof researchModelRegistryEntrySchema>

// ── Requests & Responses ──────────────────────────────────────────────────────

export const createResearchProjectRequestSchema = z.object({
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(4_000).default(''),
  protocol: studyProtocolSchema,
}).strict()
export type CreateResearchProjectRequest = z.input<typeof createResearchProjectRequestSchema>

export const updateResearchProjectRequestSchema = z.object({
  title: z.string().trim().min(1).max(256).optional(),
  description: z.string().trim().max(4_000).optional(),
  status: researchProjectStatusSchema.optional(),
  protocol: studyProtocolSchema.optional(),
}).strict()
export type UpdateResearchProjectRequest = z.input<typeof updateResearchProjectRequestSchema>

export const checkStudyFeasibilityRequestSchema = z.object({
  protocolOverride: studyProtocolSchema.optional(),
}).strict()
export type CheckStudyFeasibilityRequest = z.input<typeof checkStudyFeasibilityRequestSchema>

export const createResearchExperimentRequestSchema = z.object({
  title: z.string().trim().min(1).max(256),
  analysisScript: z.string().min(1).max(256_000),
  pyprojectToml: z.string().max(64_000).optional(),
  uvLock: z.string().max(256_000).optional(),
  computeJobId: shortIdentifierSchema.optional(),
  outputs: experimentOutputPayloadSchema.optional(),
}).strict()
export type CreateResearchExperimentRequest = z.input<typeof createResearchExperimentRequestSchema>

export const verifyAndBundleExperimentRequestSchema = z.object({
  executeLocalPython: z.boolean().default(false),
  inputDatasetRows: z.array(z.record(z.string(), z.unknown())).max(50_000).optional(),
  outputOverride: experimentOutputPayloadSchema.optional(),
  runLayer2Review: z.boolean().default(true),
  publishBundle: z.boolean().default(true),
  bundleVersion: safeSingleSegmentVersionSchema.optional(),
}).strict()
export type VerifyAndBundleExperimentRequest = z.input<typeof verifyAndBundleExperimentRequestSchema>

export const verifyAndBundleExperimentResponseSchema = z.object({
  experiment: researchExperimentSchema,
  verification: independentVerificationReportSchema,
  bundlePublished: z.boolean(),
  bundleManifest: researchBundleManifestSchema.optional(),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type VerifyAndBundleExperimentResponse = z.infer<typeof verifyAndBundleExperimentResponseSchema>

export const researchBundleArchiveResponseSchema = z.object({
  manifest: researchBundleManifestSchema,
  files: z.record(z.string(), z.string()),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type ResearchBundleArchiveResponse = z.infer<typeof researchBundleArchiveResponseSchema>

export const researchAppDraftHandoffResponseSchema = z.object({
  schemaVersion: z.literal(RESEARCH_APP_DRAFT_HANDOFF_SCHEMA_VERSION),
  sourceBundleAssetId: safeSingleSegmentIdSchema,
  sourceBundleVersion: safeSingleSegmentVersionSchema,
  sourceProjectId: shortIdentifierSchema,
  sourceExperimentId: shortIdentifierSchema,
  suggestedSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  title: z.string().trim().min(1).max(256),
  description: z.string().max(2_000),
  targetRoute: z.literal('/apps'),
  readOnlyHandoff: z.literal(true),
  appManifestDraft: z.record(z.string(), z.unknown()),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type ResearchAppDraftHandoffResponse = z.infer<typeof researchAppDraftHandoffResponseSchema>

export const researchOpenArtifactHandoffResponseSchema = z.object({
  schemaVersion: z.literal(RESEARCH_OPEN_ARTIFACT_HANDOFF_SCHEMA_VERSION),
  sourceBundleAssetId: safeSingleSegmentIdSchema,
  sourceBundleVersion: safeSingleSegmentVersionSchema,
  sourceProjectId: shortIdentifierSchema,
  sourceExperimentId: shortIdentifierSchema,
  title: z.string().trim().min(1).max(256),
  artifactType: z.literal('research-report'),
  readOnlyHandoff: z.literal(true),
  promptSummary: z.string().min(1).max(4_000),
  markdownReport: z.string().max(128_000),
  structuredMetrics: z.array(experimentMetricItemSchema),
  openuiReport: z.record(z.string(), z.unknown()),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type ResearchOpenArtifactHandoffResponse = z.infer<typeof researchOpenArtifactHandoffResponseSchema>

export const registerResearchModelRequestSchema = z.object({
  projectId: shortIdentifierSchema,
  experimentId: shortIdentifierSchema,
  modelName: z.string().trim().min(1).max(128),
  version: safeSingleSegmentVersionSchema,
  status: researchModelRegistryStatusSchema.default('experimental'),
  manifest: researchModelManifestSchema,
  artifactSha256: sha256HexSchema,
}).strict()
export type RegisterResearchModelRequest = z.input<typeof registerResearchModelRequestSchema>

export const listResearchProjectsResponseSchema = z.object({
  projects: z.array(researchProjectSchema),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type ListResearchProjectsResponse = z.infer<typeof listResearchProjectsResponseSchema>

export const researchProjectDetailResponseSchema = z.object({
  project: researchProjectSchema,
  experiments: z.array(researchExperimentSchema),
  models: z.array(researchModelRegistryEntrySchema),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type ResearchProjectDetailResponse = z.infer<typeof researchProjectDetailResponseSchema>

export const listResearchExperimentsResponseSchema = z.object({
  experiments: z.array(researchExperimentSchema),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type ListResearchExperimentsResponse = z.infer<typeof listResearchExperimentsResponseSchema>

export const listResearchModelsResponseSchema = z.object({
  models: z.array(researchModelRegistryEntrySchema),
  clinicalFirewallNotice: researchClinicalFirewallNoticeSchema,
}).strict()
export type ListResearchModelsResponse = z.infer<typeof listResearchModelsResponseSchema>

// ── Shared Playbook C (NHANES Diabetes & CKD) Reproducible Templates ──────────

export const PLAYBOOK_C_NHANES_PYPROJECT_TOML = `[project]
name = "clinmesh-research-bundle"
version = "1.0.0"
requires-python = ">=3.10"
dependencies = []

[tool.uv]
package = false
`

export const PLAYBOOK_C_NHANES_UV_LOCK = `version = 1
revision = 3
requires-python = ">=3.10"

[[package]]
name = "clinmesh-research-bundle"
version = "1.0.0"
source = { virtual = "." }
`

/**
 * Self-contained, pure-stdlib Python analysis CLI script for Playbook C:
 * NHANES Diabetes & CKD Survey-Weighted Statistical Analysis.
 *
 * Supports both M6 JSON/CSV fixtures (eGFR, LBXGH) and M5 Gold Parquet assets
 * (egfr_ckd_epi_2021, LBXGH, RIDAGEYR, case-insensitive survey design columns).
 * Runs offline via \`uv run --no-config --locked --offline --project <dir> python -- analysis.py\`.
 */
export const PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT = `#!/usr/bin/env python3
"""Playbook C: NHANES Diabetes & CKD Survey-Weighted Statistical Analysis.

Computes complex survey-weighted CKD prevalence and weighted mean HbA1c / eGFR
across diabetes strata using WTMEC2YR, SDMVSTRA, and SDMVPSU with stratified PSU
Taylor-series linearization variance estimation.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
from collections import defaultdict
from pathlib import Path
from typing import Any


WEIGHT_COL = "WTMEC2YR"
STRATA_COL = "SDMVSTRA"
PSU_COL = "SDMVPSU"


def load_rows(input_path: Path) -> list[dict[str, Any]]:
    text = input_path.read_text(encoding="utf-8-sig")
    if input_path.suffix.lower() == ".csv":
        return list(csv.DictReader(text.splitlines()))
    parsed = json.loads(text)
    if isinstance(parsed, dict) and isinstance(parsed.get("rows"), list):
        return parsed["rows"]
    if isinstance(parsed, list):
        return parsed
    raise ValueError("Unsupported dataset format: expected JSON list or CSV")


def get_ci(row: dict[str, Any], *names: str) -> Any:
    for name in names:
        val = row.get(name)
        if val is not None and val != "":
            return val
    lower_map = {str(k).lower(): v for k, v in row.items()}
    for name in names:
        val = lower_map.get(name.lower())
        if val is not None and val != "":
            return val
    return None


def to_float(raw: Any) -> float | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, bool):
        return 1.0 if raw else 0.0
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def fmt6(val: float | None) -> str | None:
    if val is None:
        return None
    if val == 0.0:
        val = 0.0
    return f"{val:.6f}"


def survey_weighted_ratio_se(
    rows: list[dict[str, float]],
    value_key: str,
) -> tuple[float, float, float]:
    """Compute Horvitz-Thompson ratio estimate and stratified PSU Taylor SE."""
    total_w = sum(r[WEIGHT_COL] for r in rows)
    if total_w <= 0.0:
        return 0.0, 0.0, 0.0
    estimate = sum(r[WEIGHT_COL] * r[value_key] for r in rows) / total_w

    strata_psu: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
    for r in rows:
        stratum = str(int(r[STRATA_COL]))
        psu = str(int(r[PSU_COL]))
        # Linearized Taylor residual z_i = w_i * (y_i - est) / total_w
        strata_psu[stratum][psu] += r[WEIGHT_COL] * (r[value_key] - estimate) / total_w

    variance = 0.0
    for psu_totals in strata_psu.values():
        m_h = len(psu_totals)
        if m_h < 2:
            continue
        mean_z = sum(psu_totals.values()) / m_h
        ss = sum((z - mean_z) ** 2 for z in psu_totals.values())
        variance += (m_h / (m_h - 1)) * ss

    return estimate, math.sqrt(max(variance, 0.0)), total_w


def normalize_for_hash(metrics: list[dict[str, Any]], subgroups: list[dict[str, Any]]) -> dict[str, Any]:
    norm_metrics = []
    for m in sorted(metrics, key=lambda item: item["key"]):
        val = m["value"]
        norm_val = fmt6(float(val)) if isinstance(val, (int, float)) and not isinstance(val, bool) else val
        norm_metrics.append(
            {
                "key": m["key"],
                "value": norm_val,
                "unit": m.get("unit"),
                "ciLower": fmt6(m.get("ciLower")) if m.get("ciLower") is not None else None,
                "ciUpper": fmt6(m.get("ciUpper")) if m.get("ciUpper") is not None else None,
                "pValue": fmt6(m.get("pValue")) if m.get("pValue") is not None else None,
                "weighted": m.get("weighted"),
            }
        )
    norm_subgroups = []
    for s in sorted(subgroups, key=lambda item: item["group"]):
        norm_subgroups.append(
            {
                "group": s["group"],
                "n": int(s["n"]),
                "weightedN": fmt6(s.get("weightedN")) if s.get("weightedN") is not None else None,
                "estimate": fmt6(float(s["estimate"])),
                "se": fmt6(s.get("se")) if s.get("se") is not None else None,
                "ciLower": fmt6(s.get("ciLower")) if s.get("ciLower") is not None else None,
                "ciUpper": fmt6(s.get("ciUpper")) if s.get("ciUpper") is not None else None,
                "unit": s.get("unit"),
            }
        )
    return {"metrics": norm_metrics, "subgroups": norm_subgroups}


def run_analysis(rows: list[dict[str, Any]]) -> dict[str, Any]:
    source_row_count = len(rows)
    seen_seqn: set[str] = set()
    duplicate_count = 0
    analytic: list[dict[str, float]] = []

    for row in rows:
        seqn_raw = get_ci(row, "SEQN")
        seqn = "" if seqn_raw is None else str(seqn_raw).strip()
        if seqn:
            if seqn in seen_seqn:
                duplicate_count += 1
            else:
                seen_seqn.add(seqn)

        wt = to_float(get_ci(row, WEIGHT_COL))
        strata = to_float(get_ci(row, STRATA_COL))
        psu = to_float(get_ci(row, PSU_COL))
        hba1c = to_float(get_ci(row, "LBXGH"))
        egfr = to_float(get_ci(row, "eGFR", "egfr_ckd_epi_2021"))
        scr = to_float(get_ci(row, "LBXSCR"))
        age = to_float(get_ci(row, "RIDAGEYR", "age"))
        diabetes_raw = get_ci(row, "diabetes")

        if wt is None or wt <= 0 or strata is None or psu is None or egfr is None:
            continue

        if hba1c is not None:
            diabetes = 1.0 if hba1c >= 6.5 else 0.0
        elif diabetes_raw is not None:
            if isinstance(diabetes_raw, bool):
                diabetes = 1.0 if diabetes_raw else 0.0
            elif isinstance(diabetes_raw, str):
                diabetes = 1.0 if diabetes_raw.strip().lower() in ("1", "true", "yes", "dm", "diabetes") else 0.0
            else:
                dm_num = to_float(diabetes_raw)
                diabetes = 1.0 if (dm_num is not None and dm_num > 0) else 0.0
        else:
            continue

        ckd = 1.0 if egfr < 60.0 else 0.0
        analytic.append(
            {
                WEIGHT_COL: wt,
                STRATA_COL: strata,
                PSU_COL: psu,
                "LBXGH": hba1c if hba1c is not None else 0.0,
                "has_hba1c": 1.0 if hba1c is not None else 0.0,
                "eGFR": egfr,
                "LBXSCR": scr if scr is not None else 0.0,
                "RIDAGEYR": age if age is not None else 0.0,
                "diabetes": diabetes,
                "ckd": ckd,
            }
        )

    dm_rows = [r for r in analytic if r["diabetes"] == 1.0]
    non_dm_rows = [r for r in analytic if r["diabetes"] == 0.0]
    hba1c_rows = [r for r in analytic if r["has_hba1c"] == 1.0]

    overall_ckd_est, overall_ckd_se, total_weighted_n = survey_weighted_ratio_se(analytic, "ckd")
    dm_ckd_est, dm_ckd_se, dm_weighted_n = survey_weighted_ratio_se(dm_rows, "ckd")
    non_dm_ckd_est, non_dm_ckd_se, non_dm_weighted_n = survey_weighted_ratio_se(non_dm_rows, "ckd")
    mean_hba1c, se_hba1c, _ = survey_weighted_ratio_se(hba1c_rows, "LBXGH")
    mean_egfr, se_egfr, _ = survey_weighted_ratio_se(analytic, "eGFR")

    prevalence_diff_pct = (dm_ckd_est - non_dm_ckd_est) * 100.0
    diff_se_pct = math.sqrt(dm_ckd_se ** 2 + non_dm_ckd_se ** 2) * 100.0

    metrics: list[dict[str, Any]] = [
        {
            "key": "weighted_ckd_prevalence_overall_pct",
            "label": "总体加权 CKD 患病率",
            "value": round(overall_ckd_est * 100.0, 4),
            "unit": "%",
            "ciLower": round(max(0.0, (overall_ckd_est - 1.96 * overall_ckd_se) * 100.0), 4),
            "ciUpper": round(min(100.0, (overall_ckd_est + 1.96 * overall_ckd_se) * 100.0), 4),
            "weighted": True,
        },
        {
            "key": "weighted_ckd_prevalence_diff_dm_vs_nondm_pct",
            "label": "糖尿病组 vs 非糖尿病组加权 CKD 患病率差值",
            "value": round(prevalence_diff_pct, 4),
            "unit": "percentage-points",
            "ciLower": round(prevalence_diff_pct - 1.96 * diff_se_pct, 4),
            "ciUpper": round(prevalence_diff_pct + 1.96 * diff_se_pct, 4),
            "weighted": True,
        },
        {
            "key": "weighted_mean_hba1c",
            "label": "加权平均糖化血红蛋白 (LBXGH)",
            "value": round(mean_hba1c, 4),
            "unit": "%",
            "ciLower": round(mean_hba1c - 1.96 * se_hba1c, 4),
            "ciUpper": round(mean_hba1c + 1.96 * se_hba1c, 4),
            "weighted": True,
        },
        {
            "key": "weighted_mean_egfr",
            "label": "加权平均估算肾小球滤过率 (eGFR)",
            "value": round(mean_egfr, 4),
            "unit": "mL/min/1.73m2",
            "ciLower": round(mean_egfr - 1.96 * se_egfr, 4),
            "ciUpper": round(mean_egfr + 1.96 * se_egfr, 4),
            "weighted": True,
        },
        {
            "key": "weighted_population_total",
            "label": "加权外推目标人群总数",
            "value": round(total_weighted_n, 2),
            "unit": "persons",
            "weighted": True,
        },
    ]

    subgroups: list[dict[str, Any]] = [
        {
            "group": "diabetes_hba1c_ge_6_5",
            "n": len(dm_rows),
            "weightedN": round(dm_weighted_n, 2),
            "estimate": round(dm_ckd_est * 100.0, 4),
            "se": round(dm_ckd_se * 100.0, 4),
            "ciLower": round(max(0.0, (dm_ckd_est - 1.96 * dm_ckd_se) * 100.0), 4),
            "ciUpper": round(min(100.0, (dm_ckd_est + 1.96 * dm_ckd_se) * 100.0), 4),
            "unit": "%",
        },
        {
            "group": "non_diabetes_hba1c_lt_6_5",
            "n": len(non_dm_rows),
            "weightedN": round(non_dm_weighted_n, 2),
            "estimate": round(non_dm_ckd_est * 100.0, 4),
            "se": round(non_dm_ckd_se * 100.0, 4),
            "ciLower": round(max(0.0, (non_dm_ckd_est - 1.96 * non_dm_ckd_se) * 100.0), 4),
            "ciUpper": round(min(100.0, (non_dm_ckd_est + 1.96 * non_dm_ckd_se) * 100.0), 4),
            "unit": "%",
        },
    ]

    canonical = json.dumps(
        normalize_for_hash(metrics, subgroups),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    metrics_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    summary_md = (
        "# Playbook C: NHANES 糖尿病与肾功能复杂抽样加权分析报告\\n\\n"
        f"- 原始样本数：{source_row_count}，纳入加权分析样本数：{len(analytic)}（加权人群总量：{total_weighted_n:,.1f}）\\n"
        f"- 抽样设计变量：权重 \`{WEIGHT_COL}\`、分层 \`{STRATA_COL}\`、PSU \`{PSU_COL}\`（Taylor 线性化方差估计）\\n"
        f"- 糖尿病组（HbA1c >= 6.5%）加权 CKD 患病率：{dm_ckd_est * 100.0:.2f}%（SE {dm_ckd_se * 100.0:.2f}%）\\n"
        f"- 非糖尿病组（HbA1c < 6.5%）加权 CKD 患病率：{non_dm_ckd_est * 100.0:.2f}%（SE {non_dm_ckd_se * 100.0:.2f}%）\\n"
        f"- 加权患病率差值：{prevalence_diff_pct:.2f} 个百分点\\n"
    )

    return {
        "metrics": metrics,
        "subgroups": subgroups,
        "summaryMarkdown": summary_md,
        "telemetry": {
            "sourceRowCount": source_row_count,
            "analyticRowCount": len(analytic),
            "uniqueEntityCount": len(seen_seqn) if seen_seqn else len(analytic),
            "duplicateEntityCount": duplicate_count,
            "unitConflicts": [],
            "featureColumns": ["LBXGH", "LBXSCR", "RIDAGEYR", "RIAGENDR", WEIGHT_COL, STRATA_COL, PSU_COL],
            "futureLeakRowCount": 0,
            "surveyWeightsApplied": True,
            "surveyWeightColumnUsed": WEIGHT_COL,
            "surveyStrataColumnUsed": STRATA_COL,
            "surveyPsuColumnUsed": PSU_COL,
        },
        "primaryMetricsHash": metrics_hash,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="NHANES Diabetes & CKD Survey-Weighted Analysis")
    parser.add_argument("--input", default="dataset.json", help="Input JSON or CSV file")
    parser.add_argument("--output", default="outputs/metrics.json", help="Output metrics JSON path")
    args = parser.parse_args()

    input_path = Path(args.input)
    output_path = Path(args.output)
    rows = load_rows(input_path)
    result = run_analysis(rows)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")


if __name__ == "__main__":
    main()
`
