import { z } from 'zod'
import { diseasePackEnablementSchema, type DiseasePackEnablement } from '@clinmesh/contracts/disease-pack'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'

const rowSchema = z.strictObject({
  workspace_id: z.string(), scope_kind: z.enum(['hospital', 'department']), scope_key: z.string(),
  pack_id: z.string(), pack_version: z.string(), status: z.enum(['enabled', 'disabled']), revision: z.number().int(),
  enabled_by_actor_id: z.string().nullable(), enabled_at: z.string(), disabled_by_actor_id: z.string().nullable(),
  disabled_at: z.string().nullable(), note: z.string().nullable(),
})
export class DiseasePackEnablementRepository {
  constructor(readonly database: ClinMeshDatabase) {}

  list(workspaceId: string): DiseasePackEnablement[] {
    return this.database.driver.prepare('SELECT * FROM disease_pack_enablement WHERE workspace_id = ? ORDER BY pack_id, scope_kind, scope_key').all(workspaceId).map(raw => {
      const row = rowSchema.parse(raw)
      return diseasePackEnablementSchema.parse({
        scope: row.scope_kind === 'hospital' ? { kind: 'hospital' } : { kind: 'department', departmentCode: row.scope_key },
        packId: row.pack_id, packVersion: row.pack_version, status: row.status, revision: row.revision,
        enabledByActorId: row.enabled_by_actor_id, enabledAt: row.enabled_at,
        disabledByActorId: row.disabled_by_actor_id, disabledAt: row.disabled_at, note: row.note,
      })
    })
  }

  find(workspaceId: string, scope: DiseasePackEnablement['scope'], packId: string): DiseasePackEnablement | undefined {
    return this.list(workspaceId).find(row => row.packId === packId && row.scope.kind === scope.kind
      && (scope.kind === 'hospital' || (row.scope.kind === 'department' && row.scope.departmentCode === scope.departmentCode)))
  }

  selected(workspaceId: string, scope: DiseasePackEnablement['scope']): DiseasePackEnablement[] {
    const selected = new Map<string, DiseasePackEnablement>()
    const rows = this.list(workspaceId)
    for (const row of rows) if (row.scope.kind === 'hospital') selected.set(row.packId, row)
    if (scope.kind === 'department') {
      for (const row of rows) if (row.scope.kind === 'department' && row.scope.departmentCode === scope.departmentCode) selected.set(row.packId, row)
    }
    return [...selected.values()].filter(row => row.status === 'enabled')
  }

  save(workspaceId: string, value: DiseasePackEnablement, expectedRevision: number): void {
    const current = this.find(workspaceId, value.scope, value.packId)
    if ((current?.revision ?? 0) !== expectedRevision) throw new DiseasePackRuntimeError('PACK_ENABLEMENT_REV_CONFLICT', '范围启停已变更，请重新读取修订号', 409)
    const scopeKey = value.scope.kind === 'hospital' ? '*' : value.scope.departmentCode
    if (current === undefined) {
      this.database.driver.prepare(`
        INSERT INTO disease_pack_enablement (workspace_id, scope_kind, scope_key, pack_id, pack_version, status, revision,
          enabled_by_actor_id, enabled_at, disabled_by_actor_id, disabled_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(workspaceId, value.scope.kind, scopeKey, value.packId, value.packVersion, value.status, value.revision,
        value.enabledByActorId, value.enabledAt, value.disabledByActorId, value.disabledAt, value.note)
    } else {
      const result = this.database.driver.prepare(`
        UPDATE disease_pack_enablement SET pack_version = ?, status = ?, revision = ?, enabled_by_actor_id = ?, enabled_at = ?,
          disabled_by_actor_id = ?, disabled_at = ?, note = ? WHERE workspace_id = ? AND scope_kind = ? AND scope_key = ? AND pack_id = ? AND revision = ?
      `).run(value.packVersion, value.status, value.revision, value.enabledByActorId, value.enabledAt, value.disabledByActorId, value.disabledAt,
        value.note, workspaceId, value.scope.kind, scopeKey, value.packId, expectedRevision)
      if (result.changes !== 1) throw new DiseasePackRuntimeError('PACK_ENABLEMENT_REV_CONFLICT', '范围启停已变更，请重新读取修订号', 409)
    }
  }
}
