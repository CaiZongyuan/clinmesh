import { createHash, randomUUID } from 'node:crypto'
import type {
  AppManifest,
  AppShareScope,
  AppSummary,
  AppTelemetryEventRequest,
  AppTelemetrySummary,
  AppVersionStatus,
  AppVersionSummary,
} from '@clinmesh/contracts/applications'
import {
  appManifestSchema,
  appRuntimeModeSchema,
  appShareScopeSchema,
  appSourceFilesSchema,
  appVersionStatusSchema,
} from '@clinmesh/contracts/applications'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const stringArraySchema = z.array(z.string())
const authoredByKindSchema = z.enum(['human', 'agent', 'system'])

export interface StoredAppRecord {
  readonly summary: AppSummary
  readonly version: AppVersionSummary
  readonly manifest: AppManifest
  readonly sourceFiles: Record<string, string>
  readonly compiledBundleHtml: string | null
}

interface AppDefRow {
  app_id: string
  workspace_id: string
  slug: string
  title: string
  subtitle: string | null
  description: string
  specialty: string
  tags_json: string
  runtime_mode: string
  share_scope: string
  owner_actor_id: string
  allowed_roles_json: string
  forked_from_app_id: string | null
  published_version_number: number
  latest_version_number: number
  deleted: number
  created_at: string
  updated_at: string
}

interface AppVersionRow {
  version_id: string
  app_id: string
  workspace_id: string
  version_number: number
  status: string
  change_summary: string
  manifest_json: string
  source_files_json: string
  compiled_bundle_html: string | null
  content_hash: string
  authored_by_actor_id: string
  authored_by_kind: string
  created_at: string
  published_at: string | null
}

export function computeAppContentHash(
  manifest: AppManifest,
  sourceFiles: Readonly<Record<string, string>>,
): string {
  return createHash('sha256')
    .update(JSON.stringify({ manifest, sourceFiles }))
    .digest('hex')
}

function mapVersionRow(row: AppVersionRow): AppVersionSummary {
  return {
    versionId: row.version_id,
    appId: row.app_id,
    versionNumber: row.version_number,
    status: appVersionStatusSchema.parse(row.status),
    changeSummary: row.change_summary,
    contentHash: row.content_hash,
    authoredByActorId: row.authored_by_actor_id,
    authoredByKind: authoredByKindSchema.parse(row.authored_by_kind),
    hasCompiledBundle: row.compiled_bundle_html !== null && row.compiled_bundle_html.length > 0,
    createdAt: row.created_at,
    publishedAt: row.published_at,
  }
}

function mapSummaryRow(row: AppDefRow, pageCount: number, queryCount: number): AppSummary {
  return {
    appId: row.app_id,
    workspaceId: row.workspace_id,
    slug: row.slug,
    title: row.title,
    ...(row.subtitle ? { subtitle: row.subtitle } : {}),
    description: row.description,
    specialty: row.specialty,
    tags: stringArraySchema.parse(JSON.parse(row.tags_json)),
    runtimeMode: appRuntimeModeSchema.parse(row.runtime_mode),
    shareScope: appShareScopeSchema.parse(row.share_scope),
    ownerActorId: row.owner_actor_id,
    allowedRoles: stringArraySchema.parse(JSON.parse(row.allowed_roles_json)),
    forkedFromAppId: row.forked_from_app_id,
    publishedVersionNumber: row.published_version_number,
    latestVersionNumber: row.latest_version_number,
    hasUnpublishedDraft: row.latest_version_number > row.published_version_number,
    pageCount,
    queryCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Single-module SQLite repository exclusively owning `app_definition`, `app_version`,
 * and `app_telemetry_event` tables.
 */
export class ApplicationsRepository {
  readonly #db: ClinMeshDatabase['driver']

  constructor(database: ClinMeshDatabase) {
    this.#db = database.driver
  }

  listByWorkspace(workspaceId: string): AppSummary[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM app_definition
         WHERE workspace_id = ? AND deleted = 0
         ORDER BY updated_at DESC`,
      )
      .all(workspaceId) as AppDefRow[]

    return rows.map((row) => {
      const latestVer = this.#db
        .prepare(
          `SELECT manifest_json FROM app_version
           WHERE app_id = ? AND version_number = ?`,
        )
        .get(row.app_id, row.latest_version_number) as { manifest_json: string } | undefined
      let pageCount = 1
      let queryCount = 0
      if (latestVer) {
        try {
          const parsed = appManifestSchema.parse(JSON.parse(latestVer.manifest_json))
          pageCount = parsed.pages.length
          queryCount = parsed.queries.length
        } catch {
          // Keep defaults if legacy JSON
        }
      }
      return mapSummaryRow(row, pageCount, queryCount)
    })
  }

  getDefinition(workspaceId: string, appId: string): AppDefRow | undefined {
    return this.#db
      .prepare(
        `SELECT * FROM app_definition
         WHERE workspace_id = ? AND app_id = ? AND deleted = 0`,
      )
      .get(workspaceId, appId) as AppDefRow | undefined
  }

  findBySlug(workspaceId: string, slug: string): AppDefRow | undefined {
    return this.#db
      .prepare(
        `SELECT * FROM app_definition
         WHERE workspace_id = ? AND slug = ? AND deleted = 0`,
      )
      .get(workspaceId, slug) as AppDefRow | undefined
  }

  listVersions(appId: string): AppVersionSummary[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM app_version
         WHERE app_id = ?
         ORDER BY version_number DESC`,
      )
      .all(appId) as AppVersionRow[]
    return rows.map(mapVersionRow)
  }

  getVersionRecord(workspaceId: string, appId: string, versionNumber?: number): StoredAppRecord | undefined {
    const def = this.getDefinition(workspaceId, appId)
    if (!def) return undefined
    const targetVersion = versionNumber ?? (def.published_version_number > 0 ? def.published_version_number : def.latest_version_number)
    const ver = this.#db
      .prepare(
        `SELECT * FROM app_version
         WHERE app_id = ? AND version_number = ?`,
      )
      .get(appId, targetVersion) as AppVersionRow | undefined
    if (!ver) return undefined
    const manifest = appManifestSchema.parse(JSON.parse(ver.manifest_json))
    const sourceFiles = appSourceFilesSchema.parse(JSON.parse(ver.source_files_json))
    return {
      summary: mapSummaryRow(def, manifest.pages.length, manifest.queries.length),
      version: mapVersionRow(ver),
      manifest,
      sourceFiles,
      compiledBundleHtml: ver.compiled_bundle_html,
    }
  }

  getPublishedVersionRecord(workspaceId: string, appId: string): StoredAppRecord | undefined {
    const def = this.getDefinition(workspaceId, appId)
    if (!def || def.published_version_number <= 0) return undefined
    return this.getVersionRecord(workspaceId, appId, def.published_version_number)
  }

  createApp(input: {
    readonly appId: string
    readonly workspaceId: string
    readonly ownerActorId: string
    readonly shareScope: AppShareScope
    readonly forkedFromAppId: string | null
    readonly manifest: AppManifest
    readonly sourceFiles: Readonly<Record<string, string>>
    readonly compiledBundleHtml: string | null
    readonly changeSummary: string
    readonly authoredByKind: 'human' | 'agent' | 'system'
    readonly publishImmediately?: boolean
  }): StoredAppRecord {
    const now = new Date().toISOString()
    const versionId = `appv-${randomUUID()}`
    const contentHash = computeAppContentHash(input.manifest, input.sourceFiles)
    const publishedVersionNumber = input.publishImmediately ? 1 : 0
    const status: AppVersionStatus = input.publishImmediately ? 'published' : 'draft'

    const tx = this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO app_definition (
            app_id, workspace_id, slug, title, subtitle, description, specialty,
            tags_json, runtime_mode, share_scope, owner_actor_id, allowed_roles_json,
            forked_from_app_id, published_version_number, latest_version_number,
            deleted, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
        )
        .run(
          input.appId,
          input.workspaceId,
          input.manifest.slug,
          input.manifest.title,
          input.manifest.subtitle ?? null,
          input.manifest.description,
          input.manifest.specialty,
          JSON.stringify(input.manifest.tags),
          input.manifest.runtimeMode,
          input.shareScope,
          input.ownerActorId,
          JSON.stringify(input.manifest.allowedRoles),
          input.forkedFromAppId,
          publishedVersionNumber,
          now,
          now,
        )

      this.#db
        .prepare(
          `INSERT INTO app_version (
            version_id, app_id, workspace_id, version_number, status, change_summary,
            manifest_json, source_files_json, compiled_bundle_html, content_hash,
            authored_by_actor_id, authored_by_kind, created_at, published_at
          ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          versionId,
          input.appId,
          input.workspaceId,
          status,
          input.changeSummary,
          JSON.stringify(input.manifest),
          JSON.stringify(input.sourceFiles),
          input.compiledBundleHtml,
          contentHash,
          input.ownerActorId,
          input.authoredByKind,
          now,
          input.publishImmediately ? now : null,
        )
    })
    tx()

    const created = this.getVersionRecord(input.workspaceId, input.appId, 1)
    if (!created) throw new Error(`Failed to read created app ${input.appId}`)
    return created
  }

  saveNewDraftVersion(input: {
    readonly workspaceId: string
    readonly appId: string
    readonly actorId: string
    readonly manifest: AppManifest
    readonly sourceFiles: Readonly<Record<string, string>>
    readonly compiledBundleHtml: string | null
    readonly changeSummary: string
    readonly authoredByKind: 'human' | 'agent'
  }): StoredAppRecord {
    const def = this.getDefinition(input.workspaceId, input.appId)
    if (!def) throw new Error(`App ${input.appId} not found`)
    const now = new Date().toISOString()
    const nextVersion = def.latest_version_number + 1
    const versionId = `appv-${randomUUID()}`
    const contentHash = computeAppContentHash(input.manifest, input.sourceFiles)

    const tx = this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO app_version (
            version_id, app_id, workspace_id, version_number, status, change_summary,
            manifest_json, source_files_json, compiled_bundle_html, content_hash,
            authored_by_actor_id, authored_by_kind, created_at, published_at
          ) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          versionId,
          input.appId,
          input.workspaceId,
          nextVersion,
          input.changeSummary,
          JSON.stringify(input.manifest),
          JSON.stringify(input.sourceFiles),
          input.compiledBundleHtml,
          contentHash,
          input.actorId,
          input.authoredByKind,
          now,
        )

      this.#db
        .prepare(
          `UPDATE app_definition
           SET title = ?, subtitle = ?, description = ?, specialty = ?,
               tags_json = ?, runtime_mode = ?,
               latest_version_number = ?, updated_at = ?
           WHERE workspace_id = ? AND app_id = ?`,
        )
        .run(
          input.manifest.title,
          input.manifest.subtitle ?? null,
          input.manifest.description,
          input.manifest.specialty,
          JSON.stringify(input.manifest.tags),
          input.manifest.runtimeMode,
          nextVersion,
          now,
          input.workspaceId,
          input.appId,
        )

      if (input.authoredByKind === 'agent') {
        this.#db
          .prepare(
            `INSERT INTO app_telemetry_event (event_id, app_id, workspace_id, version_number, event_kind, duration_ms, error_code, created_at)
             VALUES (?, ?, ?, ?, 'agent_edit', NULL, NULL, ?)`,
          )
          .run(`apptel-${randomUUID()}`, input.appId, input.workspaceId, nextVersion, now)
      }
    })
    tx()

    const updated = this.getVersionRecord(input.workspaceId, input.appId, nextVersion)
    if (!updated) throw new Error(`Failed to read draft version ${nextVersion}`)
    return updated
  }

  publishVersion(input: {
    readonly workspaceId: string
    readonly appId: string
    readonly versionNumber: number
    readonly shareScope: 'personal' | 'workspace'
    readonly allowedRoles?: readonly string[] | undefined
    readonly compiledBundleHtml?: string | null | undefined
  }): StoredAppRecord {
    const now = new Date().toISOString()
    const tx = this.#db.transaction(() => {
      this.#db
        .prepare(
          `UPDATE app_version
           SET status = 'archived'
           WHERE app_id = ? AND status = 'published' AND version_number != ?`,
        )
        .run(input.appId, input.versionNumber)

      if (input.compiledBundleHtml !== undefined) {
        this.#db
          .prepare(
            `UPDATE app_version
             SET status = 'published', published_at = ?, compiled_bundle_html = ?
             WHERE app_id = ? AND version_number = ?`,
          )
          .run(now, input.compiledBundleHtml, input.appId, input.versionNumber)
      } else {
        this.#db
          .prepare(
            `UPDATE app_version
             SET status = 'published', published_at = ?
             WHERE app_id = ? AND version_number = ?`,
          )
          .run(now, input.appId, input.versionNumber)
      }

      if (input.allowedRoles !== undefined) {
        this.#db
          .prepare(
            `UPDATE app_definition
             SET published_version_number = ?, share_scope = ?, allowed_roles_json = ?, updated_at = ?
             WHERE workspace_id = ? AND app_id = ?`,
          )
          .run(
            input.versionNumber,
            input.shareScope,
            JSON.stringify(input.allowedRoles),
            now,
            input.workspaceId,
            input.appId,
          )
      } else {
        this.#db
          .prepare(
            `UPDATE app_definition
             SET published_version_number = ?, share_scope = ?, updated_at = ?
             WHERE workspace_id = ? AND app_id = ?`,
          )
          .run(input.versionNumber, input.shareScope, now, input.workspaceId, input.appId)
      }
    })
    tx()

    const published = this.getVersionRecord(input.workspaceId, input.appId, input.versionNumber)
    if (!published) throw new Error(`Failed to read published version ${input.versionNumber}`)
    return published
  }

  rollbackToVersion(input: {
    readonly workspaceId: string
    readonly appId: string
    readonly actorId: string
    readonly targetVersionNumber: number
    readonly reason?: string | undefined
    readonly compiledBundleHtml?: string | null | undefined
  }): StoredAppRecord {
    const target = this.getVersionRecord(input.workspaceId, input.appId, input.targetVersionNumber)
    if (!target) {
      throw new Error(`Target version v${input.targetVersionNumber} not found`)
    }
    const bundleHtml = input.compiledBundleHtml !== undefined ? input.compiledBundleHtml : target.compiledBundleHtml
    const nextDraft = this.saveNewDraftVersion({
      workspaceId: input.workspaceId,
      appId: input.appId,
      actorId: input.actorId,
      manifest: target.manifest,
      sourceFiles: target.sourceFiles,
      compiledBundleHtml: bundleHtml,
      changeSummary: input.reason?.trim()
        ? `回滚至 v${input.targetVersionNumber}：${input.reason.trim()}`
        : `回滚至 v${input.targetVersionNumber}`,
      authoredByKind: 'human',
    })
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `INSERT INTO app_telemetry_event (event_id, app_id, workspace_id, version_number, event_kind, duration_ms, error_code, created_at)
         VALUES (?, ?, ?, ?, 'rollback', NULL, NULL, ?)`,
      )
      .run(`apptel-${randomUUID()}`, input.appId, input.workspaceId, nextDraft.version.versionNumber, now)

    return this.publishVersion({
      workspaceId: input.workspaceId,
      appId: input.appId,
      versionNumber: nextDraft.version.versionNumber,
      shareScope: target.summary.shareScope === 'workspace' ? 'workspace' : 'personal',
      allowedRoles: target.manifest.allowedRoles,
      compiledBundleHtml: bundleHtml,
    })
  }

  softDelete(workspaceId: string, appId: string): void {
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `UPDATE app_definition
         SET deleted = 1, updated_at = ?
         WHERE workspace_id = ? AND app_id = ?`,
      )
      .run(now, workspaceId, appId)
  }

  recordTelemetry(
    workspaceId: string,
    appId: string,
    event: {
      readonly versionNumber?: number | undefined
      readonly eventKind: AppTelemetryEventRequest['eventKind'] | 'query_ok' | 'query_error'
      readonly durationMs?: number | undefined
      readonly errorCode?: string | undefined
    },
  ): void {
    this.#db
      .prepare(
        `INSERT INTO app_telemetry_event (event_id, app_id, workspace_id, version_number, event_kind, duration_ms, error_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `apptel-${randomUUID()}`,
        appId,
        workspaceId,
        event.versionNumber ?? 0,
        event.eventKind,
        event.durationMs ?? null,
        event.errorCode ?? null,
        new Date().toISOString(),
      )
  }

  getTelemetrySummary(workspaceId: string, appId: string): AppTelemetrySummary {
    const rows = this.#db
      .prepare(
        `SELECT event_kind, COUNT(*) AS cnt, AVG(duration_ms) AS avg_ms, MAX(created_at) AS last_at
         FROM app_telemetry_event
         WHERE workspace_id = ? AND app_id = ?
         GROUP BY event_kind`,
      )
      .all(workspaceId, appId) as Array<{
      event_kind: string
      cnt: number
      avg_ms: number | null
      last_at: string | null
    }>

    const byKind = new Map(rows.map(r => [r.event_kind, r]))
    const totalViews = byKind.get('view')?.cnt ?? 0
    const queryOk = byKind.get('query_ok')?.cnt ?? 0
    const queryErr = byKind.get('query_error')?.cnt ?? 0
    const totalQueries = queryOk + queryErr
    const avgDuration = byKind.get('query_ok')?.avg_ms ?? 0
    const renderErrorCount = byKind.get('render_error')?.cnt ?? 0
    const agentEditCount = byKind.get('agent_edit')?.cnt ?? 0
    const rollbackCount = byKind.get('rollback')?.cnt ?? 0
    const lastViewedAt = byKind.get('view')?.last_at ?? null

    return {
      appId,
      totalViews,
      totalQueries,
      queryErrorCount: queryErr,
      queryErrorRate: totalQueries > 0 ? Number((queryErr / totalQueries).toFixed(4)) : 0,
      avgQueryDurationMs: Number((avgDuration ?? 0).toFixed(2)),
      renderErrorCount,
      agentEditCount,
      rollbackCount,
      lastViewedAt,
    }
  }
}
