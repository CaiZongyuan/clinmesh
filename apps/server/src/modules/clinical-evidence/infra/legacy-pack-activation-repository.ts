import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'

export const legacyActivationSchema = z.strictObject({
  workspace_id: z.string(), epoch: z.string(), pack_id: z.string(), pack_version: z.string(),
  source_fingerprint: z.string(), pack_dir: z.string().nullable(), activated_by_actor_id: z.string(),
  activated_at: z.string(), note: z.string().nullable(),
})
export class LegacyPackActivationRepository {
  constructor(readonly database: ClinMeshDatabase) {}
  exists(): boolean {
    return this.database.driver.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'disease_pack_registry_activation'").get() !== undefined
  }
  list() {
    if (!this.exists()) return []
    return this.database.driver.prepare('SELECT * FROM disease_pack_registry_activation ORDER BY workspace_id, epoch, pack_id').all().map(raw => legacyActivationSchema.parse(raw))
  }
  retire(): void {
    this.database.driver.exec('DROP TABLE disease_pack_registry_activation')
  }
}
