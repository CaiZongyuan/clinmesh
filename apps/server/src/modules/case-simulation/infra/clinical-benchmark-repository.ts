import {
  BENCHMARK_ARM_KINDS,
  benchmarkArmKindSchema,
  benchmarkArmMetricsSchema,
  benchmarkCasePackRefSchema,
  benchmarkComparisonSummarySchema,
  clinicalBenchmarkRunSchema,
  clinicalBenchmarkRunStatusSchema,
  skillApprovalStatusSchema,
  skillPatchTargetKindSchema,
  skillRegressionPatchSchema,
  skillRegressionReportSchema,
  skillRegressionStatusSchema,
  type BenchmarkArmMetrics,
  type ClinicalBenchmarkRun,
  type SkillApprovalStatus,
  type SkillRegressionPatch,
  type SkillRegressionReport,
  type SkillRegressionStatus,
} from '@clinmesh/contracts/clinical-benchmark'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { ClinicalBenchmarkError } from '../domain/errors.ts'

const clinicalBenchmarkRunRowSchema = z.object({
  id: z.string().min(1),
  workspace_id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  status: clinicalBenchmarkRunStatusSchema,
  frozen_case_packs_json: z.string().min(2),
  comparison_summary_json: z.string().min(2),
  created_by: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
}).strict()

const clinicalBenchmarkArmRowSchema = z.object({
  id: z.string().min(1),
  workspace_id: z.string().min(1),
  run_id: z.string().min(1),
  arm: benchmarkArmKindSchema,
  case_count: z.number().int().nonnegative(),
  completion_rate: z.number().min(0).max(1),
  omission_rate: z.number().min(0).max(1),
  unnecessary_action_rate: z.number().min(0).max(1),
  mean_duration_seconds: z.number().nonnegative(),
  mean_human_edit_ratio: z.number().min(0).max(1),
  safety_violation_count: z.number().int().nonnegative(),
  agent_output_score_mean: z.number().nullable(),
  metrics_json: z.string().min(2),
  created_at: z.iso.datetime({ offset: true }),
}).strict()

const skillRegressionPatchRowSchema = z.object({
  id: z.string().min(1),
  workspace_id: z.string().min(1),
  title: z.string().min(1),
  target_kind: skillPatchTargetKindSchema,
  target_path: z.string().min(1),
  patch_summary: z.string().min(1),
  patch_diff: z.string().min(1),
  baseline_run_id: z.string().min(1),
  regression_run_id: z.string().nullable(),
  regression_status: skillRegressionStatusSchema,
  regression_report_json: z.string().nullable(),
  approval_status: skillApprovalStatusSchema,
  approved_by_actor_id: z.string().nullable(),
  approval_note: z.string().nullable(),
  approved_at: z.iso.datetime({ offset: true }).nullable(),
  created_by: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
}).strict()

function sortArmsCanonically(arms: readonly BenchmarkArmMetrics[]): BenchmarkArmMetrics[] {
  const order = new Map(BENCHMARK_ARM_KINDS.map((kind, idx) => [kind, idx]))
  return [...arms].toSorted((left, right) => (order.get(left.arm) ?? 99) - (order.get(right.arm) ?? 99))
}

function hydrateRun(
  runRow: z.infer<typeof clinicalBenchmarkRunRowSchema>,
  armRows: readonly z.infer<typeof clinicalBenchmarkArmRowSchema>[],
): ClinicalBenchmarkRun {
  const frozenCasePackRefs = z.array(benchmarkCasePackRefSchema).parse(
    JSON.parse(runRow.frozen_case_packs_json),
  )
  const comparisonSummary = benchmarkComparisonSummarySchema.parse(
    JSON.parse(runRow.comparison_summary_json),
  )
  const armResults = sortArmsCanonically(
    armRows.map(armRow => benchmarkArmMetricsSchema.parse(JSON.parse(armRow.metrics_json))),
  )

  return clinicalBenchmarkRunSchema.parse({
    id: runRow.id,
    workspaceId: runRow.workspace_id,
    title: runRow.title,
    description: runRow.description,
    frozenCasePackRefs,
    status: runRow.status,
    armResults,
    comparisonSummary,
    createdBy: runRow.created_by,
    createdAt: runRow.created_at,
  })
}

function hydratePatch(row: z.infer<typeof skillRegressionPatchRowSchema>): SkillRegressionPatch {
  const regressionReport = row.regression_report_json === null
    ? undefined
    : skillRegressionReportSchema.parse(JSON.parse(row.regression_report_json))

  return skillRegressionPatchSchema.parse({
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    targetKind: row.target_kind,
    targetPath: row.target_path,
    patchSummary: row.patch_summary,
    patchDiff: row.patch_diff,
    baselineRunId: row.baseline_run_id,
    ...(row.regression_run_id !== null ? { regressionRunId: row.regression_run_id } : {}),
    regressionStatus: row.regression_status,
    ...(regressionReport !== undefined ? { regressionReport } : {}),
    approvalStatus: row.approval_status,
    ...(row.approved_by_actor_id !== null ? { approvedByActorId: row.approved_by_actor_id } : {}),
    ...(row.approval_note !== null ? { approvalNote: row.approval_note } : {}),
    ...(row.approved_at !== null ? { approvedAt: row.approved_at } : {}),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

/**
 * Strictly owns SQL over `clinical_benchmark_run`, `clinical_benchmark_arm_result`,
 * and `skill_regression_patch` (all registered to `case-simulation` in
 * `apps/server/src/kernel/table-ownership.ts`).
 */
export class ClinicalBenchmarkRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  insertRunWithArms(run: ClinicalBenchmarkRun): ClinicalBenchmarkRun {
    const parsed = clinicalBenchmarkRunSchema.parse(run)
    const insertRunStmt = this.#database.driver.prepare(`
      INSERT INTO clinical_benchmark_run (
        id, workspace_id, title, description, status,
        frozen_case_packs_json, comparison_summary_json,
        created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertArmStmt = this.#database.driver.prepare(`
      INSERT INTO clinical_benchmark_arm_result (
        id, workspace_id, run_id, arm, case_count,
        completion_rate, omission_rate, unnecessary_action_rate,
        mean_duration_seconds, mean_human_edit_ratio,
        safety_violation_count, agent_output_score_mean,
        metrics_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    const persist = this.#database.driver.transaction((entry: ClinicalBenchmarkRun) => {
      insertRunStmt.run(
        entry.id,
        entry.workspaceId,
        entry.title,
        entry.description,
        entry.status,
        JSON.stringify(entry.frozenCasePackRefs),
        JSON.stringify(entry.comparisonSummary),
        entry.createdBy,
        entry.createdAt,
      )
      for (const armResult of sortArmsCanonically(entry.armResults)) {
        insertArmStmt.run(
          `${entry.id}:${armResult.arm}`,
          entry.workspaceId,
          entry.id,
          armResult.arm,
          armResult.caseCount,
          armResult.completionRate,
          armResult.omissionRate,
          armResult.unnecessaryActionRate,
          armResult.meanDurationSeconds,
          armResult.meanHumanEditRatio,
          armResult.safetyViolationCount,
          armResult.agentOutputScoreMean,
          JSON.stringify(armResult),
          entry.createdAt,
        )
      }
    })

    persist(parsed)
    return parsed
  }

  listRuns(workspaceId: string): ClinicalBenchmarkRun[] {
    const runRows = z.array(clinicalBenchmarkRunRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT id, workspace_id, title, description, status,
          frozen_case_packs_json, comparison_summary_json,
          created_by, created_at
        FROM clinical_benchmark_run
        WHERE workspace_id = ?
        ORDER BY created_at DESC, id ASC
      `).all(workspaceId),
    )

    if (runRows.length === 0) return []

    const armRows = z.array(clinicalBenchmarkArmRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT id, workspace_id, run_id, arm, case_count,
          completion_rate, omission_rate, unnecessary_action_rate,
          mean_duration_seconds, mean_human_edit_ratio,
          safety_violation_count, agent_output_score_mean,
          metrics_json, created_at
        FROM clinical_benchmark_arm_result
        WHERE workspace_id = ?
        ORDER BY run_id ASC, arm ASC
      `).all(workspaceId),
    )

    const armsByRunId = new Map<string, Array<z.infer<typeof clinicalBenchmarkArmRowSchema>>>()
    for (const armRow of armRows) {
      const bucket = armsByRunId.get(armRow.run_id)
      if (bucket === undefined) {
        armsByRunId.set(armRow.run_id, [armRow])
      } else {
        bucket.push(armRow)
      }
    }

    return runRows.map(runRow => hydrateRun(runRow, armsByRunId.get(runRow.id) ?? []))
  }

  getRun(workspaceId: string, runId: string): ClinicalBenchmarkRun | undefined {
    const rawRun = this.#database.driver.prepare(`
      SELECT id, workspace_id, title, description, status,
        frozen_case_packs_json, comparison_summary_json,
        created_by, created_at
      FROM clinical_benchmark_run
      WHERE workspace_id = ? AND id = ?
    `).get(workspaceId, runId)
    if (rawRun === undefined) return undefined

    const runRow = clinicalBenchmarkRunRowSchema.parse(rawRun)
    const armRows = z.array(clinicalBenchmarkArmRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT id, workspace_id, run_id, arm, case_count,
          completion_rate, omission_rate, unnecessary_action_rate,
          mean_duration_seconds, mean_human_edit_ratio,
          safety_violation_count, agent_output_score_mean,
          metrics_json, created_at
        FROM clinical_benchmark_arm_result
        WHERE workspace_id = ? AND run_id = ?
        ORDER BY arm ASC
      `).all(workspaceId, runId),
    )
    return hydrateRun(runRow, armRows)
  }

  insertPatch(patch: SkillRegressionPatch): SkillRegressionPatch {
    const parsed = skillRegressionPatchSchema.parse(patch)
    this.#database.driver.prepare(`
      INSERT INTO skill_regression_patch (
        id, workspace_id, title, target_kind, target_path,
        patch_summary, patch_diff, baseline_run_id,
        regression_run_id, regression_status, regression_report_json,
        approval_status, approved_by_actor_id, approval_note, approved_at,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      parsed.id,
      parsed.workspaceId,
      parsed.title,
      parsed.targetKind,
      parsed.targetPath,
      parsed.patchSummary,
      parsed.patchDiff,
      parsed.baselineRunId,
      parsed.regressionRunId ?? null,
      parsed.regressionStatus,
      parsed.regressionReport !== undefined ? JSON.stringify(parsed.regressionReport) : null,
      parsed.approvalStatus,
      parsed.approvedByActorId ?? null,
      parsed.approvalNote ?? null,
      parsed.approvedAt ?? null,
      parsed.createdBy,
      parsed.createdAt,
      parsed.updatedAt,
    )
    return parsed
  }

  listPatches(workspaceId: string): SkillRegressionPatch[] {
    const rows = z.array(skillRegressionPatchRowSchema).parse(
      this.#database.driver.prepare(`
        SELECT id, workspace_id, title, target_kind, target_path,
          patch_summary, patch_diff, baseline_run_id,
          regression_run_id, regression_status, regression_report_json,
          approval_status, approved_by_actor_id, approval_note, approved_at,
          created_by, created_at, updated_at
        FROM skill_regression_patch
        WHERE workspace_id = ?
        ORDER BY updated_at DESC, id ASC
      `).all(workspaceId),
    )
    return rows.map(hydratePatch)
  }

  getPatch(workspaceId: string, patchId: string): SkillRegressionPatch | undefined {
    const raw = this.#database.driver.prepare(`
      SELECT id, workspace_id, title, target_kind, target_path,
        patch_summary, patch_diff, baseline_run_id,
        regression_run_id, regression_status, regression_report_json,
        approval_status, approved_by_actor_id, approval_note, approved_at,
        created_by, created_at, updated_at
      FROM skill_regression_patch
      WHERE workspace_id = ? AND id = ?
    `).get(workspaceId, patchId)
    if (raw === undefined) return undefined
    return hydratePatch(skillRegressionPatchRowSchema.parse(raw))
  }

  updatePatchRegression(
    workspaceId: string,
    patchId: string,
    update: {
      readonly regressionRunId: string
      readonly regressionStatus: SkillRegressionStatus
      readonly regressionReport: SkillRegressionReport
      readonly approvalStatus: SkillApprovalStatus
      readonly updatedAt: string
    },
  ): SkillRegressionPatch | undefined {
    const result = this.#database.driver.prepare(`
      UPDATE skill_regression_patch
      SET regression_run_id = ?,
          regression_status = ?,
          regression_report_json = ?,
          approval_status = ?,
          updated_at = ?
      WHERE workspace_id = ?
        AND id = ?
        AND approval_status NOT IN ('approved', 'rejected')
    `).run(
      update.regressionRunId,
      update.regressionStatus,
      JSON.stringify(skillRegressionReportSchema.parse(update.regressionReport)),
      update.approvalStatus,
      update.updatedAt,
      workspaceId,
      patchId,
    )
    if (result.changes === 0) {
      const existing = this.getPatch(workspaceId, patchId)
      if (existing === undefined) return undefined
      throw new ClinicalBenchmarkError(
        'SKILL_PATCH_ALREADY_DECIDED',
        `Skill 补丁 ${patchId} 已完成人工审批决策（${existing.approvalStatus}），禁止重复改写回归结果`,
        409,
      )
    }
    return this.getPatch(workspaceId, patchId)
  }

  updatePatchApproval(
    workspaceId: string,
    patchId: string,
    update: {
      readonly approvalStatus: 'approved' | 'rejected'
      readonly approvedByActorId: string
      readonly approvalNote: string
      readonly approvedAt: string
      readonly updatedAt: string
    },
  ): SkillRegressionPatch | undefined {
    const result = this.#database.driver.prepare(`
      UPDATE skill_regression_patch
      SET approval_status = ?,
          approved_by_actor_id = ?,
          approval_note = ?,
          approved_at = ?,
          updated_at = ?
      WHERE workspace_id = ?
        AND id = ?
        AND approval_status = 'awaiting-human-approval'
        AND regression_status = 'passed'
        AND regression_run_id IS NOT NULL
    `).run(
      update.approvalStatus,
      update.approvedByActorId,
      update.approvalNote,
      update.approvedAt,
      update.updatedAt,
      workspaceId,
      patchId,
    )
    if (result.changes === 0) {
      const existing = this.getPatch(workspaceId, patchId)
      if (existing === undefined) return undefined
      if (existing.approvalStatus === 'approved' || existing.approvalStatus === 'rejected') {
        throw new ClinicalBenchmarkError(
          'SKILL_PATCH_ALREADY_DECIDED',
          `Skill 补丁 ${patchId} 已完成人工审批决策（${existing.approvalStatus}）`,
          409,
        )
      }
      throw new ClinicalBenchmarkError(
        'REGRESSION_EXAM_REQUIRED',
        'Skill 补丁必须先通过回归考卷并处于待人工审批状态后，方可写入审批决策',
        409,
      )
    }
    return this.getPatch(workspaceId, patchId)
  }
}
