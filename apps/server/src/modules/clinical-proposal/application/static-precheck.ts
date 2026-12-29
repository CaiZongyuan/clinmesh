import {
  changesetStaticPrecheckResultSchema,
  prescriptionSheetGroupPayloadSchema,
  validateChangesetGroupPayload,
  type ChangesetSignPreviewIssue,
  type ChangesetStaticPrecheckIssue,
  type ChangesetStaticPrecheckResult,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetOrderAction,
  type EnabledChangesetGroupKind,
  type EnabledChangesetSubjectKind,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'
import type { ActorContext } from '../../../kernel/index.ts'
import type { CdsPort } from '../../cds/ports.ts'
import { issueLocation } from './changeset-sign-errors.ts'

export interface StaticPrecheckSubjectContext {
  readonly subjectKind: EnabledChangesetSubjectKind
  readonly subjectId: string
  readonly patientId: string
  readonly asOf: string
}

export interface ActiveOutpatientMedicationSummary {
  readonly catalogItemId: string
  readonly external: boolean
  readonly quantity: number
  readonly unit?: string | undefined
  readonly displayName: string
}

export function buildOutpatientSameMedicationRefillWarnings(
  payload: Record<string, unknown>,
  activeMedications: readonly ActiveOutpatientMedicationSummary[] | undefined,
): ChangesetSignPreviewIssue[] {
  if (activeMedications === undefined || activeMedications.length === 0) return []
  const parsed = prescriptionSheetGroupPayloadSchema.safeParse(payload)
  if (!parsed.success || parsed.data.items.length === 0) return []
  const priorByCatalogId = new Map<string, { totalQuantity: number; displayName: string; unit: string }>()
  for (const active of activeMedications) {
    const existing = priorByCatalogId.get(active.catalogItemId)
    if (existing !== undefined) {
      existing.totalQuantity += active.quantity
    } else {
      priorByCatalogId.set(active.catalogItemId, {
        totalQuantity: active.quantity,
        displayName: active.displayName,
        unit: active.unit ?? (active.external ? '盒' : ''),
      })
    }
  }
  const warnings: ChangesetSignPreviewIssue[] = []
  for (const item of parsed.data.items) {
    const prior = priorByCatalogId.get(item.catalogItemId)
    if (prior === undefined) continue
    const unit = prior.unit
    const cumulative = prior.totalQuantity + item.quantity
    warnings.push({
      severity: 'warning',
      fieldPath: `prescription.items[${item.rowId}]`,
      rowId: item.rowId,
      code: 'PRESCRIPTION_SAME_MEDICATION_REFILL',
      message: `本诊次有效处方已开具 ${prior.displayName} ${prior.totalQuantity}${unit}，本次补开 ${item.quantity}${unit}（本诊累计 ${cumulative}${unit}），请确认是否为补量`,
      overridable: false,
      source: 'domain',
    })
  }
  return warnings
}

export interface RunStaticPrecheckInput {
  readonly context: ActorContext
  readonly cds: CdsPort | undefined
  readonly activeOutpatientMedications?: readonly ActiveOutpatientMedicationSummary[] | undefined
  readonly subject: StaticPrecheckSubjectContext
  readonly groupKind: EnabledChangesetGroupKind
  readonly investigationKind?: ClinicalChangesetInvestigationKind | null | undefined
  readonly orderAction?: ClinicalChangesetOrderAction | null | undefined
  readonly candidatePayload: Record<string, unknown>
}

function appendQualityIssues(
  issues: ChangesetStaticPrecheckIssue[],
  check: ClinicalQualityCheck,
  location?: (id?: string) => { fieldPath?: string },
): void {
  for (const redLine of check.redLines) {
    issues.push({
      severity: 'hard-block',
      ...location?.(redLine.catalogItemId),
      code: redLine.code,
      message: redLine.message,
      source: 'cds',
    })
  }
  for (const alert of check.alerts) {
    issues.push({
      severity: 'warning',
      ...location?.(alert.catalogItemId),
      code: alert.code,
      message: alert.message,
      source: 'cds',
    })
  }
}

/**
 * 同步静态预检（载荷 schema 校验 + 可选只读 CDS 质控规则）。
 * 在开启 SQLite 写事务之前执行，严禁占用写锁或写入任何持久化状态。
 */
export function runStaticPrecheck(input: RunStaticPrecheckInput): ChangesetStaticPrecheckResult {
  const issues: ChangesetStaticPrecheckIssue[] = []
  let cdsEvaluated = false

  const validation = validateChangesetGroupPayload(input.groupKind, input.candidatePayload, {
    investigationKind: input.investigationKind,
    orderAction: input.orderAction,
  })
  if (!validation.success) {
    for (const message of validation.issues) {
      issues.push({
        severity: 'hard-block',
        code: 'CHANGESET_PAYLOAD_SCHEMA_INVALID',
        message,
        source: 'schema',
      })
    }
  }

  if (validation.success && input.cds !== undefined) {
    const payload = validation.data
    try {
      if (input.groupKind === 'prescription-sheet' && input.subject.subjectKind === 'outpatient') {
        const items = Array.isArray(payload.items) ? payload.items : []
        const medications = items
          .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
          .flatMap(item => {
            if (typeof item.catalogItemId !== 'string') return []
            return [{
              catalogItemId: item.catalogItemId,
              ...(typeof item.code === 'string' && item.code.trim().length > 0 ? { code: item.code.trim() } : {}),
              display: item.catalogItemId,
              pharmacologyClasses: input.cds?.medicationClasses(input.context, item.catalogItemId) ?? [],
              ...(typeof item.doseText === 'string' ? { doseText: item.doseText } : {}),
              ...(typeof item.frequencyCode === 'string' ? { frequencyCode: item.frequencyCode } : {}),
            }]
          })
        if (medications.length > 0) {
          const check = input.cds.evaluateOutpatientPrescriptionQuality(input.context, {
            caseId: input.subject.subjectId,
            patientId: input.subject.patientId,
            medications,
          })
          cdsEvaluated = true
          appendQualityIssues(issues, check, id => issueLocation(input.groupKind, payload, id))
        }
        for (const warning of buildOutpatientSameMedicationRefillWarnings(payload, input.activeOutpatientMedications)) {
          issues.push({
            severity: 'warning',
            ...(warning.fieldPath === undefined ? {} : { fieldPath: warning.fieldPath }),
            code: warning.code,
            message: warning.message,
            source: 'domain',
          })
        }
      } else if (
        input.groupKind === 'investigation-batch'
        && (input.investigationKind === 'laboratory' || input.investigationKind === 'examination' || input.investigationKind === 'imaging')
      ) {
        const items = Array.isArray(payload.items) ? payload.items : []
        for (const rawItem of items) {
          if (typeof rawItem !== 'object' || rawItem === null) continue
          const item = rawItem as Record<string, unknown>
          const itemCode = input.investigationKind === 'laboratory'
            ? (typeof item.catalogItemId === 'string' ? item.catalogItemId : undefined)
            : (typeof item.serviceId === 'string' ? item.serviceId : undefined)
          if (itemCode === undefined) continue
          const check = input.cds.checkOrderIndication({
            asOf: input.subject.asOf,
            candidateCodes: [itemCode],
            catalogItemId: itemCode,
            context: input.context,
            gate: 'outpatient-prescription',
            itemCode,
            orderKind: input.investigationKind,
            subject: {
              id: input.subject.subjectId,
              kind: input.subject.subjectKind,
              patientId: input.subject.patientId,
            },
          })
          cdsEvaluated = true
          appendQualityIssues(issues, check, () => input.subject.subjectKind === 'outpatient' && typeof item.rowId === 'string'
            ? { fieldPath: `investigation.items[${item.rowId}]` } : {})
        }
      } else if (
        input.groupKind === 'inpatient-order'
        && input.orderAction === 'issue'
        && input.subject.subjectKind === 'inpatient'
        && payload.kind === 'medication'
        && typeof payload.catalogItemId === 'string'
      ) {
        const check = input.cds.previewInpatientClinicalQuality(input.context, {
          admissionId: input.subject.subjectId,
          gate: 'inpatient-order',
          catalogItemId: payload.catalogItemId,
          ...(typeof payload.doseText === 'string' ? { doseText: payload.doseText } : {}),
          ...(typeof payload.frequencyCode === 'string' ? { frequencyCode: payload.frequencyCode } : {}),
        })
        cdsEvaluated = true
        appendQualityIssues(issues, check)
      } else if (
        input.groupKind === 'inpatient-discharge'
        && input.subject.subjectKind === 'inpatient'
      ) {
        const check = input.cds.evaluateInpatientDischargeQuality(input.context, {
          admissionId: input.subject.subjectId,
          patientId: input.subject.patientId,
          cutoff: input.subject.asOf,
        })
        cdsEvaluated = true
        appendQualityIssues(issues, check)
      }
    } catch {
      // 静态预检只做无副作用的尽力质控；当草稿尚不完整或辅助依赖缺失时，不阻断草稿提出。
    }
  }

  const hasHardBlock = issues.some(issue => issue.severity === 'hard-block')
  const hasWarning = issues.some(issue => issue.severity === 'warning')
  const status = hasHardBlock ? 'blocked' : hasWarning ? 'warning' : 'passed'

  return changesetStaticPrecheckResultSchema.parse({
    status,
    cdsEvaluated,
    checkedAt: input.subject.asOf,
    issues,
  })
}
