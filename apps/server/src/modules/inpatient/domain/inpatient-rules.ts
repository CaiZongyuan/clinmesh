import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import type { inpatientDischargeEventsSchema } from '@clinmesh/contracts/inpatient-discharge'
import type { inpatientRecordSnapshotSchema } from '@clinmesh/contracts/inpatient-record'
import { z } from 'zod'
import { InpatientError } from './inpatient-error.ts'

export type InpatientDischargeEventList = z.infer<typeof inpatientDischargeEventsSchema>['events']

export const INPATIENT_CLINICAL_ROLES = ['inpatient-doctor', 'ward-nurse'] as const
export const INPATIENT_READERS = [
  'registrar',
  'inpatient-doctor',
  'ward-nurse',
  'medical-records',
  'medical-insurance',
  'cashier',
] as const

export const INPATIENT_RECORD_READERS = ['inpatient-doctor', 'ward-nurse', 'medical-records'] as const

export const INPATIENT_HISTORY_PREFIX = 'inpatient:'

export const inpatientAdmissionRowSchema = z.object({
  admission_id: z.string(),
  patient_id: z.string(),
  inpatient_number: z.string(),
  admission_route: inpatientAdmissionSchema.shape.admissionRoute,
  referral_id: z.string().nullable(),
  ward_id: z.string(),
  organization_id: z.string(),
  status: inpatientAdmissionSchema.shape.status,
  financial_status: inpatientAdmissionSchema.shape.financialStatus,
  record_status: inpatientAdmissionSchema.shape.recordStatus,
  registered_at: z.string(),
  admitted_at: z.string().nullable(),
})

export type InpatientAdmissionRow = z.infer<typeof inpatientAdmissionRowSchema>

export interface InpatientAdmissionBinding {
  readonly id: string
  readonly patientId: string
  readonly organizationId: string
  readonly status: InpatientAdmissionRow['status']
  readonly financialStatus: InpatientAdmissionRow['financial_status']
  readonly row: InpatientAdmissionRow
}

export function assertInpatientWriteRole(roleCode: string, allowedRoles: readonly string[]): void {
  if (!allowedRoles.includes(roleCode)) {
    throw new InpatientError('INPATIENT_ROLE_FORBIDDEN', '当前岗位不能办理该住院业务', 403)
  }
}

export function assertInpatientReadRole(roleCode: string, allowedRoles: readonly string[]): void {
  if (!allowedRoles.includes(roleCode)) {
    throw new InpatientError('INPATIENT_ROLE_FORBIDDEN', '当前岗位不能读取该住院业务', 403)
  }
}

export function assertInpatientWardScope(
  roleCode: string,
  actorOrganizationId: string | undefined,
  actorLocationId: string | undefined,
  admission: Pick<InpatientAdmissionRow, 'organization_id' | 'ward_id'>,
): void {
  if (
    (INPATIENT_CLINICAL_ROLES as readonly string[]).includes(roleCode)
    && (actorOrganizationId !== admission.organization_id || actorLocationId !== admission.ward_id)
  ) {
    throw new InpatientError('INPATIENT_SCOPE_FORBIDDEN', '当前科室或病区不负责本次住院', 403)
  }
}

export function assertRecordNotArchived(recordStatus: string | undefined): void {
  if (recordStatus === 'archived') {
    throw new InpatientError('INPATIENT_RECORD_ARCHIVED', '病案已归档，只读可查')
  }
}

export function assertAdmissionBedActionAllowed(
  action: 'receive' | 'move-bed',
  status: InpatientAdmissionRow['status'],
): void {
  if (action === 'receive' ? status !== 'registered' : status !== 'admitted') {
    throw new InpatientError('INPATIENT_STATE_CONFLICT', '当前住院状态不允许接诊或转床')
  }
}

export function assertSwapBedsAllowed(
  left: { readonly id: string; readonly status: string; readonly bedId?: string | undefined; readonly wardId: string },
  right: { readonly id: string; readonly status: string; readonly bedId?: string | undefined; readonly wardId: string },
): void {
  if (left.id === right.id) {
    throw new InpatientError('INPATIENT_SWAP_INVALID', '换床必须指定两次不同住院')
  }
  if (
    left.status !== 'admitted'
    || right.status !== 'admitted'
    || left.bedId === undefined
    || right.bedId === undefined
    || left.wardId !== right.wardId
  ) {
    throw new InpatientError('INPATIENT_SWAP_INVALID', '换床仅限同病区两名已入科且占床的患者')
  }
}

export function dischargeActionTransition(action: 'issue' | 'depart' | 'recall' | 'clear'): {
  readonly fromStatus: InpatientAdmissionRow['status']
  readonly toStatus: InpatientAdmissionRow['status']
  readonly requiredFinancialStatus: InpatientAdmissionRow['financial_status']
} {
  return {
    fromStatus: action === 'issue' ? 'admitted' : action === 'depart' ? 'discharge-pending' : 'departed',
    toStatus: action === 'issue' ? 'discharge-pending' : action === 'depart' ? 'departed' : action === 'clear' ? 'cleared' : 'admitted',
    requiredFinancialStatus: action === 'clear' ? 'settled' : 'open',
  }
}

export function resolveActiveDepartureEvent(
  events: InpatientDischargeEventList,
): InpatientDischargeEventList[number] | undefined {
  const reversed = new Set(events.filter(event => event.kind === 'recall').map(event => event.reversesEventId))
  return events.filter(event => event.kind === 'depart' && !reversed.has(event.id)).at(-1)
}

export function enumerateShanghaiBusinessMidnights(
  currentIso: string,
  targetIso: string,
): Array<{ readonly timeIso: string; readonly businessDate: string }> {
  const currentMs = Date.parse(currentIso)
  const targetMs = Date.parse(targetIso)
  if (targetMs < currentMs) {
    throw new InpatientError('VIRTUAL_TIME_CONFLICT', '虚拟时间已变化或目标时间早于当前时间')
  }
  if (targetMs - currentMs > 366 * 86_400_000) {
    throw new InpatientError('VIRTUAL_TIME_ADVANCE_LIMIT', '单次虚拟时间最多推进366天，请分段推进', 400)
  }
  // Shanghai has no daylight-saving transitions; business days turn at UTC 16:00.
  const dayMs = 86_400_000
  const offset = 8 * 3_600_000
  const firstMidnight = (Math.floor((currentMs + offset) / dayMs) + 1) * dayMs - offset
  const result: Array<{ readonly timeIso: string; readonly businessDate: string }> = []
  for (let midnight = firstMidnight; midnight <= targetMs; midnight += dayMs) {
    result.push({
      timeIso: new Date(midnight).toISOString(),
      businessDate: new Date(midnight + offset).toISOString().slice(0, 10),
    })
  }
  return result
}

export function shanghaiBusinessDate(iso: string): string {
  return new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 10)
}

export function assertRecordSnapshotCoreComplete(
  snapshot: z.infer<typeof inpatientRecordSnapshotSchema>,
): void {
  const { patient, stay, clinical } = snapshot
  if (
    !patient.recordNumber
    || !patient.name
    || !patient.identifier
    || !patient.gender
    || !patient.birthDate
    || !stay.admittedAt
    || !stay.initialWardId
    || !stay.departedAt
    || !stay.departureMethod
    || clinical.diagnosis.entries.filter(entry => entry.role === 'primary').length !== 1
  ) {
    throw new InpatientError('INPATIENT_RECORD_INCOMPLETE', '首页核心字段或唯一主诊断尚不完整')
  }
  if (clinical.operations.length > 0 && clinical.operations.filter(operation => operation.primary).length !== 1) {
    throw new InpatientError('INPATIENT_RECORD_MAIN_PROCEDURE_REQUIRED', '请显式确认本次实际实施主操作')
  }
}

export function assertRecordRevisionExpected(
  input: { readonly expectedRevision: number; readonly expectedSourcesHash: string },
  revision: number,
  sourcesHash: string,
): void {
  if (input.expectedRevision !== revision || input.expectedSourcesHash !== sourcesHash) {
    throw new InpatientError('INPATIENT_RECORD_STALE', '首页修订或来源已变化，请重新审阅后提交')
  }
}

export function assertIntraoperativeExplanationHasNoAmounts(explanation: string): void {
  if (/[¥￥]|[0-9零〇一二三四五六七八九十百千万亿]+\s*(?:元|分|万元)/.test(explanation)) {
    throw new InpatientError(
      'INPATIENT_DRG_AGENT_INVALID',
      '临床核对说明不能另写金额；金额由费用说明引用确定性依据',
    )
  }
}

export function parseArchivedDrgCode(drgResultJson: string | null): string | null {
  if (drgResultJson === null) return null
  return z.object({
    result: z.object({ drgCode: z.string().nullable().optional() }).optional(),
  }).safeParse(JSON.parse(drgResultJson)).data?.result?.drgCode ?? null
}

const conceptLabelSchema = z.object({
  code: z.string().optional(),
  display: z.string().optional(),
  text: z.string().optional(),
  coding: z.array(z.object({
    code: z.string().optional(),
    display: z.string().optional(),
  })).optional(),
})

export type InpatientConceptLike = z.infer<typeof conceptLabelSchema>

export function parseInpatientConcept(raw: unknown): InpatientConceptLike {
  return conceptLabelSchema.parse(raw)
}

export function formatInpatientConceptLabel(value: InpatientConceptLike): string {
  return value.text
    ?? value.display
    ?? value.coding?.[0]?.display
    ?? value.code
    ?? value.coding?.[0]?.code
    ?? '未记录名称'
}
