import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type {
  ArtifactKind,
  ArtifactSource,
  ArtifactSummary,
  ArtifactVersionDetail,
  ArtifactVersionSummary,
} from '@clinmesh/contracts/artifacts'
import { artifactSourcesArraySchema, utf8ByteLength } from '@clinmesh/contracts/artifacts'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

export interface ArtifactRow {
  id: string
  workspace_id: string
  epoch: string
  role_code: string
  actor_id: string
  encounter_id: string | null
  case_id: string | null
  patient_id: string | null
  originating_session_id: string
  originating_call_id: string | null
  kind: ArtifactKind
  title: string
  current_version_id: string
  current_revision: number
  runtime_version: string
  archived_at: string | null
  created_at: string
  updated_at: string
}

export interface ArtifactVersionRow {
  id: string
  artifact_id: string
  revision: number
  parent_version_id: string | null
  restored_from_version_id: string | null
  title: string
  content: string
  language: string | null
  runtime_version: string
  sources_json: string
  content_hash: string
  content_bytes: number
  actor_id: string
  source_session_id: string | null
  idempotency_scope: string
  idempotency_key: string
  created_at: string
}

export function generateArtifactId(): string {
  const ts = Date.now().toString(36).padStart(9, '0')
  const rand = randomBytes(6).toString('hex')
  return `art_${ts}${rand}`
}

export function generateArtifactVersionId(): string {
  return `artv_${randomUUID().replaceAll('-', '')}`
}

export function computeArtifactContentHash(input: {
  kind: ArtifactKind
  title: string
  content: string
  language: string | null
  sources: readonly ArtifactSource[]
}): string {
  return createHash('sha256')
    .update(JSON.stringify({
      kind: input.kind,
      title: input.title,
      content: input.content,
      language: input.language,
      sources: input.sources,
    }))
    .digest('hex')
}

function parseSourcesJson(raw: string): ArtifactSource[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    const validated = artifactSourcesArraySchema.safeParse(parsed)
    return validated.success ? validated.data : []
  } catch {
    return []
  }
}

export function mapArtifactRow(row: ArtifactRow): ArtifactSummary {
  return {
    artifactId: row.id,
    workspaceId: row.workspace_id,
    epoch: row.epoch,
    roleCode: row.role_code,
    actorId: row.actor_id,
    encounterId: row.encounter_id,
    caseId: row.case_id,
    patientId: row.patient_id,
    originatingSessionId: row.originating_session_id,
    originatingCallId: row.originating_call_id,
    kind: row.kind,
    title: row.title,
    currentVersionId: row.current_version_id,
    currentRevision: row.current_revision,
    runtimeVersion: row.runtime_version,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function mapVersionSummaryRow(row: ArtifactVersionRow): ArtifactVersionSummary {
  return {
    versionId: row.id,
    artifactId: row.artifact_id,
    revision: row.revision,
    parentVersionId: row.parent_version_id,
    restoredFromVersionId: row.restored_from_version_id,
    title: row.title,
    language: row.language,
    runtimeVersion: row.runtime_version,
    sources: parseSourcesJson(row.sources_json),
    contentHash: row.content_hash,
    contentBytes: row.content_bytes,
    actorId: row.actor_id,
    sourceSessionId: row.source_session_id,
    createdAt: row.created_at,
  }
}

export function mapVersionDetailRow(row: ArtifactVersionRow): ArtifactVersionDetail {
  return {
    ...mapVersionSummaryRow(row),
    content: row.content,
  }
}

export class ArtifactRepository {
  readonly #database: ClinMeshDatabase

  constructor(database: ClinMeshDatabase) {
    this.#database = database
  }

  getArtifactById(artifactId: string): ArtifactRow | undefined {
    return this.#database.driver.prepare(
      'SELECT * FROM agent_artifacts WHERE id = ?',
    ).get(artifactId) as ArtifactRow | undefined
  }

  getArtifactByOrigin(input: {
    workspaceId: string
    epoch: string
    originatingSessionId: string
    originatingCallId: string
  }): ArtifactRow | undefined {
    return this.#database.driver.prepare(`
      SELECT * FROM agent_artifacts
      WHERE workspace_id = ?
        AND epoch = ?
        AND originating_session_id = ?
        AND originating_call_id = ?
    `).get(
      input.workspaceId,
      input.epoch,
      input.originatingSessionId,
      input.originatingCallId,
    ) as ArtifactRow | undefined
  }

  getVersionById(artifactId: string, versionId: string): ArtifactVersionRow | undefined {
    return this.#database.driver.prepare(
      'SELECT * FROM agent_artifact_versions WHERE artifact_id = ? AND id = ?',
    ).get(artifactId, versionId) as ArtifactVersionRow | undefined
  }

  getVersionByIdempotency(scope: string, key: string): ArtifactVersionRow | undefined {
    return this.#database.driver.prepare(
      'SELECT * FROM agent_artifact_versions WHERE idempotency_scope = ? AND idempotency_key = ?',
    ).get(scope, key) as ArtifactVersionRow | undefined
  }

  listVersions(
    artifactId: string,
    limit = 50,
    options: { beforeRevision?: number | undefined; offset?: number | undefined } = {},
  ): { rows: ArtifactVersionRow[]; total: number; hasMore: boolean } {
    const countRow = this.#database.driver.prepare(
      'SELECT COUNT(*) AS count FROM agent_artifact_versions WHERE artifact_id = ?',
    ).get(artifactId) as { count: number }

    const fetchLimit = limit + 1
    const fetched = options.beforeRevision !== undefined
      ? this.#database.driver.prepare(`
          SELECT * FROM agent_artifact_versions
          WHERE artifact_id = ? AND revision < ?
          ORDER BY revision DESC
          LIMIT ?
        `).all(artifactId, options.beforeRevision, fetchLimit) as ArtifactVersionRow[]
      : this.#database.driver.prepare(`
          SELECT * FROM agent_artifact_versions
          WHERE artifact_id = ?
          ORDER BY revision DESC
          LIMIT ? OFFSET ?
        `).all(artifactId, fetchLimit, options.offset ?? 0) as ArtifactVersionRow[]

    const hasMore = fetched.length > limit
    const rows = hasMore ? fetched.slice(0, limit) : fetched
    return { rows, total: countRow.count, hasMore }
  }

  listAllScopedArtifacts(input: {
    workspaceId: string
    epoch: string
    roleCodes: readonly string[]
    actorId: string
    encounterId?: string | null | undefined
    caseId?: string | null | undefined
    kind?: ArtifactKind | undefined
    search?: string | undefined
  }): ArtifactRow[] {
    const uniqueRoles = [...new Set(input.roleCodes.filter(role => role.length > 0))]
    if (uniqueRoles.length === 0) {
      return []
    }
    const roleClause = uniqueRoles.length === 1
      ? 'role_code = ?'
      : `role_code IN (${uniqueRoles.map(() => '?').join(', ')})`
    const clauses: string[] = [
      'workspace_id = ?',
      'epoch = ?',
      roleClause,
      'archived_at IS NULL',
      // Case/patient-bound artifacts are further filtered by AccessJudgmentPort in ArtifactService;
      // unbound general artifacts stay private to the owning actor.
      '((encounter_id IS NOT NULL OR case_id IS NOT NULL OR patient_id IS NOT NULL) OR actor_id = ?)',
    ]
    const params: unknown[] = [input.workspaceId, input.epoch, ...uniqueRoles, input.actorId]

    if (input.encounterId !== undefined) {
      if (input.encounterId === null) {
        clauses.push('encounter_id IS NULL')
      } else {
        clauses.push('encounter_id = ?')
        params.push(input.encounterId)
      }
    }
    if (input.caseId !== undefined) {
      if (input.caseId === null) {
        clauses.push('case_id IS NULL')
      } else {
        clauses.push('case_id = ?')
        params.push(input.caseId)
      }
    }
    if (input.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(input.kind)
    }
    if (input.search !== undefined && input.search.trim().length > 0) {
      clauses.push('LOWER(title) LIKE ?')
      params.push(`%${input.search.trim().toLowerCase()}%`)
    }

    const where = clauses.join(' AND ')
    return this.#database.driver.prepare(`
      SELECT * FROM agent_artifacts
      WHERE ${where}
      ORDER BY updated_at DESC, id DESC
    `).all(...params) as ArtifactRow[]
  }

  listScopedArtifacts(input: {
    workspaceId: string
    epoch: string
    roleCodes: readonly string[]
    actorId: string
    encounterId?: string | null | undefined
    caseId?: string | null | undefined
    kind?: ArtifactKind | undefined
    search?: string | undefined
    limit: number
    offset: number
  }): { rows: ArtifactRow[]; total: number } {
    const allRows = this.listAllScopedArtifacts(input)
    return {
      rows: allRows.slice(input.offset, input.offset + input.limit),
      total: allRows.length,
    }
  }

  createArtifactTx(input: {
    workspaceId: string
    epoch: string
    roleCode: string
    actorId: string
    encounterId: string | null
    caseId: string | null
    patientId: string | null
    originatingSessionId: string
    originatingCallId: string | null
    kind: ArtifactKind
    title: string
    content: string
    language: string | null
    runtimeVersion: string
    sources: readonly ArtifactSource[]
    idempotencyScope: string
    idempotencyKey: string
  }): { artifact: ArtifactRow; version: ArtifactVersionRow; replayed: boolean; conflict?: 'idempotency' } {
    const contentHash = computeArtifactContentHash({
      kind: input.kind,
      title: input.title,
      content: input.content,
      language: input.language,
      sources: input.sources,
    })
    const contentBytes = utf8ByteLength(input.content)

    const tx = this.#database.driver.transaction(() => {
      const existingByKey = this.getVersionByIdempotency(input.idempotencyScope, input.idempotencyKey)
      if (existingByKey !== undefined) {
        const existingArtifact = this.getArtifactById(existingByKey.artifact_id)
        if (existingArtifact !== undefined) {
          if (existingByKey.content_hash !== contentHash) {
            return { artifact: existingArtifact, version: existingByKey, replayed: false, conflict: 'idempotency' as const }
          }
          return { artifact: existingArtifact, version: existingByKey, replayed: true }
        }
      }

      if (input.originatingCallId !== null) {
        const existingByOrigin = this.getArtifactByOrigin({
          workspaceId: input.workspaceId,
          epoch: input.epoch,
          originatingSessionId: input.originatingSessionId,
          originatingCallId: input.originatingCallId,
        })
        if (existingByOrigin !== undefined) {
          const existingVersion = this.getVersionById(existingByOrigin.id, existingByOrigin.current_version_id)
          if (existingVersion !== undefined) {
            if (existingVersion.content_hash !== contentHash && existingByOrigin.current_revision === 1) {
              return { artifact: existingByOrigin, version: existingVersion, replayed: false, conflict: 'idempotency' as const }
            }
            return { artifact: existingByOrigin, version: existingVersion, replayed: true }
          }
        }
      }

      const nowIso = new Date().toISOString()
      const artifactId = generateArtifactId()
      const versionId = generateArtifactVersionId()
      const sourcesJson = JSON.stringify(input.sources)

      this.#database.driver.prepare(`
        INSERT INTO agent_artifacts (
          id, workspace_id, epoch, role_code, actor_id,
          encounter_id, case_id, patient_id,
          originating_session_id, originating_call_id,
          kind, title, current_version_id, current_revision,
          runtime_version, archived_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?)
      `).run(
        artifactId,
        input.workspaceId,
        input.epoch,
        input.roleCode,
        input.actorId,
        input.encounterId,
        input.caseId,
        input.patientId,
        input.originatingSessionId,
        input.originatingCallId,
        input.kind,
        input.title,
        versionId,
        input.runtimeVersion,
        nowIso,
        nowIso,
      )

      this.#database.driver.prepare(`
        INSERT INTO agent_artifact_versions (
          id, artifact_id, revision, parent_version_id, restored_from_version_id,
          title, content, language, runtime_version, sources_json,
          content_hash, content_bytes, actor_id, source_session_id,
          idempotency_scope, idempotency_key, created_at
        ) VALUES (?, ?, 1, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        versionId,
        artifactId,
        input.title,
        input.content,
        input.language,
        input.runtimeVersion,
        sourcesJson,
        contentHash,
        contentBytes,
        input.actorId,
        input.originatingSessionId,
        input.idempotencyScope,
        input.idempotencyKey,
        nowIso,
      )

      const artifact = this.getArtifactById(artifactId)!
      const version = this.getVersionById(artifactId, versionId)!
      return { artifact, version, replayed: false }
    })

    return tx()
  }

  appendVersionTx(input: {
    artifactId: string
    expectedVersionId: string
    title: string
    content: string
    language: string | null
    runtimeVersion: string
    sources: readonly ArtifactSource[]
    actorId: string
    sourceSessionId: string | null
    restoredFromVersionId: string | null
    idempotencyScope: string
    idempotencyKey: string
  }):
    | { ok: true; artifact: ArtifactRow; version: ArtifactVersionRow; replayed: boolean }
    | { ok: false; code: 'not_found' | 'version_conflict' | 'idempotency_conflict'; currentVersionId?: string } {
    const tx = this.#database.driver.transaction(() => {
      const artifact = this.getArtifactById(input.artifactId)
      if (artifact === undefined || artifact.archived_at !== null) {
        return { ok: false as const, code: 'not_found' as const }
      }

      const contentHash = computeArtifactContentHash({
        kind: artifact.kind,
        title: input.title,
        content: input.content,
        language: input.language,
        sources: input.sources,
      })

      const existingByKey = this.getVersionByIdempotency(input.idempotencyScope, input.idempotencyKey)
      if (existingByKey !== undefined) {
        if (existingByKey.artifact_id !== input.artifactId || existingByKey.content_hash !== contentHash) {
          return { ok: false as const, code: 'idempotency_conflict' as const }
        }
        return { ok: true as const, artifact, version: existingByKey, replayed: true }
      }

      if (artifact.current_version_id !== input.expectedVersionId) {
        return {
          ok: false as const,
          code: 'version_conflict' as const,
          currentVersionId: artifact.current_version_id,
        }
      }

      const nowIso = new Date().toISOString()
      const nextRevision = artifact.current_revision + 1
      const versionId = generateArtifactVersionId()
      const contentBytes = utf8ByteLength(input.content)
      const sourcesJson = JSON.stringify(input.sources)

      this.#database.driver.prepare(`
        INSERT INTO agent_artifact_versions (
          id, artifact_id, revision, parent_version_id, restored_from_version_id,
          title, content, language, runtime_version, sources_json,
          content_hash, content_bytes, actor_id, source_session_id,
          idempotency_scope, idempotency_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        versionId,
        artifact.id,
        nextRevision,
        artifact.current_version_id,
        input.restoredFromVersionId,
        input.title,
        input.content,
        input.language,
        input.runtimeVersion,
        sourcesJson,
        contentHash,
        contentBytes,
        input.actorId,
        input.sourceSessionId,
        input.idempotencyScope,
        input.idempotencyKey,
        nowIso,
      )

      const updated = this.#database.driver.prepare(`
        UPDATE agent_artifacts
        SET title = ?, current_version_id = ?, current_revision = ?, runtime_version = ?, updated_at = ?
        WHERE id = ? AND current_version_id = ?
      `).run(
        input.title,
        versionId,
        nextRevision,
        input.runtimeVersion,
        nowIso,
        artifact.id,
        input.expectedVersionId,
      )

      if (updated.changes !== 1) {
        throw new Error('ARTIFACT_CONCURRENT_UPDATE')
      }

      const refreshedArtifact = this.getArtifactById(artifact.id)!
      const version = this.getVersionById(artifact.id, versionId)!
      return { ok: true as const, artifact: refreshedArtifact, version, replayed: false }
    })

    return tx()
  }
}
