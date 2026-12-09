import { actorKindSchema } from '@clinmesh/contracts/his'
import {
  patientPersonaJobSchema,
  patientPersonaRevisionListSchema,
  patientPersonaRevisionSchema,
  type PatientPersonaContent,
  type PatientPersonaJob,
  type PatientPersonaRevision,
  type SyntheticCaseInstance,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import { QueuedJobScan } from '../../../infrastructure/sqlite/queued-job-scan.ts'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'
import type { SyntheticCaseRepository } from './synthetic-case-repository.ts'

const actorContextSchema = z.object({
  actorId: z.string().min(1),
  actorKind: actorKindSchema.optional(),
  agentGrantId: z.string().optional(),
  agentGrantPurpose: z.enum(['assist', 'evaluation']).optional(),
  autoProposalId: z.string().optional(),
  delegatedSessionId: z.string().nullable().optional(),
  delegatingActorId: z.string().nullable().optional(),
  epoch: z.string().min(1),
  locationId: z.string().min(1).optional(),
  organizationId: z.string().min(1).optional(),
  practitionerId: z.string().min(1).optional(),
  practitionerRoleId: z.string().min(1).optional(),
  roleCode: z.string().min(1),
  scenarioRunId: z.string().min(1),
  workspaceId: z.string().min(1),
}).strict()

const jobRowSchema = z.object({
  actor_context_json: z.string(),
  case_id: z.string().min(1),
  created_at: z.iso.datetime({ offset: true }),
  created_by_actor_id: z.string().min(1),
  error_code: z.string().min(1).nullable(),
  error_message: z.string().min(1).nullable(),
  finished_at: z.iso.datetime({ offset: true }).nullable(),
  job_id: z.string().min(1),
  model_id: z.string().min(1),
  result_revision: z.number().int().positive().nullable(),
  started_at: z.iso.datetime({ offset: true }).nullable(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  updated_at: z.iso.datetime({ offset: true }),
  workspace_id: z.string().min(1),
}).strict()

const revisionRowSchema = z.object({
  case_id: z.string().min(1),
  content_json: z.string(),
  created_at: z.iso.datetime({ offset: true }),
  input_hash: z.string().regex(/^[a-f0-9]{64}$/),
  model_id: z.string().min(1),
  output_hash: z.string().regex(/^[a-f0-9]{64}$/),
  prompt_hash: z.string().regex(/^[a-f0-9]{64}$/),
  prompt_version: z.string().min(1),
  revision: z.number().int().positive(),
  workspace_id: z.string().min(1),
}).strict()

const selectJob = `
  SELECT workspace_id, job_id, case_id, status, model_id,
    actor_context_json, created_by_actor_id, result_revision,
    error_code, error_message, created_at, started_at, finished_at, updated_at
  FROM patient_persona_job
`

function parseActorContext(value: unknown): ActorContext {
  const context = actorContextSchema.parse(value)
  return {
    actorId: context.actorId,
    ...(context.actorKind === undefined ? {} : { actorKind: context.actorKind }),
    ...(context.agentGrantId === undefined ? {} : { agentGrantId: context.agentGrantId }),
    ...(context.agentGrantPurpose === undefined ? {} : { agentGrantPurpose: context.agentGrantPurpose }),
    ...(context.autoProposalId === undefined ? {} : { autoProposalId: context.autoProposalId }),
    ...(context.delegatedSessionId === undefined ? {} : { delegatedSessionId: context.delegatedSessionId }),
    ...(context.delegatingActorId === undefined ? {} : { delegatingActorId: context.delegatingActorId }),
    epoch: context.epoch,
    roleCode: context.roleCode,
    scenarioRunId: context.scenarioRunId,
    workspaceId: context.workspaceId,
    ...(context.locationId === undefined ? {} : { locationId: context.locationId }),
    ...(context.organizationId === undefined ? {} : { organizationId: context.organizationId }),
    ...(context.practitionerId === undefined ? {} : { practitionerId: context.practitionerId }),
    ...(context.practitionerRoleId === undefined
      ? {}
      : { practitionerRoleId: context.practitionerRoleId }),
  }
}

export interface ClaimedPatientPersonaJob extends PatientPersonaJob {
  actorContext: ActorContext
  createdByActorId: string
  model: string
  status: 'running'
}

export class PatientPersonaRepository {
  readonly #cases: SyntheticCaseRepository
  readonly #database: ClinMeshDatabase
  readonly #queue: QueuedJobScan<z.infer<typeof jobRowSchema>>

  constructor(database: ClinMeshDatabase, cases: SyntheticCaseRepository) {
    this.#cases = cases
    this.#database = database
    this.#queue = new QueuedJobScan(database, selectJob, row => jobRowSchema.parse(row))
  }

  create(job: PatientPersonaJob, context: ActorContext, model: string): void {
    const parsed = patientPersonaJobSchema.parse(job)
    this.#database.driver.prepare(`
      INSERT INTO patient_persona_job (
        workspace_id, job_id, case_id, status, model_id,
        actor_context_json, created_by_actor_id, created_at, updated_at
      ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?)
    `).run(
      parsed.workspaceId,
      parsed.jobId,
      parsed.caseId,
      model,
      JSON.stringify(actorContextSchema.parse(context)),
      context.actorId,
      parsed.createdAt,
      parsed.updatedAt,
    )
  }

  get(workspaceId: string, jobId: string): PatientPersonaJob | undefined {
    const row = this.#database.driver.prepare(`${selectJob}
      WHERE workspace_id = ? AND job_id = ?
    `).get(workspaceId, jobId)
    return row === undefined ? undefined : this.#publicJob(jobRowSchema.parse(row))
  }

  getPendingJob(workspaceId: string, caseId: string): PatientPersonaJob | undefined {
    const row = this.#database.driver.prepare(`${selectJob}
      WHERE workspace_id = ? AND case_id = ? AND status IN ('queued', 'running')
      ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, created_at, job_id
      LIMIT 1
    `).get(workspaceId, caseId)
    return row === undefined ? undefined : this.#publicJob(jobRowSchema.parse(row))
  }

  failQueuedForCase(input: {
    workspaceId: string
    caseId: string
    error: { code: string; message: string }
    now: string
  }): PatientPersonaJob[] {
    const rows = z.array(jobRowSchema).parse(this.#database.driver.prepare(`${selectJob}
      WHERE workspace_id = ? AND case_id = ? AND status = 'queued'
    `).all(input.workspaceId, input.caseId))
    this.#database.driver.prepare(`
      UPDATE patient_persona_job
      SET status = 'failed', error_code = ?, error_message = ?, finished_at = ?, updated_at = ?
      WHERE workspace_id = ? AND case_id = ? AND status = 'queued'
    `).run(input.error.code, input.error.message, input.now, input.now, input.workspaceId, input.caseId)
    return rows.map(row => this.#publicJob({
      ...row,
      status: 'failed',
      error_code: input.error.code,
      error_message: input.error.message,
      finished_at: input.now,
      updated_at: input.now,
    }))
  }

  requeueInterrupted(now: string): number {
    return this.#database.driver.prepare(`
      UPDATE patient_persona_job
      SET status = 'queued', started_at = NULL, updated_at = ?
      WHERE status = 'running'
    `).run(now).changes
  }

  claimNext(
    now: string,
    canResume: (workspaceId: string, taskId: string) => boolean = () => true,
  ): ClaimedPatientPersonaJob | undefined {
    return this.#database.driver.transaction(() => {
      const candidate = this.#queue.next(canResume)
      if (candidate === undefined) return undefined
      const updated = this.#database.driver.prepare(`
        UPDATE patient_persona_job
        SET status = 'running', started_at = ?, updated_at = ?
        WHERE workspace_id = ? AND job_id = ? AND status = 'queued'
      `).run(now, now, candidate.workspace_id, candidate.job_id)
      if (updated.changes !== 1) return undefined
      return {
        ...this.#publicJob({
          ...candidate,
          started_at: now,
          status: 'running',
          updated_at: now,
        }),
        actorContext: parseActorContext(JSON.parse(candidate.actor_context_json)),
        createdByActorId: candidate.created_by_actor_id,
        model: candidate.model_id,
        status: 'running' as const,
      }
    })()
  }

  succeed(
    job: ClaimedPatientPersonaJob,
    input: {
      content: PatientPersonaContent
      inputHash: string
      model: string
      outputHash: string
      promptHash: string
      promptVersion: string
    },
    now: string,
  ): { job: PatientPersonaJob; revision: PatientPersonaRevision; syntheticCase: SyntheticCaseInstance } {
    return this.#database.driver.transaction(() => {
      const nextRevision = z.object({ revision: z.number().int().positive() }).parse(
        this.#database.driver.prepare(`
          SELECT coalesce(MAX(revision), 0) + 1 AS revision
          FROM patient_persona_revision
          WHERE workspace_id = ? AND case_id = ?
        `).get(job.workspaceId, job.caseId),
      ).revision
      const revision = patientPersonaRevisionSchema.parse({
        caseId: job.caseId,
        content: input.content,
        createdAt: now,
        inputHash: input.inputHash,
        model: input.model,
        outputHash: input.outputHash,
        promptHash: input.promptHash,
        promptVersion: input.promptVersion,
        revision: nextRevision,
        workspaceId: job.workspaceId,
      })
      this.#database.driver.prepare(`
        INSERT INTO patient_persona_revision (
          workspace_id, case_id, revision, content_json, model_id,
          prompt_version, prompt_hash, input_hash, output_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        revision.workspaceId,
        revision.caseId,
        revision.revision,
        JSON.stringify(revision.content),
        revision.model,
        revision.promptVersion,
        revision.promptHash,
        revision.inputHash,
        revision.outputHash,
        revision.createdAt,
      )
      const caseUpdate = this.#database.driver.prepare(`
        UPDATE synthetic_case_instance
        SET active_brief_revision = coalesce(active_brief_revision, ?),
          status = CASE WHEN status = 'brief-pending' THEN 'brief-ready' ELSE status END,
          revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND case_id = ?
          AND status IN ('brief-pending', 'brief-ready')
      `).run(nextRevision, now, job.workspaceId, job.caseId)
      if (caseUpdate.changes !== 1) throw new Error('The Synthetic Case cannot accept a Brief')
      const jobUpdate = this.#database.driver.prepare(`
        UPDATE patient_persona_job
        SET status = 'succeeded', result_revision = ?, error_code = NULL,
          error_message = NULL, finished_at = ?, updated_at = ?
        WHERE workspace_id = ? AND job_id = ? AND status = 'running'
      `).run(nextRevision, now, now, job.workspaceId, job.jobId)
      if (jobUpdate.changes !== 1) throw new Error('The Patient Persona job is no longer running')
      return {
        job: this.get(job.workspaceId, job.jobId)!,
        revision,
        syntheticCase: this.#cases.get(job.workspaceId, job.caseId)!,
      }
    })()
  }

  fail(
    job: ClaimedPatientPersonaJob,
    error: { code: string; message: string },
    now: string,
  ): PatientPersonaJob {
    const update = this.#database.driver.prepare(`
      UPDATE patient_persona_job
      SET status = 'failed', error_code = ?, error_message = ?,
        finished_at = ?, updated_at = ?
      WHERE workspace_id = ? AND job_id = ? AND status = 'running'
    `).run(error.code, error.message, now, now, job.workspaceId, job.jobId)
    if (update.changes !== 1) throw new Error('The Patient Persona job is no longer running')
    return this.get(job.workspaceId, job.jobId)!
  }

  requeue(job: ClaimedPatientPersonaJob, now: string): PatientPersonaJob {
    const update = this.#database.driver.prepare(`
      UPDATE patient_persona_job
      SET status = 'queued', started_at = NULL, updated_at = ?
      WHERE workspace_id = ? AND job_id = ? AND status = 'running'
    `).run(now, job.workspaceId, job.jobId)
    if (update.changes !== 1) throw new Error('The Patient Persona job is no longer running')
    return this.get(job.workspaceId, job.jobId)!
  }

  listRevisions(workspaceId: string, caseId: string) {
    const syntheticCase = this.#cases.get(workspaceId, caseId)
    if (syntheticCase === undefined) return undefined
    const rows = z.array(revisionRowSchema).parse(this.#database.driver.prepare(`
      SELECT workspace_id, case_id, revision, content_json, model_id,
        prompt_version, prompt_hash, input_hash, output_hash, created_at
      FROM patient_persona_revision
      WHERE workspace_id = ? AND case_id = ?
      ORDER BY revision DESC
    `).all(workspaceId, caseId))
    return patientPersonaRevisionListSchema.parse({
      activeRevision: syntheticCase.activeBriefRevision,
      items: rows.map(row => this.#mapRevision(row)),
    })
  }

  getRevision(
    workspaceId: string,
    caseId: string,
    revision: number,
  ): PatientPersonaRevision | undefined {
    const row = this.#database.driver.prepare(`
      SELECT workspace_id, case_id, revision, content_json, model_id,
        prompt_version, prompt_hash, input_hash, output_hash, created_at
      FROM patient_persona_revision
      WHERE workspace_id = ? AND case_id = ? AND revision = ?
    `).get(workspaceId, caseId, revision)
    return row === undefined ? undefined : this.#mapRevision(revisionRowSchema.parse(row))
  }

  selectRevision(input: {
    personaRevision: number
    caseId: string
    expectedCaseRevision: number
    now: string
    workspaceId: string
  }): SyntheticCaseInstance | undefined {
    const exists = this.#database.driver.prepare(`
      SELECT 1 AS present FROM patient_persona_revision
      WHERE workspace_id = ? AND case_id = ? AND revision = ?
    `).get(input.workspaceId, input.caseId, input.personaRevision)
    if (exists === undefined) return undefined
    const update = this.#database.driver.prepare(`
      UPDATE synthetic_case_instance
      SET active_brief_revision = ?, status = 'brief-ready',
        revision = revision + 1, updated_at = ?
      WHERE workspace_id = ? AND case_id = ? AND revision = ?
        AND status IN ('brief-pending', 'brief-ready')
    `).run(
      input.personaRevision,
      input.now,
      input.workspaceId,
      input.caseId,
      input.expectedCaseRevision,
    )
    return update.changes === 1 ? this.#cases.get(input.workspaceId, input.caseId) : undefined
  }

  createRevision(input: {
    caseId: string
    content: PatientPersonaContent
    createdAt: string
    inputHash: string
    model: string
    outputHash: string
    promptHash: string
    promptVersion: string
    workspaceId: string
  }): PatientPersonaRevision {
    return this.#database.driver.transaction(() => {
      const nextRevision = z.object({ revision: z.number().int().positive() }).parse(
        this.#database.driver.prepare(`
          SELECT coalesce(MAX(revision), 0) + 1 AS revision
          FROM patient_persona_revision
          WHERE workspace_id = ? AND case_id = ?
        `).get(input.workspaceId, input.caseId),
      ).revision
      const revision = patientPersonaRevisionSchema.parse({
        caseId: input.caseId,
        content: input.content,
        createdAt: input.createdAt,
        inputHash: input.inputHash,
        model: input.model,
        outputHash: input.outputHash,
        promptHash: input.promptHash,
        promptVersion: input.promptVersion,
        revision: nextRevision,
        workspaceId: input.workspaceId,
      })
      this.#database.driver.prepare(`
        INSERT INTO patient_persona_revision (
          workspace_id, case_id, revision, content_json, model_id,
          prompt_version, prompt_hash, input_hash, output_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        revision.workspaceId,
        revision.caseId,
        revision.revision,
        JSON.stringify(revision.content),
        revision.model,
        revision.promptVersion,
        revision.promptHash,
        revision.inputHash,
        revision.outputHash,
        revision.createdAt,
      )
      return revision
    })()
  }

  listActiveJobIds(workspaceId: string): string[] {
    const rows = z.array(z.object({ job_id: z.string() })).parse(
      this.#database.driver.prepare(`
        SELECT job_id
        FROM patient_persona_job
        WHERE workspace_id = ? AND status IN ('queued', 'running')
      `).all(workspaceId),
    )
    return rows.map(row => row.job_id)
  }

  #publicJob(row: z.infer<typeof jobRowSchema>): PatientPersonaJob {
    return patientPersonaJobSchema.parse({
      caseId: row.case_id,
      createdAt: row.created_at,
      error: row.error_code === null || row.error_message === null
        ? null
        : { code: row.error_code, message: row.error_message },
      finishedAt: row.finished_at,
      jobId: row.job_id,
      resultRevision: row.result_revision,
      startedAt: row.started_at,
      status: row.status,
      updatedAt: row.updated_at,
      workspaceId: row.workspace_id,
    })
  }

  #mapRevision(row: z.infer<typeof revisionRowSchema>): PatientPersonaRevision {
    return patientPersonaRevisionSchema.parse({
      caseId: row.case_id,
      content: JSON.parse(row.content_json),
      createdAt: row.created_at,
      inputHash: row.input_hash,
      model: row.model_id,
      outputHash: row.output_hash,
      promptHash: row.prompt_hash,
      promptVersion: row.prompt_version,
      revision: row.revision,
      workspaceId: row.workspace_id,
    })
  }
}
