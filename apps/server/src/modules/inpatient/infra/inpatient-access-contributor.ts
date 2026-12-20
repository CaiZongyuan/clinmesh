import type {
  ClinMeshDatabase,
  PatientSqlColumnRefs,
  SqlPredicate,
  SubjectSqlColumnRefs,
} from '../../../kernel/index.ts'
import { SQL_FALSE } from '../../../kernel/index.ts'
import type { AccessTaskContributor } from '../../identity/ports.ts'

export interface InpatientAccessContributorOptions {
  /** 是否同时启用了收费模块；关闭收费模块时，收费员的住院待结算／收预交金贡献判定一并关闭。 */
  readonly billingEnabled: boolean
}

/**
 * 住院模块任务关联访问贡献器（归属 `inpatient/infra/`，仅引用 `inpatient` 自有表）：
 * - 挂号员（`registrar`）：住院登记与住院证全院待办放行；
 * - 病案人员（`medical-records`）：已入科／离院／已有病案修订或审核归档任务的住院患者；
 * - 医保办（`medical-insurance`）：已提交首页修订、已离院／清床或已审核归档的住院患者；
 * - 收费员（`cashier`，仅 `billing` 模块启用时）：财务未结清住院（支持收预交金与出院结算）；
 * - 目标病区医生与护士（`inpatient-doctor`、`ward-nurse`）：待接收转科（`requested` / `handed-over`）的只读放行。
 */
export function createInpatientAccessContributor(
  database: ClinMeshDatabase,
  options: InpatientAccessContributorOptions,
): AccessTaskContributor {
  const roles = new Set<string>([
    'registrar',
    'medical-records',
    'medical-insurance',
    'inpatient-doctor',
    'ward-nurse',
    ...(options.billingEnabled ? ['cashier'] : []),
  ])

  const medicalRecordsAdmissionCondition = (alias: string): string => `(
    ${alias}.status IN ('admitted', 'discharge-pending', 'departed', 'cleared')
    OR ${alias}.record_status IN ('reviewed', 'archived')
    OR EXISTS (
      SELECT 1 FROM inpatient_record_revision AS irr
      WHERE irr.workspace_id = ${alias}.workspace_id
        AND irr.epoch = ${alias}.epoch
        AND irr.admission_id = ${alias}.admission_id
    )
    OR EXISTS (
      SELECT 1 FROM inpatient_record_review AS irv
      WHERE irv.workspace_id = ${alias}.workspace_id
        AND irv.epoch = ${alias}.epoch
        AND irv.admission_id = ${alias}.admission_id
    )
    OR EXISTS (
      SELECT 1 FROM inpatient_record_archive AS ira
      WHERE ira.workspace_id = ${alias}.workspace_id
        AND ira.epoch = ${alias}.epoch
        AND ira.admission_id = ${alias}.admission_id
    )
  )`

  const medicalInsuranceAdmissionCondition = (alias: string): string => `(
    ${alias}.record_status IN ('reviewed', 'archived')
    OR ${alias}.status IN ('departed', 'cleared')
    OR EXISTS (
      SELECT 1 FROM inpatient_record_revision AS irr
      WHERE irr.workspace_id = ${alias}.workspace_id
        AND irr.epoch = ${alias}.epoch
        AND irr.admission_id = ${alias}.admission_id
    )
  )`

  return {
    id: 'inpatient.task-access',
    ownerModuleId: 'inpatient',
    roles,

    evaluateSubject(actor, input) {
      if (input.subjectKind !== 'inpatient') return undefined
      if (actor.roleCode === 'registrar') {
        const exists = database.driver.prepare(`
          SELECT 1 FROM inpatient_admission
          WHERE workspace_id = ? AND epoch = ? AND admission_id = ?
          LIMIT 1
        `).get(actor.workspaceId, actor.epoch, input.subjectId) !== undefined
        return exists ? { canRead: true, canWrite: true } : undefined
      }
      if (actor.roleCode === 'medical-records') {
        const matched = database.driver.prepare(`
          SELECT 1
          FROM inpatient_admission AS ia
          WHERE ia.workspace_id = ? AND ia.epoch = ? AND ia.admission_id = ?
            AND ${medicalRecordsAdmissionCondition('ia')}
          LIMIT 1
        `).get(actor.workspaceId, actor.epoch, input.subjectId) !== undefined
        return matched ? { canRead: true, canWrite: true } : undefined
      }
      if (actor.roleCode === 'medical-insurance') {
        const matched = database.driver.prepare(`
          SELECT 1
          FROM inpatient_admission AS ia
          WHERE ia.workspace_id = ? AND ia.epoch = ? AND ia.admission_id = ?
            AND ${medicalInsuranceAdmissionCondition('ia')}
          LIMIT 1
        `).get(actor.workspaceId, actor.epoch, input.subjectId) !== undefined
        return matched ? { canRead: true, canWrite: true } : undefined
      }
      if (actor.roleCode === 'cashier' && options.billingEnabled) {
        const matched = database.driver.prepare(`
          SELECT 1
          FROM inpatient_admission AS ia
          WHERE ia.workspace_id = ? AND ia.epoch = ? AND ia.admission_id = ?
            AND ia.financial_status = 'open'
          LIMIT 1
        `).get(actor.workspaceId, actor.epoch, input.subjectId) !== undefined
        return matched ? { canRead: true, canWrite: true } : undefined
      }
      if (
        (actor.roleCode === 'inpatient-doctor' || actor.roleCode === 'ward-nurse')
        && actor.organizationId !== undefined
        && actor.locationId !== undefined
      ) {
        const incoming = database.driver.prepare(`
          SELECT 1
          FROM inpatient_transfer
          WHERE workspace_id = ? AND epoch = ?
            AND admission_id = ?
            AND status IN ('requested', 'handed-over')
            AND target_organization_id = ?
            AND target_ward_id = ?
          LIMIT 1
        `).get(
          actor.workspaceId,
          actor.epoch,
          input.subjectId,
          actor.organizationId,
          actor.locationId,
        ) !== undefined
        return incoming ? { canRead: true, canWrite: false } : undefined
      }
      return undefined
    },

    buildSubjectPredicate(actor, refs: SubjectSqlColumnRefs, context): SqlPredicate | undefined {
      if (context.subjectKind !== 'inpatient') return undefined
      const ws = refs.workspaceIdExpr
      const ep = refs.epochExpr
      const sub = refs.subjectIdExpr

      if (actor.roleCode === 'registrar') {
        return {
          sql: `EXISTS (
            SELECT 1 FROM inpatient_admission AS ia
            WHERE ia.workspace_id = ${ws} AND ia.epoch = ${ep} AND ia.admission_id = ${sub}
          )`,
          params: [],
        }
      }
      if (actor.roleCode === 'medical-records') {
        return {
          sql: `EXISTS (
            SELECT 1 FROM inpatient_admission AS ia
            WHERE ia.workspace_id = ${ws} AND ia.epoch = ${ep} AND ia.admission_id = ${sub}
              AND ${medicalRecordsAdmissionCondition('ia')}
          )`,
          params: [],
        }
      }
      if (actor.roleCode === 'medical-insurance') {
        return {
          sql: `EXISTS (
            SELECT 1 FROM inpatient_admission AS ia
            WHERE ia.workspace_id = ${ws} AND ia.epoch = ${ep} AND ia.admission_id = ${sub}
              AND ${medicalInsuranceAdmissionCondition('ia')}
          )`,
          params: [],
        }
      }
      if (actor.roleCode === 'cashier' && options.billingEnabled) {
        return {
          sql: `EXISTS (
            SELECT 1 FROM inpatient_admission AS ia
            WHERE ia.workspace_id = ${ws} AND ia.epoch = ${ep} AND ia.admission_id = ${sub}
              AND ia.financial_status = 'open'
          )`,
          params: [],
        }
      }
      if (
        context.mode === 'read'
        && (actor.roleCode === 'inpatient-doctor' || actor.roleCode === 'ward-nurse')
        && actor.organizationId !== undefined
        && actor.locationId !== undefined
      ) {
        return {
          sql: `EXISTS (
            SELECT 1 FROM inpatient_transfer AS it
            WHERE it.workspace_id = ${ws} AND it.epoch = ${ep}
              AND it.admission_id = ${sub}
              AND it.status IN ('requested', 'handed-over')
              AND it.target_organization_id = ?
              AND it.target_ward_id = ?
          )`,
          params: [actor.organizationId, actor.locationId],
        }
      }
      return undefined
    },

    buildPatientPredicate(actor, refs: PatientSqlColumnRefs): SqlPredicate | undefined {
      const ws = refs.workspaceIdExpr
      const ep = refs.epochExpr
      const pat = refs.patientIdExpr
      if (actor.roleCode === 'registrar') {
        // 挂号员不通过住院任务贡献获得非 Patient 临床资源的患者级放行；Patient 检索由 includeRegistrarHospitalWide 放行。
        return SQL_FALSE
      }
      if (actor.roleCode === 'medical-records') {
        return {
          sql: `EXISTS (
            SELECT 1 FROM inpatient_admission AS ia
            WHERE ia.workspace_id = ${ws} AND ia.epoch = ${ep} AND ia.patient_id = ${pat}
              AND ${medicalRecordsAdmissionCondition('ia')}
          )`,
          params: [],
        }
      }
      if (actor.roleCode === 'medical-insurance') {
        return {
          sql: `EXISTS (
            SELECT 1 FROM inpatient_admission AS ia
            WHERE ia.workspace_id = ${ws} AND ia.epoch = ${ep} AND ia.patient_id = ${pat}
              AND ${medicalInsuranceAdmissionCondition('ia')}
          )`,
          params: [],
        }
      }
      if (actor.roleCode === 'cashier' && options.billingEnabled) {
        return {
          sql: `EXISTS (
            SELECT 1 FROM inpatient_admission AS ia
            WHERE ia.workspace_id = ${ws} AND ia.epoch = ${ep} AND ia.patient_id = ${pat}
              AND ia.financial_status = 'open'
          )`,
          params: [],
        }
      }
      if (
        (actor.roleCode === 'inpatient-doctor' || actor.roleCode === 'ward-nurse')
        && actor.organizationId !== undefined
        && actor.locationId !== undefined
      ) {
        return {
          sql: `EXISTS (
            SELECT 1
            FROM inpatient_admission AS ia
            JOIN inpatient_transfer AS it
              ON it.workspace_id = ia.workspace_id
             AND it.epoch = ia.epoch
             AND it.admission_id = ia.admission_id
            WHERE ia.workspace_id = ${ws} AND ia.epoch = ${ep} AND ia.patient_id = ${pat}
              AND it.status IN ('requested', 'handed-over')
              AND it.target_organization_id = ?
              AND it.target_ward_id = ?
          )`,
          params: [actor.organizationId, actor.locationId],
        }
      }
      return undefined
    },
  }
}
