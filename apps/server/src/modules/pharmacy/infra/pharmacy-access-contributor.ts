import type { ClinMeshDatabase, SqlPredicate, SubjectSqlColumnRefs } from '../../../kernel/index.ts'
import type { AccessTaskContributor } from '../../identity/ports.ts'

/**
 * 药房模块任务关联访问贡献器（归属 `pharmacy/infra/`，仅引用 `prescription`、`inpatient_order` 表）：
 * - 药师（`pharmacist`）仅可访问存在非草稿处方（门诊）或药品医嘱（住院）的患者／主体；
 * - 药房模块关闭时不注册，对应判定自动失效。
 */
export function createPharmacyAccessContributor(database: ClinMeshDatabase): AccessTaskContributor {
  return {
    id: 'pharmacy.task-access',
    ownerModuleId: 'pharmacy',
    roles: new Set(['pharmacist']),

    evaluateSubject(actor, input) {
      if (actor.roleCode !== 'pharmacist') return undefined
      if (input.subjectKind === 'outpatient') {
        const hasTask = database.driver.prepare(`
          SELECT 1
          FROM prescription
          WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status <> 'draft'
          LIMIT 1
        `).get(actor.workspaceId, actor.epoch, input.subjectId) !== undefined
        return hasTask ? { canRead: true, canWrite: true } : undefined
      }
      if (input.subjectKind !== 'inpatient') return undefined
      const hasOrder = database.driver.prepare(`
        SELECT 1
        FROM inpatient_order
        WHERE workspace_id = ? AND epoch = ? AND admission_id = ? AND kind = 'medication'
        LIMIT 1
      `).get(actor.workspaceId, actor.epoch, input.subjectId) !== undefined
      return hasOrder ? { canRead: true, canWrite: true } : undefined
    },

    buildSubjectPredicate(actor, refs: SubjectSqlColumnRefs, context): SqlPredicate | undefined {
      if (actor.roleCode !== 'pharmacist') return undefined
      if (context.subjectKind === 'outpatient') {
        return {
          sql: `EXISTS (
            SELECT 1
            FROM prescription AS rx
            WHERE rx.workspace_id = ${refs.workspaceIdExpr}
              AND rx.epoch = ${refs.epochExpr}
              AND rx.case_id = ${refs.subjectIdExpr}
              AND rx.status <> 'draft'
          )`,
          params: [],
        }
      }
      if (context.subjectKind !== 'inpatient') return undefined
      return {
        sql: `EXISTS (
          SELECT 1
          FROM inpatient_order AS io
          WHERE io.workspace_id = ${refs.workspaceIdExpr}
            AND io.epoch = ${refs.epochExpr}
            AND io.admission_id = ${refs.subjectIdExpr}
            AND io.kind = 'medication'
        )`,
        params: [],
      }
    },
  }
}
