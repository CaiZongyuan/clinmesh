import { Badge } from '@clinmesh/ui/components/badge'
import type { ReactNode } from 'react'
import {
  PaperSheetShell,
  type PaperImpressionDiagnosis,
  type PaperMetaGridData,
  type PaperVitalSigns,
} from '../../shell/clinical-document-paper-chrome.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export type ClinicalSignPaperDiagnosisItem = Omit<PaperImpressionDiagnosis, 'key'>

export type ClinicalSignPaperVitalSigns = PaperVitalSigns

export interface ClinicalSignPaperMeta {
  readonly hospitalName?: string | undefined
  readonly departmentName?: string | undefined
  readonly practitionerName?: string | undefined
  readonly patientName?: string | undefined
  readonly patientGender?: string | undefined
  readonly patientAge?: string | undefined
  readonly patientIdentifier?: string | undefined
  readonly registrationNumber?: string | undefined
  readonly visitKind?: string | undefined
  readonly visitTime?: string | undefined
  readonly revisionNumber?: number | undefined
  readonly vitalSigns?: ClinicalSignPaperVitalSigns | undefined
  readonly diagnoses?: readonly ClinicalSignPaperDiagnosisItem[] | undefined
}

/**
 * 门诊病历签批前清洁 A4 公文核对视图（复用共享 shell 语义 Token A4 样式体系，不自动签批、不自动代阅报告）。
 */
export function ClinicalSignPaperSheet({
  locale,
  meta,
  label,
  statusBadge,
  children,
}: {
  locale: WorkspaceLocale
  meta?: ClinicalSignPaperMeta | undefined
  label: string
  statusBadge?: ReactNode
  children: ReactNode
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const hospitalTitle = meta?.hospitalName?.trim() || (zh ? 'ClinMesh 医疗中心' : 'ClinMesh Medical Center')
  const practitionerLabel = meta?.practitionerName?.trim() || (zh ? '接诊医师' : 'Attending')
  const documentTitle = zh ? '门诊病历' : 'Outpatient Medical Record'
  const hasMeta = meta !== undefined && Boolean(
    meta.patientName || meta.registrationNumber || meta.departmentName || meta.patientIdentifier,
  )
  const gridMeta: PaperMetaGridData | undefined = hasMeta
    ? {
        patientName: meta.patientName ?? '—',
        patientGender: meta.patientGender ?? '—',
        patientAge: meta.patientAge ?? '—',
        registrationNumber: meta.registrationNumber ?? '—',
        patientIdentifier: meta.patientIdentifier ?? '—',
        visitKind: meta.visitKind ?? '—',
        visitTime: meta.visitTime ?? '—',
        departmentName: meta.departmentName ?? '—',
        practitionerName: practitionerLabel,
      }
    : undefined

  const headerBadges = (statusBadge || label !== documentTitle) ? (
    <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5 font-sans">
      {label !== documentTitle ? <Badge variant="outline">{label}</Badge> : null}
      {statusBadge}
    </div>
  ) : undefined

  return (
    <PaperSheetShell
      clean
      headerBadges={headerBadges}
      hospitalTitle={hospitalTitle}
      inDialog
      locale={locale}
      meta={gridMeta}
      paperKind="preview"
      practitionerLabel={practitionerLabel}
      registrationNumber={meta?.registrationNumber}
      revisionNumber={meta?.revisionNumber}
      signPaperMarker
      signed={false}
    >
      {children}
    </PaperSheetShell>
  )
}
