import type { ClinMeshDatabase, SqlPredicate, SubjectSqlColumnRefs } from '../../../kernel/index.ts'
import type { AccessTaskContributor } from '../../identity/ports.ts'

/**
 * 收费模块任务关联访问贡献器（归属 `billing/infra/`，仅引用 `billing` 自有表）：
 * - 收费员（`cashier`）仅可访问存在收费／缴费／退费／预交金／结算任务的门诊病例或住院记录；
 * - 收费模块关闭时不注册，对应判定自动失效。
 */
export function createBillingAccessContributor(database: ClinMeshDatabase): AccessTaskContributor {
  return {
    id: 'billing.task-access',
    ownerModuleId: 'billing',
    roles: new Set(['cashier']),

    evaluateSubject(actor, input) {
      if (actor.roleCode !== 'cashier') return undefined
      if (input.subjectKind === 'outpatient') {
        const hasTask = database.driver.prepare(`
          SELECT 1 WHERE
            EXISTS (
              SELECT 1 FROM charge_record
              WHERE workspace_id = ? AND epoch = ? AND case_id = ?
            )
            OR EXISTS (
              SELECT 1 FROM outpatient_investigation_billing
              WHERE workspace_id = ? AND epoch = ? AND case_id = ?
            )
            OR EXISTS (
              SELECT 1 FROM collection_transaction
              WHERE workspace_id = ? AND epoch = ? AND owner_kind = 'outpatient' AND owner_id = ?
            )
            OR EXISTS (
              SELECT 1 FROM refund_transaction
              WHERE workspace_id = ? AND epoch = ? AND owner_kind = 'outpatient' AND owner_id = ?
            )
        `).get(
          actor.workspaceId, actor.epoch, input.subjectId,
          actor.workspaceId, actor.epoch, input.subjectId,
          actor.workspaceId, actor.epoch, input.subjectId,
          actor.workspaceId, actor.epoch, input.subjectId,
        ) !== undefined
        return hasTask ? { canRead: true, canWrite: true } : undefined
      }
      if (input.subjectKind !== 'inpatient') return undefined
      const hasInpatientBilling = database.driver.prepare(`
        SELECT 1 WHERE
          EXISTS (
            SELECT 1 FROM inpatient_charge
            WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          )
          OR EXISTS (
            SELECT 1 FROM inpatient_deposit
            WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          )
          OR EXISTS (
            SELECT 1 FROM inpatient_settlement
            WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          )
          OR EXISTS (
            SELECT 1 FROM inpatient_payment_allocation
            WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          )
          OR EXISTS (
            SELECT 1 FROM collection_transaction
            WHERE workspace_id = ? AND epoch = ? AND owner_kind = 'inpatient' AND owner_id = ?
          )
          OR EXISTS (
            SELECT 1 FROM refund_transaction
            WHERE workspace_id = ? AND epoch = ? AND owner_kind = 'inpatient' AND owner_id = ?
          )
      `).get(
        actor.workspaceId, actor.epoch, input.subjectId,
        actor.workspaceId, actor.epoch, input.subjectId,
        actor.workspaceId, actor.epoch, input.subjectId,
        actor.workspaceId, actor.epoch, input.subjectId,
        actor.workspaceId, actor.epoch, input.subjectId,
        actor.workspaceId, actor.epoch, input.subjectId,
      ) !== undefined
      return hasInpatientBilling ? { canRead: true, canWrite: true } : undefined
    },

    buildSubjectPredicate(actor, refs: SubjectSqlColumnRefs, context): SqlPredicate | undefined {
      if (actor.roleCode !== 'cashier') return undefined
      const ws = refs.workspaceIdExpr
      const ep = refs.epochExpr
      const sub = refs.subjectIdExpr
      if (context.subjectKind === 'outpatient') {
        return {
          sql: `(
            EXISTS (
              SELECT 1 FROM charge_record AS cr
              WHERE cr.workspace_id = ${ws} AND cr.epoch = ${ep} AND cr.case_id = ${sub}
            )
            OR EXISTS (
              SELECT 1 FROM outpatient_investigation_billing AS oib
              WHERE oib.workspace_id = ${ws} AND oib.epoch = ${ep} AND oib.case_id = ${sub}
            )
            OR EXISTS (
              SELECT 1 FROM collection_transaction AS ct
              WHERE ct.workspace_id = ${ws} AND ct.epoch = ${ep}
                AND ct.owner_kind = 'outpatient' AND ct.owner_id = ${sub}
            )
            OR EXISTS (
              SELECT 1 FROM refund_transaction AS rt
              WHERE rt.workspace_id = ${ws} AND rt.epoch = ${ep}
                AND rt.owner_kind = 'outpatient' AND rt.owner_id = ${sub}
            )
          )`,
          params: [],
        }
      }
      if (context.subjectKind !== 'inpatient') return undefined
      return {
        sql: `(
          EXISTS (
            SELECT 1 FROM inpatient_charge AS ic
            WHERE ic.workspace_id = ${ws} AND ic.epoch = ${ep} AND ic.admission_id = ${sub}
          )
          OR EXISTS (
            SELECT 1 FROM inpatient_deposit AS idp
            WHERE idp.workspace_id = ${ws} AND idp.epoch = ${ep} AND idp.admission_id = ${sub}
          )
          OR EXISTS (
            SELECT 1 FROM inpatient_settlement AS ist
            WHERE ist.workspace_id = ${ws} AND ist.epoch = ${ep} AND ist.admission_id = ${sub}
          )
          OR EXISTS (
            SELECT 1 FROM inpatient_payment_allocation AS ipa
            WHERE ipa.workspace_id = ${ws} AND ipa.epoch = ${ep} AND ipa.admission_id = ${sub}
          )
          OR EXISTS (
            SELECT 1 FROM collection_transaction AS ct
            WHERE ct.workspace_id = ${ws} AND ct.epoch = ${ep}
              AND ct.owner_kind = 'inpatient' AND ct.owner_id = ${sub}
          )
          OR EXISTS (
            SELECT 1 FROM refund_transaction AS rt
            WHERE rt.workspace_id = ${ws} AND rt.epoch = ${ep}
              AND rt.owner_kind = 'inpatient' AND rt.owner_id = ${sub}
          )
        )`,
        params: [],
      }
    },
  }
}
