import {
  resolveActorKind,
  type ClinMeshDatabase,
  type SqlPredicate,
  type SubjectSqlColumnRefs,
} from '../../../kernel/index.ts'
import type { AccessTaskContributor } from '../../identity/ports.ts'

const DIAGNOSTIC_SYSTEM_ROLES = new Set(['lis-system', 'ris-system', 'pathology-system'])

/**
 * 医技模块任务关联访问贡献器（归属 `diagnostics/infra/`，仅引用 `laboratory_request` 表）：
 * - 管理员（`administrator`）仅在执行具体报告更正管理任务时按报告／申请编号放行，不授予任何列表或临床浏览权限；
 * - 医技系统主体（LIS / RIS / 病理）仅放行其 `systemScope.requestId` 对应的单个申请所属病例／住院。
 */
export function createDiagnosticsAccessContributor(database: ClinMeshDatabase): AccessTaskContributor {
  return {
    id: 'diagnostics.task-access',
    ownerModuleId: 'diagnostics',
    roles: new Set(['administrator', 'lis-system', 'ris-system', 'pathology-system']),

    evaluateAdminTask(actor, task) {
      if (actor.roleCode !== 'administrator' || task.kind !== 'report-correction') {
        return false
      }
      const kindSql = task.requestKind === undefined ? '' : ' AND lr.request_kind = ?'
      const kindParams = task.requestKind === undefined ? [] : [task.requestKind]
      if (task.requestId !== undefined && task.diagnosticReportId !== undefined) {
        const matchedLatest = database.driver.prepare(`
          SELECT 1
          FROM laboratory_request AS lr
          WHERE lr.workspace_id = ?
            AND lr.epoch = ?
            AND lr.request_id = ?
            AND lr.diagnostic_report_id = ?${kindSql}
          LIMIT 1
        `).get(
          actor.workspaceId,
          actor.epoch,
          task.requestId,
          task.diagnosticReportId,
          ...kindParams,
        ) !== undefined
        if (matchedLatest) return true
        return database.driver.prepare(`
          SELECT 1
          FROM laboratory_report_revision AS rev
          JOIN laboratory_request AS lr
            ON lr.workspace_id = rev.workspace_id
           AND lr.epoch = rev.epoch
           AND lr.request_id = rev.request_id
          WHERE rev.workspace_id = ?
            AND rev.epoch = ?
            AND rev.request_id = ?
            AND (rev.diagnostic_report_id = ? OR rev.revision_of_diagnostic_report_id = ?)${kindSql}
          LIMIT 1
        `).get(
          actor.workspaceId,
          actor.epoch,
          task.requestId,
          task.diagnosticReportId,
          task.diagnosticReportId,
          ...kindParams,
        ) !== undefined
      }
      if (task.requestId !== undefined) {
        return database.driver.prepare(`
          SELECT 1
          FROM laboratory_request AS lr
          WHERE lr.workspace_id = ? AND lr.epoch = ? AND lr.request_id = ?${kindSql}
          LIMIT 1
        `).get(actor.workspaceId, actor.epoch, task.requestId, ...kindParams) !== undefined
      }
      if (task.diagnosticReportId !== undefined) {
        const matchedLatest = database.driver.prepare(`
          SELECT 1
          FROM laboratory_request AS lr
          WHERE lr.workspace_id = ? AND lr.epoch = ? AND lr.diagnostic_report_id = ?${kindSql}
          LIMIT 1
        `).get(actor.workspaceId, actor.epoch, task.diagnosticReportId, ...kindParams) !== undefined
        if (matchedLatest) return true
        return database.driver.prepare(`
          SELECT 1
          FROM laboratory_report_revision AS rev
          JOIN laboratory_request AS lr
            ON lr.workspace_id = rev.workspace_id
           AND lr.epoch = rev.epoch
           AND lr.request_id = rev.request_id
          WHERE rev.workspace_id = ?
            AND rev.epoch = ?
            AND (rev.diagnostic_report_id = ? OR rev.revision_of_diagnostic_report_id = ?)${kindSql}
          LIMIT 1
        `).get(
          actor.workspaceId,
          actor.epoch,
          task.diagnosticReportId,
          task.diagnosticReportId,
          ...kindParams,
        ) !== undefined
      }
      return false
    },

    evaluateSubject(actor, input) {
      if (resolveActorKind(actor) !== 'system' || !DIAGNOSTIC_SYSTEM_ROLES.has(actor.roleCode)) {
        return undefined
      }
      const requestId = actor.systemScope?.requestId
      if (requestId === undefined) return undefined
      const matched = database.driver.prepare(`
        SELECT 1
        FROM laboratory_request
        WHERE workspace_id = ? AND epoch = ? AND request_id = ? AND case_id = ?
        LIMIT 1
      `).get(actor.workspaceId, actor.epoch, requestId, input.subjectId) !== undefined
      return matched ? { canRead: true, canWrite: true } : undefined
    },

    buildSubjectPredicate(actor, refs: SubjectSqlColumnRefs): SqlPredicate | undefined {
      if (resolveActorKind(actor) !== 'system' || !DIAGNOSTIC_SYSTEM_ROLES.has(actor.roleCode)) {
        return undefined
      }
      const requestId = actor.systemScope?.requestId
      if (requestId === undefined) return undefined
      return {
        sql: `EXISTS (
          SELECT 1
          FROM laboratory_request AS lr
          WHERE lr.workspace_id = ${refs.workspaceIdExpr}
            AND lr.epoch = ${refs.epochExpr}
            AND lr.request_id = ?
            AND lr.case_id = ${refs.subjectIdExpr}
        )`,
        params: [requestId],
      }
    },
  }
}
