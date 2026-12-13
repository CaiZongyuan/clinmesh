import type { DoctorCaseSection } from '@clinmesh/contracts/agent'
import type { DoctorCaseDetail, OutpatientOrderPrerequisiteCode } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { ArrowRightIcon } from 'lucide-react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface OutpatientOrderPrerequisiteGate {
  readonly blocked: boolean
  readonly purpose?: 'orders' | 'prescription' | undefined
  readonly code?: OutpatientOrderPrerequisiteCode | undefined
  readonly missingConfirmedDiagnosis: boolean
  readonly missingSignedRecord: boolean
  readonly onNavigateSection?: ((section: DoctorCaseSection) => void) | undefined
}

export function resolveOutpatientOrderPrerequisiteGate(
  detail: DoctorCaseDetail | undefined,
  onNavigateSection?: (section: DoctorCaseSection) => void,
  purpose: 'orders' | 'prescription' = 'orders',
): OutpatientOrderPrerequisiteGate {
  if (detail === undefined || detail.encounter.status !== 'in-progress'
    || (detail.consultation === undefined && purpose === 'orders')) {
    return {
      blocked: false,
      purpose,
      missingConfirmedDiagnosis: false,
      missingSignedRecord: false,
      onNavigateSection,
    }
  }
  const missingSignedRecord = detail.consultation !== undefined && (detail.clinicalDocument?.signed.length ?? 0) === 0
  const missingConfirmedDiagnosis = !detail.diagnosis?.confirmation?.entries.some(
    entry => entry.role === 'primary'
      && (purpose === 'prescription'
        ? entry.verificationStatus === 'confirmed'
        : entry.verificationStatus !== 'refuted'),
  )
  const code: OutpatientOrderPrerequisiteCode | undefined = missingSignedRecord
    ? 'CLINICAL_DOCUMENT_UNSIGNED'
    : missingConfirmedDiagnosis
      ? 'DIAGNOSIS_UNCONFIRMED'
      : undefined
  return {
    blocked: code !== undefined,
    purpose,
    code,
    missingConfirmedDiagnosis,
    missingSignedRecord,
    onNavigateSection,
  }
}

export function assertOutpatientAgentOrderPrerequisites(
  detail: DoctorCaseDetail,
  purpose: 'orders' | 'prescription' = 'orders',
): void {
  const gate = resolveOutpatientOrderPrerequisiteGate(detail, undefined, purpose)
  if (gate.missingSignedRecord) {
    throw new Error('CLINICAL_DOCUMENT_UNSIGNED: 正式签发医嘱或确认用药结论前，请先完成首版结构化病历正式电子签名。')
  }
  if (gate.missingConfirmedDiagnosis) {
    throw new Error(purpose === 'prescription'
      ? 'DIAGNOSIS_UNCONFIRMED: 正式开具处方前，请先将主诊断确诊。'
      : 'DIAGNOSIS_UNCONFIRMED: 正式签发医嘱或确认无需用药结论前，请先正式记录未排除的主诊断。')
  }
}

export function OutpatientOrderGateGuidance({
  gate,
  locale,
}: {
  gate: OutpatientOrderPrerequisiteGate | undefined
  locale: WorkspaceLocale
}): React.JSX.Element | null {
  if (gate === undefined || !gate.blocked) return null
  const zh = locale === 'zh-CN'
  const prescription = gate.purpose === 'prescription'
  const reasonText = gate.missingSignedRecord && gate.missingConfirmedDiagnosis
    ? prescription
      ? (zh ? '开具处方前须先签署首版病历并将主诊断设为确诊' : 'Sign the initial record and confirm the primary diagnosis before issuing a prescription')
      : (zh ? '开单前须先签署首版病历并正式记录未排除的主诊断' : 'Sign the initial record and record a primary diagnosis that has not been ruled out before issuing')
    : gate.missingSignedRecord
      ? (zh ? '开单前须先签署首版病历' : 'Sign the initial clinical document before issuing')
      : prescription
        ? (zh ? '主诊断未确诊，请先在诊断页签设为确诊后再开具处方' : 'The primary diagnosis is not confirmed. Mark it confirmed in the Diagnosis tab before issuing a prescription')
        : (zh ? '开单前须先正式记录未排除的主诊断' : 'Record a primary diagnosis that has not been ruled out before issuing')

  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-warning"
      data-outpatient-order-gate=""
      role="status"
    >
      <span className="min-w-0 whitespace-normal break-words font-medium">{reasonText}</span>
      {gate.onNavigateSection === undefined ? null : (
        <>
          {gate.missingSignedRecord ? (
            <Button
              className="h-auto max-w-full whitespace-normal py-1"
              onClick={() => { gate.onNavigateSection?.('record') }}
              size="sm"
              type="button"
              variant="outline"
            >
              {zh ? '去签署首版病历' : 'Sign initial record'}
              <ArrowRightIcon aria-hidden="true" data-icon="inline-end" />
            </Button>
          ) : null}
          {gate.missingConfirmedDiagnosis ? (
            <Button
              className="h-auto max-w-full whitespace-normal py-1"
              onClick={() => { gate.onNavigateSection?.('diagnosis') }}
              size="sm"
              type="button"
              variant="outline"
            >
              {zh ? '去完善诊断' : 'Review diagnosis'}
              <ArrowRightIcon aria-hidden="true" data-icon="inline-end" />
            </Button>
          ) : null}
        </>
      )}
    </div>
  )
}
