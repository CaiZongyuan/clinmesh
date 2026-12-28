import type {
  ChangesetSignGroupError,
  ChangesetSignPreviewIssue,
  EnabledChangesetGroupKind,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalQualityCheck } from '@clinmesh/contracts/clinical-quality'
import { prescriptionDiagnosisNotAllowedDetailsSchema } from '@clinmesh/contracts/his'
import {
  CommandNotPreviewableError,
  ExpectedVersionConflictError,
} from '../../../kernel/index.ts'
import { ClinicalQualityError } from '../../cds/ports.ts'
import { ClinicalProposalError } from '../domain/errors.ts'

// 只使用执行器或质控返回的结构化标识，重复项目无法唯一定位时保留组级提示。
export function issueLocation(kind: EnabledChangesetGroupKind, payload: Record<string, unknown>, catalogItemId?: string) {
  const prefix = kind === 'prescription-sheet' ? 'prescription'
    : kind === 'investigation-batch' ? 'investigation'
    : kind === 'diagnosis-set' ? 'diagnosis' : undefined
  if (!prefix || !catalogItemId || !Array.isArray(payload.items)) return {}
  const matches = payload.items.filter(item => item && (item.catalogItemId ?? item.serviceId) === catalogItemId)
  if (matches.length !== 1 || typeof matches[0].rowId !== 'string') return {}
  return { fieldPath: `${prefix}.items[${matches[0].rowId}]` }
}

interface CodedErrorLike {
  readonly catalogItemId?: string | undefined
  readonly clinicalQuality?: ClinicalQualityCheck | undefined
  readonly code: string
  readonly details?: Record<string, unknown> | undefined
  readonly message: string
  readonly reason?: string | undefined
  readonly status?: number | undefined
}

export function isCodedDomainError(error: unknown): error is CodedErrorLike {
  if (!(error instanceof Error)) return false
  const candidate = error as Partial<CodedErrorLike>
  return typeof candidate.code === 'string' && candidate.code.length > 0
}

const HARD_SAFETY_REASON_CODES = new Set([
  'MEDICATION_ALLERGY_CONFLICT',
  'MEDICATION_COMBINATION_NOT_ALLOWED',
  'MEDICATION_DIAGNOSIS_NOT_ALLOWED',
  'MEDICATION_DOSAGE_NOT_ALLOWED',
  'MEDICATION_ONCE_REQUIRES_TEMPORARY',
  'MEDICATION_ROUTE_NOT_ALLOWED',
  'PRESCRIPTION_ALLERGY_CONFLICT',
  'PRESCRIPTION_COMBINATION_CONFLICT',
  'PRESCRIPTION_COMBINATION_NOT_ALLOWED',
  'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED',
  'PRESCRIPTION_DOSAGE_NOT_ALLOWED',
  'PRESCRIPTION_DOSE_NOT_ALLOWED',
  'PRESCRIPTION_ROUTE_NOT_ALLOWED',
])

const HARD_SAFETY_ERROR_CODES = new Set([
  'CLINICAL_QUALITY_RED_LINE',
  'PRESCRIPTION_ALLERGY_CONFLICT',
  'LABORATORY_ADULT_REFERENCE_NOT_APPLICABLE',
])

/**
 * 判断异常是否属于不可通过临床理由（`clinicalOverride`）放行的药事／生理安全硬性拦截。
 */
export function isHardSafetyBlockError(error: unknown): boolean {
  if (error instanceof ClinicalQualityError) {
    return error.code === 'CLINICAL_QUALITY_RED_LINE'
  }
  if (!isCodedDomainError(error)) return false
  if (HARD_SAFETY_ERROR_CODES.has(error.code)) return true
  if (error.reason !== undefined && HARD_SAFETY_REASON_CODES.has(error.reason)) return true
  if (
    error.code === 'WORKFLOW_CONFLICT'
    && error.message.toLowerCase().includes('contraindicated')
  ) {
    return true
  }
  return false
}

export function classifyPreviewExecutionError(
  error: unknown,
  plan: { groupKind: EnabledChangesetGroupKind; payload: Record<string, unknown> },
): {
  readonly rethrow?: boolean | undefined
  readonly issues: ChangesetSignPreviewIssue[]
} {
  // 不可预演操作、版本并发冲突与身份权限错误不在预演结果中静默吞掉
  if (
    error instanceof CommandNotPreviewableError
    || error instanceof ExpectedVersionConflictError
  ) {
    return { rethrow: true, issues: [] }
  }
  if (
    error instanceof ClinicalProposalError
    && (error.status === 403 || error.status === 422)
  ) {
    return { rethrow: true, issues: [] }
  }
  if (isCodedDomainError(error) && error.status === 403) {
    return { rethrow: true, issues: [] }
  }

  const location = (id?: string) => {
    if (plan.groupKind === 'clinical-note' && isCodedDomainError(error)) {
      const field = error.details?.revisionField
      if (field === 'assessment' || field === 'disposition' || field === 'followUp') return { fieldPath: 'clinicalNote.' + field }
    }
    if (plan.groupKind === 'investigation-batch' && error instanceof Error
      && 'investigationRowId' in error && typeof error.investigationRowId === 'string') {
      return { fieldPath: `investigation.items[${error.investigationRowId}]` }
    }
    return issueLocation(plan.groupKind, plan.payload, id)
  }

  if (error instanceof ClinicalQualityError) {
    const check = error.check
    if (error.code === 'CLINICAL_QUALITY_RED_LINE') {
      const issues: ChangesetSignPreviewIssue[] = check.redLines.length > 0
        ? check.redLines.map(item => ({
            severity: 'hard-block',
            code: item.code,
            message: item.message,
            ...location(item.catalogItemId),
            overridable: false,
            source: 'cds',
          }))
        : [{
            severity: 'hard-block',
            code: error.code,
            ...location(),
            message: error.message,
            overridable: false,
            source: 'cds',
          }]
      return { issues }
    }
    const issues: ChangesetSignPreviewIssue[] = check.alerts.length > 0
      ? check.alerts.map(item => ({
          severity: 'warning',
          code: item.code,
          message: item.message,
          ...location(item.catalogItemId),
          overridable: true,
          source: 'cds',
        }))
      : [{
          severity: 'warning',
          code: error.code,
          ...location(),
          message: error.message,
          overridable: true,
          source: 'cds',
        }]
    return { issues }
  }

  if (isCodedDomainError(error)) {
    const code = error.reason ?? error.code
    if (code === 'PRESCRIPTION_DIAGNOSIS_NOT_ALLOWED') {
      const parsedDetails = prescriptionDiagnosisNotAllowedDetailsSchema.safeParse(error.details)
      if (parsedDetails.success && parsedDetails.data.medicationCatalogItemIds.length > 0) {
        return {
          issues: parsedDetails.data.medicationCatalogItemIds.map(medicationCatalogItemId => ({
            severity: 'hard-block',
            code,
            ...location(medicationCatalogItemId),
            message: `The confirmed diagnosis does not allow ${medicationCatalogItemId}`,
            overridable: false,
            source: error.clinicalQuality !== undefined ? 'cds' : 'executor',
          })),
        }
      }
    }
    const allergyMessage = code === 'PRESCRIPTION_ALLERGY_CONFLICT'
      ? error.clinicalQuality?.redLines.find(item => item.code === 'MEDICATION_ALLERGY_CONFLICT'
        && item.catalogItemId === error.catalogItemId)?.message ?? '处方药品与患者当前有效的过敏记录冲突，请核实过敏记录。'
      : undefined
    return {
      issues: [{
        severity: 'hard-block',
        code,
        ...location(error.catalogItemId),
        message: code === 'DIAGNOSIS_PRIMARY_REQUIRED' ? '必须且只能选择一个主诊断。' : allergyMessage ?? error.message,
        overridable: false,
        source: error.clinicalQuality !== undefined ? 'cds' : 'executor',
      }],
    }
  }

  return {
    issues: [{
      severity: 'hard-block',
      code: 'CHANGESET_PREVIEW_EXECUTION_FAILED',
      ...location(),
      message: error instanceof Error ? error.message : '签批预演执行失败',
      overridable: false,
      source: 'executor',
    }],
  }
}

export function summarizeSignGroupError(error: unknown): ChangesetSignGroupError {
  if (error instanceof ClinicalProposalError) {
    return {
      code: error.code,
      message: error.message,
      httpStatus: error.status,
    }
  }
  if (error instanceof ExpectedVersionConflictError) {
    return {
      code: error.code,
      message: error.message,
      httpStatus: 409,
    }
  }
  if (error instanceof ClinicalQualityError) {
    return {
      code: error.code,
      message: error.message,
      httpStatus: error.status,
    }
  }
  if (isCodedDomainError(error)) {
    return {
      code: error.code,
      message: error.message,
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(typeof error.status === 'number' ? { httpStatus: error.status } : {}),
    }
  }
  return {
    code: 'CHANGESET_GROUP_EXECUTION_FAILED',
    message: error instanceof Error ? error.message : '签批组执行失败',
    httpStatus: 409,
  }
}
