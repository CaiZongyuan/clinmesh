import type { ClinMeshDatabase, SqlPredicate, SubjectSqlColumnRefs } from '../../../kernel/index.ts'
import type { AccessTaskContributor } from '../../identity/ports.ts'

/**
 * DRG 模块任务关联访问贡献器（归属 `drg-cn/infra/`，仅引用 `drg-cn` 自有表）：
 * - 医保办（`medical-insurance`）：存在 DRG 医保核定记录的住院；
 * - 病案人员（`medical-records`）：存在术后 DRG 核查或待办的住院；
 * - `drg-cn` 关闭时不注册，自动失效。
 */
export function createDrgAccessContributor(database: ClinMeshDatabase): AccessTaskContributor {
  return {
    id: 'drg-cn.task-access',
    ownerModuleId: 'drg-cn',
    roles: new Set(['medical-insurance', 'medical-records']),

    evaluateSubject(actor, input) {
      if (input.subjectKind !== 'inpatient') return undefined
      if (actor.roleCode === 'medical-insurance') {
        const hasReview = database.driver.prepare(`
          SELECT 1
          FROM inpatient_drg_payer_review
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          LIMIT 1
        `).get(actor.workspaceId, actor.epoch, input.subjectId) !== undefined
        return hasReview ? { canRead: true, canWrite: true } : undefined
      }
      if (actor.roleCode === 'medical-records') {
        const hasDrgTask = database.driver.prepare(`
          SELECT 1 WHERE
            EXISTS (
              SELECT 1 FROM inpatient_drg_review
              WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
            )
            OR EXISTS (
              SELECT 1 FROM inpatient_drg_review_todo
              WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
            )
        `).get(
          actor.workspaceId, actor.epoch, input.subjectId,
          actor.workspaceId, actor.epoch, input.subjectId,
        ) !== undefined
        return hasDrgTask ? { canRead: true, canWrite: true } : undefined
      }
      return undefined
    },

    buildSubjectPredicate(actor, refs: SubjectSqlColumnRefs, context): SqlPredicate | undefined {
      if (context.subjectKind !== 'inpatient') return undefined
      const ws = refs.workspaceIdExpr
      const ep = refs.epochExpr
      const sub = refs.subjectIdExpr
      if (actor.roleCode === 'medical-insurance') {
        return {
          sql: `EXISTS (
            SELECT 1
            FROM inpatient_drg_payer_review AS pr
            WHERE pr.workspace_id = ${ws} AND pr.epoch = ${ep} AND pr.admission_id = ${sub}
          )`,
          params: [],
        }
      }
      if (actor.roleCode === 'medical-records') {
        return {
          sql: `(
            EXISTS (
              SELECT 1
              FROM inpatient_drg_review AS dr
              WHERE dr.workspace_id = ${ws} AND dr.epoch = ${ep} AND dr.admission_id = ${sub}
            )
            OR EXISTS (
              SELECT 1
              FROM inpatient_drg_review_todo AS dt
              WHERE dt.workspace_id = ${ws} AND dt.epoch = ${ep} AND dt.admission_id = ${sub}
            )
          )`,
          params: [],
        }
      }
      return undefined
    },
  }
}
