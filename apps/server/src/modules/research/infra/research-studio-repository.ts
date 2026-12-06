import { randomUUID } from 'node:crypto'
import { RESEARCH_CLINICAL_FIREWALL_NOTICE } from '@clinmesh/contracts/research'
import {
  experimentOutputPayloadSchema,
  independentVerificationReportSchema,
  lockedDatasetEntrySchema,
  researchExperimentStatusSchema,
  researchModelManifestSchema,
  researchModelRegistryStatusSchema,
  researchProjectStatusSchema,
  researchStudyDesignTypeSchema,
  studyFeasibilityReportSchema,
  studyProtocolSchema,
  type CreateResearchProjectRequest,
  type ExperimentOutputPayload,
  type IndependentVerificationReport,
  type LockedDatasetEntry,
  type RegisterResearchModelRequest,
  type ResearchExperiment,
  type ResearchExperimentStatus,
  type ResearchModelRegistryEntry,
  type ResearchModelRegistryStatus,
  type ResearchProject,
  type ResearchProjectStatus,
  type StudyFeasibilityReport,
  type UpdateResearchProjectRequest,
} from '@clinmesh/contracts/research-studio'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { ResearchError } from '../domain/errors.ts'

const projectRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  owner_id: z.string(),
  title: z.string(),
  description: z.string(),
  study_design: z.string(),
  status: z.string(),
  protocol_json: z.string(),
  feasibility_json: z.string().nullable(),
  clinical_firewall_notice: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
})
type ProjectRow = z.infer<typeof projectRowSchema>

const experimentRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  project_id: z.string(),
  experiment_number: z.number(),
  title: z.string(),
  status: z.string(),
  dataset_lock_json: z.string(),
  analysis_script: z.string(),
  pyproject_toml: z.string(),
  uv_lock: z.string(),
  compute_job_id: z.string().nullable(),
  outputs_json: z.string().nullable(),
  verification_json: z.string().nullable(),
  bundle_asset_id: z.string().nullable(),
  bundle_version: z.string().nullable(),
  bundle_blob_key: z.string().nullable(),
  bundle_sha256: z.string().nullable(),
  reproducibility_hash: z.string().nullable(),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
})
type ExperimentRow = z.infer<typeof experimentRowSchema>

const modelRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  project_id: z.string(),
  experiment_id: z.string(),
  model_name: z.string(),
  version: z.string(),
  status: z.string(),
  manifest_json: z.string(),
  artifact_sha256: z.string(),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
})
type ModelRow = z.infer<typeof modelRowSchema>

const projectExpCountRowSchema = z.object({
  project_id: z.string(),
  cnt: z.number(),
})

const countRowSchema = z.object({
  cnt: z.number(),
})

const maxExpNumRowSchema = z.object({
  max_num: z.number().nullable(),
})

const datasetLockArraySchema = z.array(lockedDatasetEntrySchema)

function mapProjectRow(row: ProjectRow, experimentCount: number): ResearchProject {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    title: row.title,
    description: row.description,
    studyDesign: researchStudyDesignTypeSchema.parse(row.study_design),
    status: researchProjectStatusSchema.parse(row.status),
    protocol: studyProtocolSchema.parse(JSON.parse(row.protocol_json)),
    feasibility: row.feasibility_json !== null
      ? studyFeasibilityReportSchema.parse(JSON.parse(row.feasibility_json))
      : null,
    experimentCount,
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapExperimentRow(row: ExperimentRow): ResearchExperiment {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    experimentNumber: row.experiment_number,
    title: row.title,
    status: researchExperimentStatusSchema.parse(row.status),
    datasetLock: datasetLockArraySchema.parse(JSON.parse(row.dataset_lock_json)),
    analysisScript: row.analysis_script,
    pyprojectToml: row.pyproject_toml,
    uvLock: row.uv_lock,
    computeJobId: row.compute_job_id,
    outputs: row.outputs_json !== null
      ? experimentOutputPayloadSchema.parse(JSON.parse(row.outputs_json))
      : null,
    verification: row.verification_json !== null
      ? independentVerificationReportSchema.parse(JSON.parse(row.verification_json))
      : null,
    bundleAssetId: row.bundle_asset_id,
    bundleVersion: row.bundle_version,
    bundleBlobKey: row.bundle_blob_key,
    bundleSha256: row.bundle_sha256,
    reproducibilityHash: row.reproducibility_hash,
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapModelRow(row: ModelRow): ResearchModelRegistryEntry {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    experimentId: row.experiment_id,
    modelName: row.model_name,
    version: row.version,
    status: researchModelRegistryStatusSchema.parse(row.status),
    manifest: researchModelManifestSchema.parse(JSON.parse(row.manifest_json)),
    artifactSha256: row.artifact_sha256,
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Single-module SQLite repository exclusively owning Phase 2 Research Studio tables:
 * `research_project`, `research_experiment`, and `research_model_registry`.
 * All records are workspace-scoped and persist across Epoch resets.
 */
export class ResearchStudioRepository {
  readonly #db: ClinMeshDatabase['driver']

  constructor(database: ClinMeshDatabase) {
    this.#db = database.driver
  }

  // ── Projects ──────────────────────────────────────────────────────────────

  #experimentCountsByProject(workspaceId: string): Map<string, number> {
    const rows = z.array(projectExpCountRowSchema).parse(
      this.#db
        .prepare(
          `SELECT project_id, COUNT(*) AS cnt
           FROM research_experiment
           WHERE workspace_id = ?
           GROUP BY project_id`,
        )
        .all(workspaceId),
    )
    return new Map(rows.map(r => [r.project_id, r.cnt]))
  }

  listProjects(workspaceId: string): ResearchProject[] {
    const rows = z.array(projectRowSchema).parse(
      this.#db
        .prepare(
          `SELECT * FROM research_project
           WHERE workspace_id = ?
           ORDER BY updated_at DESC`,
        )
        .all(workspaceId),
    )
    const counts = this.#experimentCountsByProject(workspaceId)
    return rows.map(row => mapProjectRow(row, counts.get(row.id) ?? 0))
  }

  getProject(workspaceId: string, projectId: string): ResearchProject | undefined {
    const raw = this.#db
      .prepare(
        `SELECT * FROM research_project
         WHERE workspace_id = ? AND id = ?`,
      )
      .get(workspaceId, projectId)
    if (raw === undefined) return undefined
    const row = projectRowSchema.parse(raw)
    const countRow = countRowSchema.parse(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM research_experiment
           WHERE workspace_id = ? AND project_id = ?`,
        )
        .get(workspaceId, projectId),
    )
    return mapProjectRow(row, countRow.cnt)
  }

  createProject(
    workspaceId: string,
    ownerId: string,
    input: CreateResearchProjectRequest,
  ): ResearchProject {
    const protocol = studyProtocolSchema.parse(input.protocol)
    const id = `rproj-${randomUUID().slice(0, 12)}`
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `INSERT INTO research_project (
          id, workspace_id, owner_id, title, description, study_design, status,
          protocol_json, feasibility_json, clinical_firewall_notice, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceId,
        ownerId,
        input.title,
        input.description ?? '',
        protocol.studyDesign,
        JSON.stringify(protocol),
        RESEARCH_CLINICAL_FIREWALL_NOTICE,
        now,
        now,
      )
    return this.getProject(workspaceId, id)!
  }

  updateProject(
    workspaceId: string,
    projectId: string,
    patch: UpdateResearchProjectRequest,
  ): ResearchProject | undefined {
    if (patch.status !== undefined && patch.status !== 'draft' && patch.status !== 'archived') {
      throw new ResearchError(
        'INVALID_PROJECT_STATUS_TRANSITION',
        `项目状态不允许手动切换为 "${patch.status}"，仅支持手动设置为 draft 或 archived。`,
        400,
      )
    }
    const existing = this.getProject(workspaceId, projectId)
    if (!existing) return undefined
    const protocolModified = patch.protocol !== undefined
    const nextProtocol = protocolModified
      ? studyProtocolSchema.parse(patch.protocol)
      : existing.protocol
    const nextStatus: ResearchProjectStatus =
      patch.status ?? (protocolModified && existing.status === 'feasible' ? 'draft' : existing.status)
    const now = new Date().toISOString()
    if (protocolModified) {
      this.#db
        .prepare(
          `UPDATE research_project
           SET title = ?, description = ?, study_design = ?, status = ?,
               protocol_json = ?, feasibility_json = NULL, updated_at = ?
           WHERE workspace_id = ? AND id = ?`,
        )
        .run(
          patch.title ?? existing.title,
          patch.description ?? existing.description,
          nextProtocol.studyDesign,
          nextStatus,
          JSON.stringify(nextProtocol),
          now,
          workspaceId,
          projectId,
        )
    } else {
      this.#db
        .prepare(
          `UPDATE research_project
           SET title = ?, description = ?, study_design = ?, status = ?,
               protocol_json = ?, updated_at = ?
           WHERE workspace_id = ? AND id = ?`,
        )
        .run(
          patch.title ?? existing.title,
          patch.description ?? existing.description,
          nextProtocol.studyDesign,
          nextStatus,
          JSON.stringify(nextProtocol),
          now,
          workspaceId,
          projectId,
        )
    }
    return this.getProject(workspaceId, projectId)
  }

  saveProjectFeasibility(
    workspaceId: string,
    projectId: string,
    report: StudyFeasibilityReport,
  ): ResearchProject | undefined {
    const existing = this.getProject(workspaceId, projectId)
    if (!existing) return undefined
    const nextStatus: ResearchProjectStatus =
      existing.status === 'verified' || existing.status === 'archived'
        ? existing.status
        : report.feasible
          ? 'feasible'
          : 'draft'
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `UPDATE research_project
         SET feasibility_json = ?, status = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(JSON.stringify(report), nextStatus, now, workspaceId, projectId)
    return this.getProject(workspaceId, projectId)
  }

  markProjectStatus(
    workspaceId: string,
    projectId: string,
    status: ResearchProjectStatus,
  ): ResearchProject | undefined {
    const now = new Date().toISOString()
    const res = this.#db
      .prepare(
        `UPDATE research_project
         SET status = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(status, now, workspaceId, projectId)
    if (res.changes === 0) return undefined
    return this.getProject(workspaceId, projectId)
  }

  deleteProject(workspaceId: string, projectId: string): boolean {
    const res = this.#db
      .prepare('DELETE FROM research_project WHERE workspace_id = ? AND id = ?')
      .run(workspaceId, projectId)
    return res.changes > 0
  }

  // ── Experiments ───────────────────────────────────────────────────────────

  listExperiments(workspaceId: string, projectId: string): ResearchExperiment[] {
    const rows = z.array(experimentRowSchema).parse(
      this.#db
        .prepare(
          `SELECT * FROM research_experiment
           WHERE workspace_id = ? AND project_id = ?
           ORDER BY experiment_number DESC`,
        )
        .all(workspaceId, projectId),
    )
    return rows.map(mapExperimentRow)
  }

  getExperiment(workspaceId: string, experimentId: string): ResearchExperiment | undefined {
    const raw = this.#db
      .prepare(
        `SELECT * FROM research_experiment
         WHERE workspace_id = ? AND id = ?`,
      )
      .get(workspaceId, experimentId)
    if (raw === undefined) return undefined
    return mapExperimentRow(experimentRowSchema.parse(raw))
  }

  findExperimentByBundleAsset(
    bundleAssetId: string,
    bundleVersion: string,
  ): ResearchExperiment | undefined {
    const raw = this.#db
      .prepare(
        `SELECT * FROM research_experiment
         WHERE bundle_asset_id = ? AND bundle_version = ?
         LIMIT 1`,
      )
      .get(bundleAssetId, bundleVersion)
    if (raw === undefined) return undefined
    return mapExperimentRow(experimentRowSchema.parse(raw))
  }

  createExperiment(input: {
    readonly workspaceId: string
    readonly projectId: string
    readonly createdBy: string
    readonly title: string
    readonly datasetLock: readonly LockedDatasetEntry[]
    readonly analysisScript: string
    readonly pyprojectToml: string
    readonly uvLock: string
    readonly computeJobId?: string | null
    readonly outputs?: ExperimentOutputPayload | null
  }): ResearchExperiment {
    return this.#db.transaction(() => {
      const maxRow = maxExpNumRowSchema.parse(
        this.#db
          .prepare(
            `SELECT MAX(experiment_number) AS max_num
             FROM research_experiment
             WHERE workspace_id = ? AND project_id = ?`,
          )
          .get(input.workspaceId, input.projectId),
      )
      const nextNum = (maxRow.max_num ?? 0) + 1
      const id = `rexp-${randomUUID().slice(0, 12)}`
      const now = new Date().toISOString()

      this.#db
        .prepare(
          `INSERT INTO research_experiment (
            id, workspace_id, project_id, experiment_number, title, status,
            dataset_lock_json, analysis_script, pyproject_toml, uv_lock,
            compute_job_id, outputs_json, verification_json,
            bundle_asset_id, bundle_version, bundle_blob_key, bundle_sha256,
            reproducibility_hash, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          id,
          input.workspaceId,
          input.projectId,
          nextNum,
          input.title,
          JSON.stringify(input.datasetLock),
          input.analysisScript,
          input.pyprojectToml,
          input.uvLock,
          input.computeJobId ?? null,
          input.outputs !== undefined && input.outputs !== null ? JSON.stringify(input.outputs) : null,
          input.createdBy,
          now,
          now,
        )

      this.#db
        .prepare(
          `UPDATE research_project
           SET status = CASE WHEN status = 'draft' OR status = 'feasible' THEN 'in-progress' ELSE status END,
               updated_at = ?
           WHERE workspace_id = ? AND id = ?`,
        )
        .run(now, input.workspaceId, input.projectId)

      return this.getExperiment(input.workspaceId, id)!
    })()
  }

  updateExperimentVerificationAndBundle(input: {
    readonly workspaceId: string
    readonly experimentId: string
    readonly status: ResearchExperimentStatus
    readonly datasetLock: readonly LockedDatasetEntry[]
    readonly outputs: ExperimentOutputPayload
    readonly verification: IndependentVerificationReport
    readonly reproducibilityHash: string | null
    readonly bundleAssetId?: string | null
    readonly bundleVersion?: string | null
    readonly bundleBlobKey?: string | null
    readonly bundleSha256?: string | null
  }): ResearchExperiment | undefined {
    const now = new Date().toISOString()
    const res = this.#db
      .prepare(
        `UPDATE research_experiment
         SET status = ?,
             dataset_lock_json = ?,
             outputs_json = ?,
             verification_json = ?,
             reproducibility_hash = ?,
             bundle_asset_id = COALESCE(?, bundle_asset_id),
             bundle_version = COALESCE(?, bundle_version),
             bundle_blob_key = COALESCE(?, bundle_blob_key),
             bundle_sha256 = COALESCE(?, bundle_sha256),
             updated_at = ?
         WHERE workspace_id = ? AND id = ? AND status != 'bundled' AND bundle_blob_key IS NULL`,
      )
      .run(
        input.status,
        JSON.stringify(input.datasetLock),
        JSON.stringify(input.outputs),
        JSON.stringify(input.verification),
        input.reproducibilityHash,
        input.bundleAssetId ?? null,
        input.bundleVersion ?? null,
        input.bundleBlobKey ?? null,
        input.bundleSha256 ?? null,
        now,
        input.workspaceId,
        input.experimentId,
      )
    if (res.changes === 0) return undefined
    return this.getExperiment(input.workspaceId, input.experimentId)
  }

  // ── Experimental Model Registry ───────────────────────────────────────────

  listModels(
    workspaceId: string,
    filter?: {
      readonly projectId?: string | undefined
      readonly status?: ResearchModelRegistryStatus | undefined
    },
  ): ResearchModelRegistryEntry[] {
    const clauses: string[] = ['workspace_id = ?']
    const params: unknown[] = [workspaceId]
    if (filter?.projectId) {
      clauses.push('project_id = ?')
      params.push(filter.projectId)
    }
    if (filter?.status) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    const rows = z.array(modelRowSchema).parse(
      this.#db
        .prepare(
          `SELECT * FROM research_model_registry
           WHERE ${clauses.join(' AND ')}
           ORDER BY updated_at DESC`,
        )
        .all(...params),
    )
    return rows.map(mapModelRow)
  }

  getModelByNameVersion(
    workspaceId: string,
    modelName: string,
    version: string,
  ): ResearchModelRegistryEntry | undefined {
    const raw = this.#db
      .prepare(
        `SELECT * FROM research_model_registry
         WHERE workspace_id = ? AND model_name = ? AND version = ?`,
      )
      .get(workspaceId, modelName, version)
    if (raw === undefined) return undefined
    return mapModelRow(modelRowSchema.parse(raw))
  }

  registerModel(
    workspaceId: string,
    createdBy: string,
    input: RegisterResearchModelRequest,
  ): ResearchModelRegistryEntry {
    const id = `rmod-${randomUUID().slice(0, 12)}`
    const now = new Date().toISOString()
    const status = input.status ?? 'experimental'
    const manifest = researchModelManifestSchema.parse(input.manifest)
    this.#db
      .prepare(
        `INSERT INTO research_model_registry (
          id, workspace_id, project_id, experiment_id, model_name, version, status,
          manifest_json, artifact_sha256, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceId,
        input.projectId,
        input.experimentId,
        input.modelName,
        input.version,
        status,
        JSON.stringify(manifest),
        input.artifactSha256,
        createdBy,
        now,
        now,
      )
    const raw = this.#db
      .prepare('SELECT * FROM research_model_registry WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id)
    return mapModelRow(modelRowSchema.parse(raw))
  }
}
