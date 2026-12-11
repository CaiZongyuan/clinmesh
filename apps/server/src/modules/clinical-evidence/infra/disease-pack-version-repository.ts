import { z } from 'zod'
import { installedDiseasePackVersionSchema, type InstalledDiseasePackVersion } from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError } from '@clinmesh/core/disease-pack'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

const rowSchema = z.strictObject({
  workspace_id: z.string(), pack_id: z.string(), pack_version: z.string(), content_hash: z.string(), publisher: z.string(),
  signing_key_id: z.string().nullable(), trust_level: z.string(), manifest_json: z.string(), signature_json: z.string().nullable(),
  compatibility_json: z.string(), exam_result_json: z.string(), operator_locks_json: z.string(), artifact_key: z.string(),
  installed_by_actor_id: z.string().nullable(), installed_at: z.string(),
})
function parseRow(raw: unknown) {
  const row = rowSchema.parse(raw)
  return { workspaceId: row.workspace_id, version: installedDiseasePackVersionSchema.parse({
    packId: row.pack_id, packVersion: row.pack_version, contentHash: row.content_hash, publisher: row.publisher,
    signingKeyId: row.signing_key_id, trustLevel: row.trust_level, manifest: JSON.parse(row.manifest_json),
    signature: row.signature_json === null ? null : JSON.parse(row.signature_json), compatibility: JSON.parse(row.compatibility_json),
    examResult: JSON.parse(row.exam_result_json), operatorLocks: JSON.parse(row.operator_locks_json), artifactKey: row.artifact_key,
    installedByActorId: row.installed_by_actor_id, installedAt: row.installed_at,
  }) }
}

export class DiseasePackVersionRepository {
  constructor(readonly database: ClinMeshDatabase) {}

  list(workspaceId?: string, packId?: string) {
    const rows = workspaceId === undefined
      ? this.database.driver.prepare('SELECT * FROM disease_pack_version ORDER BY workspace_id, pack_id, pack_version').all()
      : this.database.driver.prepare('SELECT * FROM disease_pack_version WHERE workspace_id = ? AND (? IS NULL OR pack_id = ?) ORDER BY pack_id, pack_version')
        .all(workspaceId, packId ?? null, packId ?? null)
    return rows.map(parseRow)
  }

  isBuiltinArtifact(artifact: { contentHash: string; manifest: { id: string; version: string } }): boolean {
    const rows = this.database.driver.prepare("SELECT * FROM disease_pack_version WHERE content_hash = ? AND trust_level = 'builtin'").all(artifact.contentHash)
    return rows.map(parseRow).some(({ version }) => version.packId === artifact.manifest.id && version.packVersion === artifact.manifest.version)
  }

  assertIdentityAndLocks(candidate: Pick<InstalledDiseasePackVersion, 'packId' | 'packVersion' | 'contentHash' | 'operatorLocks'>): void {
    for (const { version: existing } of this.list()) {
      if (existing.packId !== candidate.packId) continue
      if (existing.packVersion === candidate.packVersion && existing.contentHash !== candidate.contentHash) {
        throw new DiseasePackValidationError('PACK_VERSION_CONTENT_CONFLICT', `专病包 ${candidate.packId}@${candidate.packVersion} 已对应其他内容`, 409)
      }
      for (const lock of candidate.operatorLocks) {
        if (existing.operatorLocks.some(old => old.id === lock.id && old.version === lock.version && old.implementationSha256 !== lock.implementationSha256)) {
          throw new DiseasePackValidationError('PACK_OPERATOR_VERSION_CONFLICT', `算子 ${candidate.packId}/${lock.id}@${lock.version} 的历史实现已锁定，修改须升算子版本`, 409)
        }
      }
    }
  }

  register(workspaceId: string, version: InstalledDiseasePackVersion, rawManifest: string): InstalledDiseasePackVersion {
    this.assertIdentityAndLocks(version)
    const existing = this.list(workspaceId, version.packId).find(row => row.version.packVersion === version.packVersion)
    if (existing !== undefined) return existing.version
    this.database.driver.prepare(`
      INSERT INTO disease_pack_version (
        workspace_id, pack_id, pack_version, content_hash, publisher, signing_key_id, trust_level, manifest_json,
        signature_json, compatibility_json, exam_result_json, operator_locks_json, artifact_key, installed_by_actor_id, installed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(workspaceId, version.packId, version.packVersion, version.contentHash, version.publisher, version.signingKeyId, version.trustLevel,
      rawManifest, version.signature === null ? null : JSON.stringify(version.signature), JSON.stringify(version.compatibility),
      JSON.stringify(version.examResult), JSON.stringify(version.operatorLocks), version.artifactKey, version.installedByActorId, version.installedAt)
    return version
  }
}
