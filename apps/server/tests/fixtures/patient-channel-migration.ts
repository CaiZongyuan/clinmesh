import type { ClinMeshDatabase } from '../../src/infrastructure/sqlite/database.ts'

// 仅用于迁移完成后手工创建工作区的新库。旧库必须依靠 0169 自行回填。
export function seedPatientChannelPrincipals(database: ClinMeshDatabase): void {
  const insert = database.driver.prepare(`
    INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at)
    SELECT workspace_id, ?, 'system', 'active', created_at FROM workspace
  `)
  for (const actorId of ['actor-previsit-intake-system', 'system:followup', 'system:patient-channel',
    'system:simulation-registrar', 'system:simulation-triage', 'system:simulation-cashier']) {
    insert.run(actorId)
  }
}
