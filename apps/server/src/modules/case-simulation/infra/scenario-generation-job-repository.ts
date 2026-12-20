import { actorKindSchema } from '@clinmesh/contracts/his'
import {
  scenarioGenerationJobSchema,
  scenarioGenerationRequestSchema,
  type ScenarioGenerationJob,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'

const scenarioGenerationJobRowSchema = z.object({
  actor_context_json: z.string(),
  case_ids_json: z.string(),
  created_at: z.iso.datetime({ offset: true }),
  created_by_actor_id: z.string().min(1),
  error_code: z.string().min(1).nullable(),
  error_message: z.string().min(1).nullable(),
  finished_at: z.iso.datetime({ offset: true }).nullable(),
  job_id: z.string().min(1),
  profile_ids_json: z.string(),
  request_json: z.string(),
  started_at: z.iso.datetime({ offset: true }).nullable(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  updated_at: z.iso.datetime({ offset: true }),
  warning_code: z.string().min(1).nullable(),
  warning_message: z.string().min(1).nullable(),
  workspace_id: z.string().min(1),
}).strict()

type ScenarioGenerationJobRow = z.infer<typeof scenarioGenerationJobRowSchema>

const selectJob = `
  SELECT workspace_id, job_id, request_json, status, actor_context_json,
    result_profile_ids_json AS profile_ids_json,
    result_case_ids_json AS case_ids_json,
    error_code, error_message, created_by_actor_id, created_at, started_at,
    finished_at, updated_at, warning_code, warning_message
  FROM scenario_generation_job
`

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

export interface ClaimedScenarioGenerationJob extends ScenarioGenerationJob {
  actorContext: ActorContext
  createdByActorId: string
  status: 'running'
}

function publicJob(job: ClaimedScenarioGenerationJob): ScenarioGenerationJob {
  return {
    caseIds: job.caseIds,
    createdAt: job.createdAt,
    error: job.error,
    finishedAt: job.finishedAt,
    jobId: job.jobId,
    profileIds: job.profileIds,
    request: job.request,
    startedAt: job.startedAt,
    status: job.status,
    updatedAt: job.updatedAt,
    warning: job.warning,
    workspaceId: job.workspaceId,
  }
}

/**
 * Persists legacy `scenario_generation_job` records for explicit test-provider
 * fixture loading only; production runtime has retired the Synthea polling loop.
 */
export class ScenarioGenerationJobRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  create(job: ScenarioGenerationJob, context: ActorContext): void {
    const actorContext = parseActorContext(context)
    if (actorContext.workspaceId !== job.workspaceId) {
      throw new Error('Scenario generation job Actor Context belongs to another Workspace')
    }
    this.#database.driver.prepare(`
      INSERT INTO scenario_generation_job (
        workspace_id, job_id, request_json, status,
        result_profile_ids_json, result_case_ids_json,
        error_code, error_message, created_by_actor_id, actor_context_json,
        created_at, started_at, finished_at, updated_at
      ) VALUES (?, ?, ?, 'queued', '[]', '[]', NULL, NULL, ?, ?, ?, NULL, NULL, ?)
    `).run(
      job.workspaceId,
      job.jobId,
      JSON.stringify(job.request),
      context.actorId,
      JSON.stringify(actorContext),
      job.createdAt,
      job.updatedAt,
    )
  }

  get(workspaceId: string, jobId: string): ScenarioGenerationJob | undefined {
    const result = this.#database.driver.prepare(`${selectJob}
      WHERE workspace_id = ? AND job_id = ?
    `).get(workspaceId, jobId)
    return result === undefined ? undefined : this.#map(scenarioGenerationJobRowSchema.parse(result))
  }

  requeueInterrupted(now: string): number {
    return this.#database.driver.prepare(`
      UPDATE scenario_generation_job
      SET status = 'queued', started_at = NULL, updated_at = ?
      WHERE status = 'running'
    `).run(now).changes
  }

  claimNext(now: string): ClaimedScenarioGenerationJob | undefined {
    const claim = this.#database.driver.transaction(() => {
      const result = this.#database.driver.prepare(`${selectJob}
        WHERE status = 'queued'
        ORDER BY created_at, job_id
        LIMIT 1
      `).get()
      if (result === undefined) return undefined
      const candidate = scenarioGenerationJobRowSchema.parse(result)
      const update = this.#database.driver.prepare(`
        UPDATE scenario_generation_job
        SET status = 'running', started_at = ?, updated_at = ?
        WHERE workspace_id = ? AND job_id = ? AND status = 'queued'
      `).run(now, now, candidate.workspace_id, candidate.job_id)
      if (update.changes !== 1) return undefined
      return {
        ...this.#map({
          ...candidate,
          started_at: now,
          status: 'running',
          updated_at: now,
        }),
        actorContext: parseActorContext(JSON.parse(candidate.actor_context_json)),
        createdByActorId: candidate.created_by_actor_id,
        status: 'running' as const,
      }
    })
    return claim()
  }

  complete(
    job: ClaimedScenarioGenerationJob,
    results: { caseIds: string[]; profileIds: string[] },
    now: string,
  ): ScenarioGenerationJob {
    const completed = scenarioGenerationJobSchema.parse({
      ...publicJob(job),
      caseIds: results.caseIds,
      error: null,
      finishedAt: now,
      profileIds: results.profileIds,
      status: 'succeeded',
      updatedAt: now,
    })
    const update = this.#database.driver.prepare(`
      UPDATE scenario_generation_job
      SET status = 'succeeded', result_profile_ids_json = ?, result_case_ids_json = ?,
        finished_at = ?, updated_at = ?
      WHERE workspace_id = ? AND job_id = ? AND status = 'running'
    `).run(
      JSON.stringify(results.profileIds),
      JSON.stringify(results.caseIds),
      now,
      now,
      job.workspaceId,
      job.jobId,
    )
    if (update.changes !== 1) throw new Error('The Scenario generation job is no longer running')
    return completed
  }

  fail(
    job: ClaimedScenarioGenerationJob,
    error: { code: string; message: string },
    now: string,
  ): ScenarioGenerationJob {
    const failed = scenarioGenerationJobSchema.parse({
      ...publicJob(job),
      error,
      finishedAt: now,
      status: 'failed',
      updatedAt: now,
    })
    const update = this.#database.driver.prepare(`
      UPDATE scenario_generation_job
      SET status = 'failed', error_code = ?, error_message = ?, finished_at = ?, updated_at = ?
      WHERE workspace_id = ? AND job_id = ? AND status = 'running'
    `).run(error.code, error.message, now, now, job.workspaceId, job.jobId)
    if (update.changes !== 1) throw new Error('The Scenario generation job is no longer running')
    return failed
  }

  requeue(job: ClaimedScenarioGenerationJob, now: string): ScenarioGenerationJob {
    const queued = scenarioGenerationJobSchema.parse({
      ...publicJob(job),
      startedAt: null,
      status: 'queued',
      updatedAt: now,
    })
    const update = this.#database.driver.prepare(`
      UPDATE scenario_generation_job
      SET status = 'queued', started_at = NULL, updated_at = ?
      WHERE workspace_id = ? AND job_id = ? AND status = 'running'
    `).run(now, job.workspaceId, job.jobId)
    if (update.changes !== 1) throw new Error('The Scenario generation job is no longer running')
    return queued
  }

  recordWarning(
    workspaceId: string,
    jobId: string,
    warning: { code: string; message: string },
    now: string,
  ): ScenarioGenerationJob {
    const update = this.#database.driver.prepare(`
      UPDATE scenario_generation_job
      SET warning_code = ?, warning_message = ?, updated_at = ?
      WHERE workspace_id = ? AND job_id = ? AND status = 'succeeded'
    `).run(warning.code, warning.message, now, workspaceId, jobId)
    if (update.changes !== 1) throw new Error('Only a succeeded Scenario generation job can carry a warning')
    return this.get(workspaceId, jobId)!
  }

  #map(row: ScenarioGenerationJobRow): ScenarioGenerationJob {
    return scenarioGenerationJobSchema.parse({
      caseIds: JSON.parse(row.case_ids_json),
      createdAt: row.created_at,
      error: row.error_code === null || row.error_message === null
        ? null
        : { code: row.error_code, message: row.error_message },
      finishedAt: row.finished_at,
      jobId: row.job_id,
      profileIds: JSON.parse(row.profile_ids_json),
      request: scenarioGenerationRequestSchema.parse(JSON.parse(row.request_json)),
      startedAt: row.started_at,
      status: row.status,
      updatedAt: row.updated_at,
      warning: row.warning_code === null || row.warning_message === null
        ? null
        : { code: row.warning_code, message: row.warning_message },
      workspaceId: row.workspace_id,
    })
  }
}
