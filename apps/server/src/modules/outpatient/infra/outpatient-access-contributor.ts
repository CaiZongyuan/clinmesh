import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import type {
  ClinMeshDatabase,
  PatientSqlColumnRefs,
  SqlPredicate,
  SubjectSqlColumnRefs,
} from '../../../kernel/index.ts'
import type { AccessTaskContributor } from '../../identity/ports.ts'

export function shanghaiBusinessDayUtcWindow(currentBusinessTime: string): {
  readonly businessDate: string
  readonly dayStartIso: string
  readonly nextDayStartIso: string
} {
  const businessDate = shanghaiBusinessDate(currentBusinessTime)
  const dayStartMs = Date.parse(`${businessDate}T00:00:00+08:00`)
  return {
    businessDate,
    dayStartIso: new Date(dayStartMs).toISOString(),
    nextDayStartIso: new Date(dayStartMs + 86_400_000).toISOString(),
  }
}

/**
 * 门诊模块分诊护士任务关联访问贡献器（归属 `outpatient/infra/`，仅引用 `outpatient_case`、`triage_record` 表）：
 * - 分诊护士（`triage-nurse`）仅可访问待分诊病例（可读写）与业务时钟当日已分诊病例（只读）。
 */
export function createOutpatientAccessContributor(database: ClinMeshDatabase): AccessTaskContributor {
  return {
    id: 'outpatient.triage-access',
    ownerModuleId: 'outpatient',
    roles: new Set(['triage-nurse']),

    evaluateSubject(actor, input) {
      if (actor.roleCode !== 'triage-nurse' || input.subjectKind !== 'outpatient') {
        return undefined
      }
      const { dayStartIso, nextDayStartIso } = shanghaiBusinessDayUtcWindow(input.currentBusinessTime)
      const awaiting = database.driver.prepare(`
        SELECT 1
        FROM outpatient_case
        WHERE workspace_id = ? AND epoch = ? AND case_id = ? AND status = 'awaiting-triage'
        LIMIT 1
      `).get(actor.workspaceId, actor.epoch, input.subjectId) !== undefined
      if (awaiting) {
        return { canRead: true, canWrite: true }
      }
      const triagedToday = database.driver.prepare(`
        SELECT 1
        FROM triage_record
        WHERE workspace_id = ? AND epoch = ? AND case_id = ?
          AND julianday(recorded_at) >= julianday(?)
          AND julianday(recorded_at) < julianday(?)
        LIMIT 1
      `).get(actor.workspaceId, actor.epoch, input.subjectId, dayStartIso, nextDayStartIso) !== undefined
      return triagedToday ? { canRead: true, canWrite: false } : undefined
    },

    buildSubjectPredicate(actor, refs: SubjectSqlColumnRefs, context): SqlPredicate | undefined {
      if (actor.roleCode !== 'triage-nurse' || context.subjectKind !== 'outpatient') {
        return undefined
      }
      const ws = refs.workspaceIdExpr
      const ep = refs.epochExpr
      const sub = refs.subjectIdExpr
      if (context.mode === 'write') {
        return {
          sql: `EXISTS (
            SELECT 1
            FROM outpatient_case AS oc
            WHERE oc.workspace_id = ${ws} AND oc.epoch = ${ep} AND oc.case_id = ${sub}
              AND oc.status = 'awaiting-triage'
          )`,
          params: [],
        }
      }
      const { dayStartIso, nextDayStartIso } = shanghaiBusinessDayUtcWindow(context.currentBusinessTime)
      return {
        sql: `(
          EXISTS (
            SELECT 1
            FROM outpatient_case AS oc
            WHERE oc.workspace_id = ${ws} AND oc.epoch = ${ep} AND oc.case_id = ${sub}
              AND oc.status = 'awaiting-triage'
          )
          OR EXISTS (
            SELECT 1
            FROM triage_record AS tr
            WHERE tr.workspace_id = ${ws} AND tr.epoch = ${ep} AND tr.case_id = ${sub}
              AND julianday(tr.recorded_at) >= julianday(?)
              AND julianday(tr.recorded_at) < julianday(?)
          )
        )`,
        params: [dayStartIso, nextDayStartIso],
      }
    },

    buildPatientPredicate(actor, refs: PatientSqlColumnRefs, context): SqlPredicate | undefined {
      if (actor.roleCode !== 'triage-nurse') return undefined
      const { dayStartIso, nextDayStartIso } = shanghaiBusinessDayUtcWindow(context.currentBusinessTime)
      return {
        sql: `EXISTS (
          SELECT 1
          FROM outpatient_case AS oc
          WHERE oc.workspace_id = ${refs.workspaceIdExpr}
            AND oc.epoch = ${refs.epochExpr}
            AND oc.patient_id = ${refs.patientIdExpr}
            AND (
              oc.status = 'awaiting-triage'
              OR EXISTS (
                SELECT 1
                FROM triage_record AS tr
                WHERE tr.workspace_id = oc.workspace_id
                  AND tr.epoch = oc.epoch
                  AND tr.case_id = oc.case_id
                  AND julianday(tr.recorded_at) >= julianday(?)
                  AND julianday(tr.recorded_at) < julianday(?)
              )
            )
        )`,
        params: [dayStartIso, nextDayStartIso],
      }
    },
  }
}
