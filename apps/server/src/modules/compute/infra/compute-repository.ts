import {
  DEFAULT_COMPUTE_TRUST_PROFILE,
  computeAttemptStatusSchema,
  computeJobAttemptSchema,
  computeJobKindSchema,
  computeJobRecordSchema,
  computeJobSpecSchema,
  computeJobStatusSchema,
  computeProviderKindSchema,
  computePublishStatusSchema,
  computeTrustProfileConfigSchema,
  computeTrustProfileSchema,
  computeVerificationReportSchema,
  type ComputeAttemptStatus,
  type ComputeJobAttempt,
  type ComputeJobRecord,
  type ComputeJobSpec,
  type ComputeJobStatus,
  type ComputeProviderKind,
  type ComputePublishStatus,
  type ComputeTrustProfileConfig,
  type ComputeVerificationReport,
  type ListComputeJobsQuery,
  type UpdateComputeConfigRequest,
} from '@clinmesh/contracts/compute-job'
import { assetVersionRefSchema, type AssetVersionRef } from '@clinmesh/contracts/data-foundation'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const assetVersionRefArraySchema = z.array(assetVersionRefSchema)

const computeJobRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  idempotency_key: z.string(),
  kind: z.string(),
  provider_kind: z.string(),
  title: z.string(),
  spec_json: z.string(),
  status: z.string(),
  publish_status: z.string(),
  verification_report_json: z.string().nullable(),
  published_asset_refs_json: z.string().nullable(),
  error_code: z.string().nullable(),
  error_message: z.string().nullable(),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  completed_at: z.string().nullable(),
})
type ComputeJobRow = z.infer<typeof computeJobRowSchema>

const computeJobAttemptRowSchema = z.object({
  id: z.string(),
  job_id: z.string(),
  attempt_number: z.number(),
  provider_kind: z.string(),
  status: z.string(),
  pid: z.number().nullable(),
  exit_code: z.number().nullable(),
  work_dir: z.string(),
  stdout_path: z.string().nullable(),
  stderr_path: z.string().nullable(),
  started_at: z.string(),
  finished_at: z.string().nullable(),
  error_message: z.string().nullable(),
})
type ComputeJobAttemptRow = z.infer<typeof computeJobAttemptRowSchema>

const computeJobLeaseRowSchema = z.object({
  job_id: z.string(),
  lease_owner: z.string(),
  lease_version: z.number(),
  leased_until: z.string(),
  updated_at: z.string(),
})
type ComputeJobLeaseRow = z.infer<typeof computeJobLeaseRowSchema>

const computeProviderConfigRowSchema = z.object({
  workspace_id: z.string(),
  trust_profile: z.string(),
  uv_binary: z.string().nullable(),
  container_runtime: z.string().nullable(),
  updated_by: z.string().nullable(),
  updated_at: z.string(),
})
type ComputeProviderConfigRow = z.infer<typeof computeProviderConfigRowSchema>

export interface ComputeJobLeaseRecord {
  readonly jobId: string
  readonly leaseOwner: string
  readonly leaseVersion: number
  readonly leasedUntil: string
  readonly updatedAt: string
}

function parseOptionalRow<T>(raw: unknown, schema: z.ZodType<T>): T | undefined {
  return raw === undefined ? undefined : schema.parse(raw)
}

function parseRowArray<T>(raw: unknown, schema: z.ZodType<T>): T[] {
  return z.array(schema).parse(raw)
}

function mapAttemptRow(row: ComputeJobAttemptRow): ComputeJobAttempt {
  return computeJobAttemptSchema.parse({
    id: row.id,
    jobId: row.job_id,
    attemptNumber: row.attempt_number,
    providerKind: computeProviderKindSchema.parse(row.provider_kind),
    status: computeAttemptStatusSchema.parse(row.status),
    ...(row.pid !== null ? { pid: row.pid } : {}),
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    workDir: row.work_dir,
    ...(row.stdout_path !== null ? { stdoutPath: row.stdout_path } : {}),
    ...(row.stderr_path !== null ? { stderrPath: row.stderr_path } : {}),
    startedAt: row.started_at,
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
    ...(row.error_message !== null ? { errorMessage: row.error_message } : {}),
  })
}

function mapJobRow(row: ComputeJobRow, latestAttempt?: ComputeJobAttempt): ComputeJobRecord {
  const spec = computeJobSpecSchema.parse(JSON.parse(row.spec_json))
  const verificationReport = row.verification_report_json !== null
    ? computeVerificationReportSchema.parse(JSON.parse(row.verification_report_json))
    : undefined
  const publishedAssetRefs = row.published_asset_refs_json !== null
    ? assetVersionRefArraySchema.parse(JSON.parse(row.published_asset_refs_json))
    : []

  return computeJobRecordSchema.parse({
    id: row.id,
    workspaceId: row.workspace_id,
    idempotencyKey: row.idempotency_key,
    kind: computeJobKindSchema.parse(row.kind),
    providerKind: computeProviderKindSchema.parse(row.provider_kind),
    title: row.title,
    spec,
    status: computeJobStatusSchema.parse(row.status),
    publishStatus: computePublishStatusSchema.parse(row.publish_status),
    ...(verificationReport !== undefined ? { verificationReport } : {}),
    publishedAssetRefs,
    ...(row.error_code !== null ? { errorCode: row.error_code } : {}),
    ...(row.error_message !== null ? { errorMessage: row.error_message } : {}),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    ...(latestAttempt !== undefined ? { latestAttempt } : {}),
  })
}

function mapLeaseRow(row: ComputeJobLeaseRow): ComputeJobLeaseRecord {
  return {
    jobId: row.job_id,
    leaseOwner: row.lease_owner,
    leaseVersion: row.lease_version,
    leasedUntil: row.leased_until,
    updatedAt: row.updated_at,
  }
}

function mapConfigRow(row: ComputeProviderConfigRow): ComputeTrustProfileConfig {
  return computeTrustProfileConfigSchema.parse({
    workspaceId: row.workspace_id,
    trustProfile: computeTrustProfileSchema.parse(row.trust_profile),
    ...(row.uv_binary !== null ? { uvBinary: row.uv_binary } : {}),
    ...(row.container_runtime !== null ? { containerRuntime: row.container_runtime } : {}),
    ...(row.updated_by !== null ? { updatedBy: row.updated_by } : {}),
    updatedAt: row.updated_at,
  })
}

export interface ComputeJobStatePatch {
  readonly status?: ComputeJobStatus
  readonly publishStatus?: ComputePublishStatus
  readonly verificationReport?: ComputeVerificationReport
  readonly publishedAssetRefs?: readonly AssetVersionRef[]
  readonly errorCode?: string | null
  readonly errorMessage?: string | null
  readonly completedAt?: string | null
  readonly updatedAt: string
}

export interface ComputeAttemptPatch {
  readonly status?: ComputeAttemptStatus
  readonly pid?: number | null
  readonly exitCode?: number | null
  readonly finishedAt?: string | null
  readonly errorMessage?: string | null
}

/**
 * Single-module SQLite repository exclusively owning:
 * `compute_job`, `compute_job_attempt`, `compute_job_lease`, and `compute_provider_config`.
 */
export class ComputeRepository {
  readonly #db: ClinMeshDatabase['driver']

  constructor(database: ClinMeshDatabase) {
    this.#db = database.driver
  }

  // ── Provider & Trust Profile Config ────────────────────────────────────────

  getProviderConfig(workspaceId: string, nowIso = new Date().toISOString()): ComputeTrustProfileConfig {
    const row = parseOptionalRow(
      this.#db
        .prepare(
          `SELECT workspace_id, trust_profile, uv_binary, container_runtime, updated_by, updated_at
           FROM compute_provider_config
           WHERE workspace_id = ?`,
        )
        .get(workspaceId),
      computeProviderConfigRowSchema,
    )

    if (row !== undefined) {
      return mapConfigRow(row)
    }

    return computeTrustProfileConfigSchema.parse({
      workspaceId,
      trustProfile: DEFAULT_COMPUTE_TRUST_PROFILE,
      updatedAt: nowIso,
    })
  }

  upsertProviderConfig(
    workspaceId: string,
    input: UpdateComputeConfigRequest,
    updatedBy: string,
    nowIso = new Date().toISOString(),
  ): ComputeTrustProfileConfig {
    const existing = parseOptionalRow(
      this.#db
        .prepare(
          `SELECT workspace_id, trust_profile, uv_binary, container_runtime, updated_by, updated_at
           FROM compute_provider_config
           WHERE workspace_id = ?`,
        )
        .get(workspaceId),
      computeProviderConfigRowSchema,
    )

    const nextUvBinary = input.uvBinary === undefined
      ? (existing?.uv_binary ?? null)
      : input.uvBinary
    const nextContainerRuntime = input.containerRuntime === undefined
      ? (existing?.container_runtime ?? null)
      : input.containerRuntime

    this.#db
      .prepare(
        `INSERT INTO compute_provider_config (
           workspace_id, trust_profile, uv_binary, container_runtime, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id) DO UPDATE SET
           trust_profile = excluded.trust_profile,
           uv_binary = excluded.uv_binary,
           container_runtime = excluded.container_runtime,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        workspaceId,
        input.trustProfile,
        nextUvBinary,
        nextContainerRuntime,
        updatedBy,
        nowIso,
      )

    return this.getProviderConfig(workspaceId, nowIso)
  }

  // ── Compute Jobs ───────────────────────────────────────────────────────────

  findJobByIdempotencyKey(workspaceId: string, idempotencyKey: string): ComputeJobRecord | undefined {
    const row = parseOptionalRow(
      this.#db
        .prepare(
          `SELECT * FROM compute_job
           WHERE workspace_id = ? AND idempotency_key = ?`,
        )
        .get(workspaceId, idempotencyKey),
      computeJobRowSchema,
    )
    if (row === undefined) return undefined
    return mapJobRow(row, this.getLatestAttempt(row.id))
  }

  createJobIdempotent(input: {
    readonly id: string
    readonly workspaceId: string
    readonly spec: ComputeJobSpec
    readonly status: ComputeJobStatus
    readonly createdBy: string
    readonly nowIso: string
  }): { readonly job: ComputeJobRecord; readonly created: boolean } {
    const tx = this.#db.transaction(() => {
      const existing = parseOptionalRow(
        this.#db
          .prepare(
            `SELECT * FROM compute_job
             WHERE workspace_id = ? AND idempotency_key = ?`,
          )
          .get(input.workspaceId, input.spec.idempotencyKey),
        computeJobRowSchema,
      )

      if (existing !== undefined) {
        return {
          job: mapJobRow(existing, this.getLatestAttempt(existing.id)),
          created: false,
        }
      }

      const specJson = JSON.stringify(input.spec)
      this.#db
        .prepare(
          `INSERT INTO compute_job (
             id, workspace_id, idempotency_key, kind, provider_kind, title,
             spec_json, status, publish_status, verification_report_json,
             published_asset_refs_json, error_code, error_message,
             created_by, created_at, updated_at, completed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unverified', NULL, '[]', NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          input.id,
          input.workspaceId,
          input.spec.idempotencyKey,
          input.spec.kind,
          input.spec.providerKind,
          input.spec.title,
          specJson,
          input.status,
          input.createdBy,
          input.nowIso,
          input.nowIso,
        )

      const inserted = computeJobRowSchema.parse(
        this.#db
          .prepare('SELECT * FROM compute_job WHERE id = ?')
          .get(input.id),
      )
      return {
        job: mapJobRow(inserted),
        created: true,
      }
    })
    return tx.immediate()
  }

  getJob(workspaceId: string, jobId: string): ComputeJobRecord | undefined {
    const row = parseOptionalRow(
      this.#db
        .prepare(
          `SELECT * FROM compute_job
           WHERE workspace_id = ? AND id = ?`,
        )
        .get(workspaceId, jobId),
      computeJobRowSchema,
    )
    if (row === undefined) return undefined
    return mapJobRow(row, this.getLatestAttempt(row.id))
  }

  getJobById(jobId: string): ComputeJobRecord | undefined {
    const row = parseOptionalRow(
      this.#db
        .prepare('SELECT * FROM compute_job WHERE id = ?')
        .get(jobId),
      computeJobRowSchema,
    )
    if (row === undefined) return undefined
    return mapJobRow(row, this.getLatestAttempt(row.id))
  }

  listJobs(
    workspaceId: string,
    query?: ListComputeJobsQuery,
    options?: { readonly createdBy?: string },
  ): ComputeJobRecord[] {
    const conditions = ['workspace_id = ?']
    const params: unknown[] = [workspaceId]
    if (options?.createdBy !== undefined) {
      conditions.push('created_by = ?')
      params.push(options.createdBy)
    }
    if (query?.status !== undefined) {
      conditions.push('status = ?')
      params.push(query.status)
    }
    if (query?.kind !== undefined) {
      conditions.push('kind = ?')
      params.push(query.kind)
    }
    if (query?.providerKind !== undefined) {
      conditions.push('provider_kind = ?')
      params.push(query.providerKind)
    }
    const limit = query?.limit ?? 50
    params.push(limit)

    const rows = parseRowArray(
      this.#db
        .prepare(
          `SELECT * FROM compute_job
           WHERE ${conditions.join(' AND ')}
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(...params),
      computeJobRowSchema,
    )

    return rows.map(row => mapJobRow(row, this.getLatestAttempt(row.id)))
  }

  #buildJobUpdateSets(patch: ComputeJobStatePatch): { readonly sets: string[]; readonly params: unknown[] } {
    const sets: string[] = ['updated_at = ?']
    const params: unknown[] = [patch.updatedAt]

    if (patch.status !== undefined) {
      sets.push('status = ?')
      params.push(patch.status)
    }
    if (patch.publishStatus !== undefined) {
      sets.push('publish_status = ?')
      params.push(patch.publishStatus)
    }
    if (patch.verificationReport !== undefined) {
      sets.push('verification_report_json = ?')
      params.push(JSON.stringify(patch.verificationReport))
    }
    if (patch.publishedAssetRefs !== undefined) {
      sets.push('published_asset_refs_json = ?')
      params.push(JSON.stringify(patch.publishedAssetRefs))
    }
    if (patch.errorCode !== undefined) {
      sets.push('error_code = ?')
      params.push(patch.errorCode)
    }
    if (patch.errorMessage !== undefined) {
      sets.push('error_message = ?')
      params.push(patch.errorMessage)
    }
    if (patch.completedAt !== undefined) {
      sets.push('completed_at = ?')
      params.push(patch.completedAt)
    }

    return { sets, params }
  }

  updateJobState(jobId: string, patch: ComputeJobStatePatch): ComputeJobRecord | undefined {
    const { sets, params } = this.#buildJobUpdateSets(patch)
    params.push(jobId)
    this.#db
      .prepare(`UPDATE compute_job SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params)

    return this.getJobById(jobId)
  }

  /**
   * Conditionally updates a compute job ONLY when it has NOT entered a terminal state
   * (`cancelled`, `completed`, `failed`), preventing cancel-resurrection races.
   */
  updateJobStateIfActive(
    jobId: string,
    patch: ComputeJobStatePatch,
  ): { readonly updated: boolean; readonly job: ComputeJobRecord | undefined } {
    const { sets, params } = this.#buildJobUpdateSets(patch)
    params.push(jobId)
    const result = this.#db
      .prepare(
        `UPDATE compute_job
         SET ${sets.join(', ')}
         WHERE id = ? AND status NOT IN ('cancelled', 'completed', 'failed')`,
      )
      .run(...params)

    return {
      updated: result.changes === 1,
      job: this.getJobById(jobId),
    }
  }

  /**
   * Atomically transitions `publish_status` from `'verified'` to `'published'`,
   * preventing duplicate concurrent publication.
   */
  markJobPublishedAtomically(
    jobId: string,
    patch: {
      readonly publishedAssetRefs: readonly AssetVersionRef[]
      readonly verificationReport: ComputeVerificationReport
      readonly updatedAt: string
    },
  ): { readonly transitioned: boolean; readonly job: ComputeJobRecord | undefined } {
    const result = this.#db
      .prepare(
        `UPDATE compute_job
         SET publish_status = 'published',
             published_asset_refs_json = ?,
             verification_report_json = ?,
             updated_at = ?
         WHERE id = ? AND publish_status = 'verified'`,
      )
      .run(
        JSON.stringify(patch.publishedAssetRefs),
        JSON.stringify(patch.verificationReport),
        patch.updatedAt,
        jobId,
      )

    return {
      transitioned: result.changes === 1,
      job: this.getJobById(jobId),
    }
  }

  // ── Attempts ───────────────────────────────────────────────────────────────

  createAttempt(input: {
    readonly id: string
    readonly jobId: string
    readonly attemptNumber: number
    readonly providerKind: ComputeProviderKind
    readonly status: ComputeAttemptStatus
    readonly workDir: string
    readonly stdoutPath: string
    readonly stderrPath: string
    readonly startedAt: string
  }): ComputeJobAttempt {
    this.#db
      .prepare(
        `INSERT INTO compute_job_attempt (
           id, job_id, attempt_number, provider_kind, status,
           pid, exit_code, work_dir, stdout_path, stderr_path,
           started_at, finished_at, error_message
         ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        input.id,
        input.jobId,
        input.attemptNumber,
        input.providerKind,
        input.status,
        input.workDir,
        input.stdoutPath,
        input.stderrPath,
        input.startedAt,
      )
    const row = computeJobAttemptRowSchema.parse(
      this.#db
        .prepare('SELECT * FROM compute_job_attempt WHERE id = ?')
        .get(input.id),
    )
    return mapAttemptRow(row)
  }

  #buildAttemptUpdateSets(patch: ComputeAttemptPatch): { readonly sets: string[]; readonly params: unknown[] } {
    const sets: string[] = []
    const params: unknown[] = []
    if (patch.status !== undefined) {
      sets.push('status = ?')
      params.push(patch.status)
    }
    if (patch.pid !== undefined) {
      sets.push('pid = ?')
      params.push(patch.pid)
    }
    if (patch.exitCode !== undefined) {
      sets.push('exit_code = ?')
      params.push(patch.exitCode)
    }
    if (patch.finishedAt !== undefined) {
      sets.push('finished_at = ?')
      params.push(patch.finishedAt)
    }
    if (patch.errorMessage !== undefined) {
      sets.push('error_message = ?')
      params.push(patch.errorMessage)
    }
    return { sets, params }
  }

  updateAttempt(attemptId: string, patch: ComputeAttemptPatch): ComputeJobAttempt | undefined {
    const { sets, params } = this.#buildAttemptUpdateSets(patch)
    if (sets.length === 0) {
      const existing = parseOptionalRow(
        this.#db
          .prepare('SELECT * FROM compute_job_attempt WHERE id = ?')
          .get(attemptId),
        computeJobAttemptRowSchema,
      )
      return existing !== undefined ? mapAttemptRow(existing) : undefined
    }
    params.push(attemptId)
    this.#db
      .prepare(`UPDATE compute_job_attempt SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params)

    const updated = parseOptionalRow(
      this.#db
        .prepare('SELECT * FROM compute_job_attempt WHERE id = ?')
        .get(attemptId),
      computeJobAttemptRowSchema,
    )
    return updated !== undefined ? mapAttemptRow(updated) : undefined
  }

  updateAttemptIfActive(
    attemptId: string,
    patch: ComputeAttemptPatch,
  ): { readonly updated: boolean; readonly attempt: ComputeJobAttempt | undefined } {
    const { sets, params } = this.#buildAttemptUpdateSets(patch)
    if (sets.length === 0) {
      const existing = parseOptionalRow(
        this.#db
          .prepare('SELECT * FROM compute_job_attempt WHERE id = ?')
          .get(attemptId),
        computeJobAttemptRowSchema,
      )
      return { updated: false, attempt: existing !== undefined ? mapAttemptRow(existing) : undefined }
    }
    params.push(attemptId)
    const result = this.#db
      .prepare(
        `UPDATE compute_job_attempt
         SET ${sets.join(', ')}
         WHERE id = ? AND status NOT IN ('cancelled', 'completed', 'failed')`,
      )
      .run(...params)

    const updated = parseOptionalRow(
      this.#db
        .prepare('SELECT * FROM compute_job_attempt WHERE id = ?')
        .get(attemptId),
      computeJobAttemptRowSchema,
    )
    return {
      updated: result.changes === 1,
      attempt: updated !== undefined ? mapAttemptRow(updated) : undefined,
    }
  }

  listAttempts(jobId: string): ComputeJobAttempt[] {
    const rows = parseRowArray(
      this.#db
        .prepare(
          `SELECT * FROM compute_job_attempt
           WHERE job_id = ?
           ORDER BY attempt_number ASC`,
        )
        .all(jobId),
      computeJobAttemptRowSchema,
    )
    return rows.map(mapAttemptRow)
  }

  getLatestAttempt(jobId: string): ComputeJobAttempt | undefined {
    const row = parseOptionalRow(
      this.#db
        .prepare(
          `SELECT * FROM compute_job_attempt
           WHERE job_id = ?
           ORDER BY attempt_number DESC
           LIMIT 1`,
        )
        .get(jobId),
      computeJobAttemptRowSchema,
    )
    return row !== undefined ? mapAttemptRow(row) : undefined
  }

  // ── Leases & Crash Recovery ────────────────────────────────────────────────

  acquireOrRenewLease(input: {
    readonly jobId: string
    readonly leaseOwner: string
    readonly leasedUntil: string
    readonly nowIso: string
  }): ComputeJobLeaseRecord {
    const tx = this.#db.transaction(() => {
      const existing = parseOptionalRow(
        this.#db
          .prepare('SELECT * FROM compute_job_lease WHERE job_id = ?')
          .get(input.jobId),
        computeJobLeaseRowSchema,
      )
      const nextVersion = existing !== undefined ? existing.lease_version + 1 : 1
      this.#db
        .prepare(
          `INSERT INTO compute_job_lease (
             job_id, lease_owner, lease_version, leased_until, updated_at
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (job_id) DO UPDATE SET
             lease_owner = excluded.lease_owner,
             lease_version = excluded.lease_version,
             leased_until = excluded.leased_until,
             updated_at = excluded.updated_at`,
        )
        .run(input.jobId, input.leaseOwner, nextVersion, input.leasedUntil, input.nowIso)
      const row = computeJobLeaseRowSchema.parse(
        this.#db
          .prepare('SELECT * FROM compute_job_lease WHERE job_id = ?')
          .get(input.jobId),
      )
      return mapLeaseRow(row)
    })
    return tx.immediate()
  }

  releaseLease(jobId: string): void {
    this.#db.prepare('DELETE FROM compute_job_lease WHERE job_id = ?').run(jobId)
  }

  getLease(jobId: string): ComputeJobLeaseRecord | undefined {
    const row = parseOptionalRow(
      this.#db
        .prepare('SELECT * FROM compute_job_lease WHERE job_id = ?')
        .get(jobId),
      computeJobLeaseRowSchema,
    )
    return row !== undefined ? mapLeaseRow(row) : undefined
  }

  /**
   * Finds jobs in active states (`queued`, `starting`, `running`) whose lease is missing
   * or expired at `nowIso`.
   */
  findOrphanedActiveJobs(nowIso: string): ComputeJobRecord[] {
    const rows = parseRowArray(
      this.#db
        .prepare(
          `SELECT j.*
           FROM compute_job AS j
           LEFT JOIN compute_job_lease AS l ON l.job_id = j.id
           WHERE j.status IN ('queued', 'starting', 'running')
             AND (l.job_id IS NULL OR l.leased_until <= ?)
           ORDER BY j.created_at ASC`,
        )
        .all(nowIso),
      computeJobRowSchema,
    )

    return rows.map(row => mapJobRow(row, this.getLatestAttempt(row.id)))
  }
}
