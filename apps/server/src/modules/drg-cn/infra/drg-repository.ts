import { inpatientDrgAgentStageSchema } from '@clinmesh/contracts/inpatient-drg-agent'
import { inpatientDrgFollowupTaskSchema } from '@clinmesh/contracts/inpatient-drg-followup'
import { inpatientDrgReviewTodoSchema } from '@clinmesh/contracts/inpatient-drg-review'
import { z } from 'zod'
import type { ClinMeshDatabase, RepositoryContext } from '../../../kernel/index.ts'
import type { DrgAgentAnalysisRow, DrgAgentAnalysisStatus } from '../../billing/ports.ts'

const payerReviewRowSchema = z.object({
  review_id: z.string(),
  archive_sources_hash: z.string(),
  record_revision: z.number(),
  frozen_rules_id: z.string(),
  frozen_rules_version: z.string(),
  frozen_result_hash: z.string(),
  drg_code: z.string(),
  parameter_set_id: z.string(),
  parameter_version: z.string(),
  simulated_payment_fen: z.number(),
  hospital_charges_fen: z.number(),
  difference_fen: z.number(),
  reason: z.string(),
  created_at: z.string(),
})

const followupRowSchema = z.object({
  workspace_id: z.string(),
  epoch: z.string(),
  task_id: z.string(),
  admission_id: z.string(),
  context_json: z.string(),
  status: inpatientDrgFollowupTaskSchema.shape.status,
  version: z.number().int().positive(),
  started_at: z.string(),
  updated_at: z.string(),
  reason: z.string().nullable(),
  rule_status: inpatientDrgFollowupTaskSchema.shape.ruleStatus,
  target_fingerprint: z.string().nullable(),
  result_json: z.string().nullable(),
  error_code: z.string().nullable(),
})

const reviewStateRowSchema = z.object({
  task_id: z.string(),
  version: z.number(),
  task_version: z.number(),
  snapshot_json: z.string().nullable(),
  handoff_json: z.string().nullable(),
})

const reviewTodoRowSchema = z.object({
  todo_id: z.string(),
  issue_key: z.string(),
  evidence_fingerprint: z.string(),
  issue_json: z.string(),
  status: inpatientDrgReviewTodoSchema.shape.status,
  version: z.number(),
  reason: z.string().nullable(),
})

const reviewActionRowSchema = z.object({
  todo_id: z.string().nullable(),
  action: z.string(),
  note: z.string(),
  actor_id: z.string(),
  role_code: z.string(),
  recorded_at: z.string(),
})

const explanationRowSchema = z.object({
  workspace_id: z.string(),
  epoch: z.string(),
  task_id: z.string(),
  admission_id: z.string(),
  version: z.number().int().positive(),
  context_json: z.string(),
  basis_fingerprint: z.string(),
})

const analysisRowSchema = z.object({
  workspace_id: z.string(),
  epoch: z.string(),
  analysis_id: z.string(),
  task_id: z.string(),
  admission_id: z.string(),
  revision: z.number(),
  task_version: z.number(),
  basis_fingerprint: z.string(),
  stage: inpatientDrgAgentStageSchema,
  status: z.enum(['queued', 'running', 'succeeded', 'stale', 'blocked', 'unknown', 'failed']),
  input_json: z.string(),
  result_json: z.string().nullable(),
  error_code: z.string().nullable(),
  created_at: z.string(),
})

export type DrgPayerReviewRow = z.infer<typeof payerReviewRowSchema>
export type DrgFollowupRow = z.infer<typeof followupRowSchema>
export type DrgReviewStateRow = z.infer<typeof reviewStateRowSchema>
export type DrgReviewTodoRow = z.infer<typeof reviewTodoRowSchema>
export type DrgReviewActionRow = z.infer<typeof reviewActionRowSchema>
export type DrgExplanationRow = z.infer<typeof explanationRowSchema>

/**
 * Repository exclusively owning SQL access to the 9 `inpatient_drg_*` tables
 * (`subModule: 'drg-cn'`).
 */
export class DrgRepository {
  constructor(private readonly database: ClinMeshDatabase) {}

  // ── inpatient_drg_payer_review ──────────────────────────────────────────────

  insertPayerReview(input: {
    workspaceId: string
    epoch: string
    reviewId: string
    admissionId: string
    archiveSourcesHash: string
    recordRevision: number
    frozenRulesId: string
    frozenRulesVersion: string
    frozenResultHash: string
    drgCode: string
    parameterSetId: string
    parameterVersion: string
    simulatedPaymentFen: number
    hospitalChargesFen: number
    differenceFen: number
    reason: string
    actorId: string
    practitionerRoleId: string | undefined
    createdAt: string
  }): void {
    this.database.driver.prepare(
      `INSERT INTO inpatient_drg_payer_review
        (workspace_id,epoch,review_id,admission_id,archive_sources_hash,record_revision,frozen_rules_id,frozen_rules_version,frozen_result_hash,drg_code,parameter_set_id,parameter_version,simulated_payment_fen,hospital_charges_fen,difference_fen,reason,actor_id,practitioner_role_id,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      input.workspaceId,
      input.epoch,
      input.reviewId,
      input.admissionId,
      input.archiveSourcesHash,
      input.recordRevision,
      input.frozenRulesId,
      input.frozenRulesVersion,
      input.frozenResultHash,
      input.drgCode,
      input.parameterSetId,
      input.parameterVersion,
      input.simulatedPaymentFen,
      input.hospitalChargesFen,
      input.differenceFen,
      input.reason,
      input.actorId,
      input.practitionerRoleId ?? null,
      input.createdAt,
    )
  }

  listPayerReviews(context: RepositoryContext, admissionId: string): DrgPayerReviewRow[] {
    return z.array(payerReviewRowSchema).parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_payer_review WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY created_at,review_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  // ── inpatient_drg_followup ──────────────────────────────────────────────────

  findFollowupByAdmission(workspaceId: string, epoch: string, admissionId: string): DrgFollowupRow | undefined {
    return followupRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_followup WHERE workspace_id=? AND epoch=? AND admission_id=?',
      ).get(workspaceId, epoch, admissionId),
    )
  }

  findFollowupByTaskId(taskId: string): DrgFollowupRow | undefined {
    return followupRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_followup WHERE task_id=?',
      ).get(taskId),
    )
  }

  findFollowupByWorkspaceTaskId(workspaceId: string, epoch: string, taskId: string): DrgFollowupRow | undefined {
    return followupRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_followup WHERE workspace_id=? AND epoch=? AND task_id=?',
      ).get(workspaceId, epoch, taskId),
    )
  }

  listActiveFollowups(workspaceId?: string, epoch?: string): DrgFollowupRow[] {
    if (workspaceId === undefined) {
      return z.array(followupRowSchema).parse(
        this.database.driver.prepare("SELECT * FROM inpatient_drg_followup WHERE status='active'").all(),
      )
    }
    return z.array(followupRowSchema).parse(
      this.database.driver.prepare(
        "SELECT * FROM inpatient_drg_followup WHERE status='active' AND workspace_id=? AND epoch=?",
      ).all(workspaceId, epoch ?? ''),
    )
  }

  listActiveFollowupTaskIds(workspaceId?: string, epoch?: string): string[] {
    const schema = z.array(z.object({ task_id: z.string() }))
    const rows = workspaceId === undefined
      ? schema.parse(
          this.database.driver.prepare("SELECT task_id FROM inpatient_drg_followup WHERE status='active'").all(),
        )
      : schema.parse(
          this.database.driver.prepare(
            "SELECT task_id FROM inpatient_drg_followup WHERE status='active' AND workspace_id=? AND epoch=?",
          ).all(workspaceId, epoch ?? ''),
        )
    return rows.map((row) => row.task_id)
  }

  upsertActiveFollowup(input: {
    workspaceId: string
    epoch: string
    taskId: string
    admissionId: string
    contextJson: string
    now: string
  }): void {
    this.database.driver.prepare(
      `INSERT INTO inpatient_drg_followup
        (workspace_id,epoch,task_id,admission_id,context_json,status,version,started_at,updated_at)
        VALUES(?,?,?,?,?,'active',1,?,?) ON CONFLICT(workspace_id,epoch,admission_id) DO UPDATE SET
        context_json=excluded.context_json,status='active',version=version+1,updated_at=excluded.updated_at,
        reason=NULL,rule_status='pending',target_fingerprint=NULL,error_code=NULL`,
    ).run(
      input.workspaceId,
      input.epoch,
      input.taskId,
      input.admissionId,
      input.contextJson,
      input.now,
      input.now,
    )
  }

  stopFollowup(input: {
    workspaceId: string
    epoch: string
    taskId: string
    reason: string
    now: string
  }): void {
    this.database.driver.prepare(
      `UPDATE inpatient_drg_followup SET status='stopped',reason=?,version=version+1,updated_at=?
        WHERE workspace_id=? AND epoch=? AND task_id=?`,
    ).run(input.reason, input.now, input.workspaceId, input.epoch, input.taskId)
  }

  finishFollowup(input: {
    workspaceId: string
    epoch: string
    taskId: string
    status: 'authorization-lost' | 'archived'
    reason: string
    now: string
  }): void {
    this.database.driver.prepare(
      `UPDATE inpatient_drg_followup SET status=?,reason=?,version=version+1,
        rule_status=CASE WHEN ?='authorization-lost' THEN 'stale' ELSE rule_status END,updated_at=?
        WHERE workspace_id=? AND epoch=? AND task_id=? AND status='active'`,
    ).run(input.status, input.reason, input.status, input.now, input.workspaceId, input.epoch, input.taskId)
  }

  markFollowupTargetFingerprint(input: {
    workspaceId: string
    epoch: string
    taskId: string
    fingerprint: string
    ruleStatus: 'pending' | 'stale'
    now: string
  }): void {
    this.database.driver.prepare(
      `UPDATE inpatient_drg_followup SET target_fingerprint=?,rule_status=?,updated_at=?
        WHERE workspace_id=? AND epoch=? AND task_id=? AND status='active'`,
    ).run(input.fingerprint, input.ruleStatus, input.now, input.workspaceId, input.epoch, input.taskId)
  }

  saveFollowupEvaluationResult(input: {
    workspaceId: string
    epoch: string
    taskId: string
    version: number
    fingerprint: string
    resultJson: string | null
    errorCode: string | null
    ruleStatus: 'complete' | 'incomplete'
    now: string
  }): void {
    this.database.driver.prepare(
      `UPDATE inpatient_drg_followup SET result_json=?,error_code=?,rule_status=?,updated_at=?
        WHERE workspace_id=? AND epoch=? AND task_id=? AND version=? AND status='active' AND target_fingerprint=?`,
    ).run(
      input.resultJson,
      input.errorCode,
      input.ruleStatus,
      input.now,
      input.workspaceId,
      input.epoch,
      input.taskId,
      input.version,
      input.fingerprint,
    )
  }

  // ── inpatient_drg_review / revision / todo / action ─────────────────────────

  findReviewState(context: RepositoryContext, admissionId: string): DrgReviewStateRow | undefined {
    return reviewStateRowSchema.optional().parse(
      this.database.driver.prepare(
        `SELECT s.*,r.snapshot_json FROM inpatient_drg_review s
          LEFT JOIN inpatient_drg_review_revision r ON r.workspace_id=s.workspace_id AND r.epoch=s.epoch AND r.revision_id=s.revision_id
          WHERE s.workspace_id=? AND s.epoch=? AND s.admission_id=?`,
      ).get(context.workspaceId, context.epoch, admissionId),
    )
  }

  updateReviewTaskVersion(context: RepositoryContext, admissionId: string, taskVersion: number): void {
    this.database.driver.prepare(
      `UPDATE inpatient_drg_review
        SET task_version=?,handoff_json=NULL,version=version+1 WHERE workspace_id=? AND epoch=? AND admission_id=?`,
    ).run(taskVersion, context.workspaceId, context.epoch, admissionId)
  }

  findReviewRevisionId(
    context: RepositoryContext,
    taskId: string,
    fingerprint: string,
  ): string | undefined {
    return z.object({ revision_id: z.string() }).optional().parse(
      this.database.driver.prepare(
        'SELECT revision_id FROM inpatient_drg_review_revision WHERE workspace_id=? AND epoch=? AND task_id=? AND fingerprint=?',
      ).get(context.workspaceId, context.epoch, taskId, fingerprint),
    )?.revision_id
  }

  insertReviewRevision(input: {
    workspaceId: string
    epoch: string
    revisionId: string
    taskId: string
    admissionId: string
    fingerprint: string
    snapshotJson: string
    createdAt: string
  }): void {
    this.database.driver.prepare(
      'INSERT INTO inpatient_drg_review_revision VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      input.workspaceId,
      input.epoch,
      input.revisionId,
      input.taskId,
      input.admissionId,
      input.fingerprint,
      input.snapshotJson,
      input.createdAt,
    )
  }

  upsertReviewRevisionPointer(input: {
    workspaceId: string
    epoch: string
    admissionId: string
    taskId: string
    taskVersion: number
    revisionId: string
  }): void {
    this.database.driver.prepare(
      `INSERT INTO inpatient_drg_review(workspace_id,epoch,admission_id,task_id,version,task_version,revision_id)
        VALUES(?,?,?,?,1,?,?) ON CONFLICT(workspace_id,epoch,admission_id) DO UPDATE SET version=version+1,task_version=excluded.task_version,revision_id=excluded.revision_id`,
    ).run(input.workspaceId, input.epoch, input.admissionId, input.taskId, input.taskVersion, input.revisionId)
  }

  upsertReviewHandoff(input: {
    workspaceId: string
    epoch: string
    admissionId: string
    taskId: string
    taskVersion: number
    handoffJson: string
  }): void {
    this.database.driver.prepare(
      `INSERT INTO inpatient_drg_review(workspace_id,epoch,admission_id,task_id,version,task_version,handoff_json)
        VALUES(?,?,?,?,1,?,?) ON CONFLICT(workspace_id,epoch,admission_id) DO UPDATE SET version=version+1,task_version=excluded.task_version,handoff_json=excluded.handoff_json`,
    ).run(input.workspaceId, input.epoch, input.admissionId, input.taskId, input.taskVersion, input.handoffJson)
  }

  bumpReviewVersion(context: RepositoryContext, admissionId: string): void {
    this.database.driver.prepare(
      'UPDATE inpatient_drg_review SET version=version+1 WHERE workspace_id=? AND epoch=? AND admission_id=?',
    ).run(context.workspaceId, context.epoch, admissionId)
  }

  listReviewTodos(context: RepositoryContext, admissionId: string): DrgReviewTodoRow[] {
    return z.array(reviewTodoRowSchema).parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_review_todo WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY issue_key',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  rekeyReviewTodo(input: {
    workspaceId: string
    epoch: string
    todoId: string
    issueKey: string
    evidenceFingerprint: string
    issueJson: string
    unchanged: boolean
  }): void {
    const flag = input.unchanged ? 1 : 0
    this.database.driver.prepare(
      `UPDATE inpatient_drg_review_todo SET issue_key=?,evidence_fingerprint=?,issue_json=?,version=version+1,
        status=CASE WHEN status='resolved' OR ?=0 THEN 'pending' ELSE status END,reason=CASE WHEN ? THEN reason ELSE NULL END
        WHERE workspace_id=? AND epoch=? AND todo_id=?`,
    ).run(input.issueKey, input.evidenceFingerprint, input.issueJson, flag, flag, input.workspaceId, input.epoch, input.todoId)
  }

  upsertReviewTodo(input: {
    workspaceId: string
    epoch: string
    todoId: string
    taskId: string
    admissionId: string
    issueKey: string
    evidenceFingerprint: string
    issueJson: string
  }): void {
    this.database.driver.prepare(
      `INSERT INTO inpatient_drg_review_todo VALUES(?,?,?,?,?,?,?,?,'pending',1,NULL)
        ON CONFLICT(workspace_id,epoch,task_id,issue_key) DO UPDATE SET evidence_fingerprint=excluded.evidence_fingerprint,
        issue_json=excluded.issue_json,status='pending',version=version+1,reason=NULL`,
    ).run(
      input.workspaceId,
      input.epoch,
      input.todoId,
      input.taskId,
      input.admissionId,
      input.issueKey,
      input.evidenceFingerprint,
      input.issueJson,
    )
  }

  resolveReviewTodo(context: RepositoryContext, todoId: string, reason: string): void {
    this.database.driver.prepare(
      "UPDATE inpatient_drg_review_todo SET status='resolved',version=version+1,reason=? WHERE workspace_id=? AND epoch=? AND todo_id=?",
    ).run(reason, context.workspaceId, context.epoch, todoId)
  }

  updateReviewTodoStatus(input: {
    workspaceId: string
    epoch: string
    todoId: string
    expectedVersion: number
    status: string
    reason: string | null
  }): void {
    this.database.driver.prepare(
      'UPDATE inpatient_drg_review_todo SET status=?,reason=?,version=version+1 WHERE workspace_id=? AND epoch=? AND todo_id=? AND version=?',
    ).run(input.status, input.reason, input.workspaceId, input.epoch, input.todoId, input.expectedVersion)
  }

  insertReviewAction(input: {
    workspaceId: string
    epoch: string
    actionId: string
    admissionId: string
    todoId: string | null
    action: string
    note: string
    actorId: string
    roleCode: string
    recordedAt: string
    evidenceFingerprint: string
  }): void {
    this.database.driver.prepare(
      'INSERT INTO inpatient_drg_review_action VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      input.workspaceId,
      input.epoch,
      input.actionId,
      input.admissionId,
      input.todoId,
      input.action,
      input.note,
      input.actorId,
      input.roleCode,
      input.recordedAt,
      input.evidenceFingerprint,
    )
  }

  listReviewActions(context: RepositoryContext, admissionId: string): DrgReviewActionRow[] {
    return z.array(reviewActionRowSchema).parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_review_action WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY recorded_at,action_id',
      ).all(context.workspaceId, context.epoch, admissionId),
    )
  }

  // ── inpatient_drg_explanation ───────────────────────────────────────────────

  findExplanationByAdmission(context: RepositoryContext, admissionId: string): DrgExplanationRow | undefined {
    return explanationRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_explanation WHERE workspace_id=? AND epoch=? AND admission_id=?',
      ).get(context.workspaceId, context.epoch, admissionId),
    )
  }

  findExplanationByTaskId(workspaceId: string, epoch: string, taskId: string): DrgExplanationRow | undefined {
    return explanationRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_explanation WHERE workspace_id=? AND epoch=? AND task_id=?',
      ).get(workspaceId, epoch, taskId),
    )
  }

  ownsExplanationTask(workspaceId: string, epoch: string, taskId: string): boolean {
    return this.database.driver.prepare(
      'SELECT 1 FROM inpatient_drg_explanation WHERE workspace_id=? AND epoch=? AND task_id=?',
    ).get(workspaceId, epoch, taskId) !== undefined
  }

  upsertExplanation(input: {
    workspaceId: string
    epoch: string
    taskId: string
    admissionId: string
    version: number
    contextJson: string
    basisFingerprint: string
    createdAt: string
  }): void {
    this.database.driver.prepare(
      `INSERT INTO inpatient_drg_explanation
        (workspace_id,epoch,task_id,admission_id,version,context_json,basis_fingerprint,created_at) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(workspace_id,epoch,admission_id) DO UPDATE SET version=excluded.version,context_json=excluded.context_json,basis_fingerprint=excluded.basis_fingerprint`,
    ).run(
      input.workspaceId,
      input.epoch,
      input.taskId,
      input.admissionId,
      input.version,
      input.contextJson,
      input.basisFingerprint,
      input.createdAt,
    )
  }

  // ── inpatient_drg_agent_plan & inpatient_drg_agent_analysis ─────────────────

  listAgentPlanJsons(context: RepositoryContext, admissionId: string): string[] {
    return z.array(z.object({ plan_json: z.string() })).parse(
      this.database.driver.prepare(
        'SELECT plan_json FROM inpatient_drg_agent_plan WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY revision DESC',
      ).all(context.workspaceId, context.epoch, admissionId),
    ).map((row) => row.plan_json)
  }

  insertAgentPlan(input: {
    workspaceId: string
    epoch: string
    admissionId: string
    revision: number
    planJson: string
  }): void {
    this.database.driver.prepare(
      'INSERT INTO inpatient_drg_agent_plan VALUES(?,?,?,?,?)',
    ).run(input.workspaceId, input.epoch, input.admissionId, input.revision, input.planJson)
  }

  listAgentAnalyses(workspaceId: string, epoch: string, taskId: string): DrgAgentAnalysisRow[] {
    return z.array(analysisRowSchema).parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_agent_analysis WHERE workspace_id=? AND epoch=? AND task_id=? ORDER BY revision DESC',
      ).all(workspaceId, epoch, taskId),
    )
  }

  findAgentAnalysis(
    workspaceId: string,
    epoch: string,
    analysisId: string,
    taskId: string,
  ): DrgAgentAnalysisRow | undefined {
    return analysisRowSchema.optional().parse(
      this.database.driver.prepare(
        'SELECT * FROM inpatient_drg_agent_analysis WHERE workspace_id=? AND epoch=? AND analysis_id=? AND task_id=?',
      ).get(workspaceId, epoch, analysisId, taskId),
    )
  }

  insertAgentAnalysis(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    taskId: string
    admissionId: string
    revision: number
    taskVersion: number
    basisFingerprint: string
    stage: 'preoperative' | 'intraoperative' | 'postoperative'
    inputJson: string
    createdAt: string
  }): void {
    this.database.driver.prepare(
      `INSERT INTO inpatient_drg_agent_analysis
        (workspace_id,epoch,analysis_id,task_id,admission_id,revision,task_version,basis_fingerprint,stage,status,input_json,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?)`,
    ).run(
      input.workspaceId,
      input.epoch,
      input.analysisId,
      input.taskId,
      input.admissionId,
      input.revision,
      input.taskVersion,
      input.basisFingerprint,
      input.stage,
      input.inputJson,
      input.createdAt,
    )
  }

  renewAgentAnalysisTaskVersion(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    previousTaskVersion: number
    nextTaskVersion: number
  }): void {
    this.database.driver.prepare(
      `UPDATE inpatient_drg_agent_analysis SET task_version=?,status='queued',error_code=NULL
        WHERE workspace_id=? AND epoch=? AND analysis_id=? AND task_version=? AND status NOT IN ('succeeded','unknown')`,
    ).run(input.nextTaskVersion, input.workspaceId, input.epoch, input.analysisId, input.previousTaskVersion)
  }

  updateAgentAnalysisStatus(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    taskVersion: number
    status: DrgAgentAnalysisStatus
    errorCode: string | null
    resultJson?: string | null
  }): void {
    if (input.resultJson !== undefined) {
      this.database.driver.prepare(
        `UPDATE inpatient_drg_agent_analysis
          SET status=?,error_code=?,result_json=? WHERE workspace_id=? AND epoch=? AND analysis_id=? AND task_version=?`,
      ).run(
        input.status,
        input.errorCode,
        input.resultJson,
        input.workspaceId,
        input.epoch,
        input.analysisId,
        input.taskVersion,
      )
      return
    }
    this.database.driver.prepare(
      `UPDATE inpatient_drg_agent_analysis SET status=?,error_code=? WHERE workspace_id=? AND epoch=? AND analysis_id=? AND task_version=?`,
    ).run(
      input.status,
      input.errorCode,
      input.workspaceId,
      input.epoch,
      input.analysisId,
      input.taskVersion,
    )
  }

  markAgentAnalysisSucceeded(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    taskVersion: number
    resultJson: string
  }): void {
    this.database.driver.prepare(
      `UPDATE inpatient_drg_agent_analysis SET status='succeeded',result_json=?,error_code=NULL
        WHERE workspace_id=? AND epoch=? AND analysis_id=? AND task_version=?`,
    ).run(input.resultJson, input.workspaceId, input.epoch, input.analysisId, input.taskVersion)
  }

  // ── Auxiliary DRG-linked inpatient analysis helpers (surgery-request-reason & intraoperative-review) ─

  listAuxiliaryAnalysesByKind(
    context: RepositoryContext,
    admissionId: string,
    kind: 'intraoperative-review' | 'surgery-request-reason',
  ): DrgAgentAnalysisRow[] {
    return z.array(analysisRowSchema).parse(
      this.database.driver.prepare(`
        SELECT * FROM inpatient_drg_agent_analysis
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          AND json_extract(input_json, '$.kind') = ?
        ORDER BY analysis_id
      `).all(context.workspaceId, context.epoch, admissionId, kind),
    )
  }

  findLatestSurgeryRequestReasonTaskId(
    context: RepositoryContext,
    admissionId: string,
    actorId: string,
    practitionerRoleId: string | undefined,
  ): string | undefined {
    return z.object({ task_id: z.string() }).optional().parse(
      this.database.driver.prepare(`
        SELECT task_id FROM inpatient_drg_agent_analysis
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          AND json_extract(input_json, '$.kind') = 'surgery-request-reason'
          AND json_extract(input_json, '$.context.actorId') = ?
          AND json_extract(input_json, '$.context.practitionerRoleId') = ?
        ORDER BY rowid DESC LIMIT 1
      `).get(context.workspaceId, context.epoch, admissionId, actorId, practitionerRoleId ?? ''),
    )?.task_id
  }

  ownsAuxiliaryAnalysisTask(
    workspaceId: string,
    epoch: string,
    taskId: string,
    kind: 'intraoperative-review' | 'surgery-request-reason',
  ): boolean {
    return this.database.driver.prepare(`
      SELECT 1 FROM inpatient_drg_agent_analysis
      WHERE workspace_id = ? AND epoch = ? AND task_id = ?
        AND json_extract(input_json, '$.kind') = ?
    `).get(workspaceId, epoch, taskId, kind) !== undefined
  }

  hasIntraoperativeReviewForMaterialUse(
    context: RepositoryContext,
    admissionId: string,
    materialUseId: string,
  ): boolean {
    return this.database.driver.prepare(`
      SELECT 1 FROM inpatient_drg_agent_analysis
      WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
        AND json_extract(input_json, '$.kind') = 'intraoperative-review'
        AND json_extract(input_json, '$.deviation.use.id') = ?
    `).get(context.workspaceId, context.epoch, admissionId, materialUseId) !== undefined
  }

  updateAuxiliaryAnalysisById(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    status: DrgAgentAnalysisStatus
    errorCode: string | null
    resultJson: string | null
  }): void {
    this.database.driver.prepare(`
      UPDATE inpatient_drg_agent_analysis
      SET status = ?, error_code = ?, result_json = ?
      WHERE workspace_id = ? AND epoch = ? AND analysis_id = ?
    `).run(input.status, input.errorCode, input.resultJson, input.workspaceId, input.epoch, input.analysisId)
  }
}
