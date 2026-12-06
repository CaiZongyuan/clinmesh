import {
  clinicalBenchmarkRunListResponseSchema,
  clinicalBenchmarkRunSchema,
  skillRegressionExamResponseSchema,
  skillRegressionPatchListResponseSchema,
  skillRegressionPatchSchema,
  type ApproveSkillRegressionPatchRequest,
  type ClinicalBenchmarkRun,
  type ClinicalBenchmarkRunListResponse,
  type CreateClinicalBenchmarkRunRequestInput,
  type CreateSkillRegressionPatchRequest,
  type RunSkillRegressionExamRequestInput,
  type SkillRegressionExamResponse,
  type SkillRegressionPatch,
  type SkillRegressionPatchListResponse,
} from '@clinmesh/contracts/clinical-benchmark'
import { apiGet, apiMutation } from '../../../shell/api-client.ts'

export const clinicalBenchmarkKeys = {
  all: (workspaceId: string) => ['clinical-benchmarks', workspaceId] as const,
  runs: (workspaceId: string) => ['clinical-benchmark-runs', workspaceId] as const,
  runDetail: (workspaceId: string, runId: string) => ['clinical-benchmark-runs', workspaceId, runId] as const,
  patches: (workspaceId: string) => ['clinical-benchmark-patches', workspaceId] as const,
}

export function listClinicalBenchmarkRuns(
  signal?: AbortSignal,
): Promise<ClinicalBenchmarkRunListResponse> {
  return apiGet('/api/sim/v1/benchmarks/runs', clinicalBenchmarkRunListResponseSchema, signal)
}

export function getClinicalBenchmarkRun(
  runId: string,
  signal?: AbortSignal,
): Promise<ClinicalBenchmarkRun> {
  return apiGet(
    `/api/sim/v1/benchmarks/runs/${encodeURIComponent(runId)}`,
    clinicalBenchmarkRunSchema,
    signal,
  )
}

export function runClinicalBenchmark(
  payload: CreateClinicalBenchmarkRunRequestInput,
): Promise<ClinicalBenchmarkRun> {
  return apiMutation('/api/sim/v1/benchmarks/runs', clinicalBenchmarkRunSchema, payload, {
    method: 'POST',
  })
}

export function listSkillRegressionPatches(
  signal?: AbortSignal,
): Promise<SkillRegressionPatchListResponse> {
  return apiGet('/api/sim/v1/benchmarks/patches', skillRegressionPatchListResponseSchema, signal)
}

export function createSkillRegressionPatch(
  payload: CreateSkillRegressionPatchRequest,
): Promise<SkillRegressionPatch> {
  return apiMutation('/api/sim/v1/benchmarks/patches', skillRegressionPatchSchema, payload, {
    method: 'POST',
  })
}

export function runSkillRegressionExam(
  patchId: string,
  payload: RunSkillRegressionExamRequestInput = {},
): Promise<SkillRegressionExamResponse> {
  return apiMutation(
    `/api/sim/v1/benchmarks/patches/${encodeURIComponent(patchId)}/regression-exam`,
    skillRegressionExamResponseSchema,
    payload,
    { method: 'POST' },
  )
}

export function approveSkillRegressionPatch(
  patchId: string,
  payload: ApproveSkillRegressionPatchRequest,
): Promise<SkillRegressionPatch> {
  return apiMutation(
    `/api/sim/v1/benchmarks/patches/${encodeURIComponent(patchId)}/approve`,
    skillRegressionPatchSchema,
    payload,
    { method: 'POST' },
  )
}
