import { Badge } from '@clinmesh/ui/components/badge'
import type { ReactNode } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface ClinicalSignPaperMeta {
  readonly hospitalName?: string | undefined
  readonly departmentName?: string | undefined
  readonly practitionerName?: string | undefined
  readonly patientName?: string | undefined
  readonly patientGender?: string | undefined
  readonly patientAge?: string | undefined
  readonly registrationNumber?: string | undefined
  readonly visitKind?: string | undefined
}

/**
 * 门诊病历签批前 A4 纸面化核对视图（纯语义 Token 排版，不自动签批、不自动代阅报告）。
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
  return (
    <article
      data-clinical-sign-paper="true"
      className="rounded-lg border border-border bg-card px-5 py-4 shadow-xs"
    >
      <header className="relative space-y-1 border-b-2 border-border pb-3 text-center">
        <p className="text-xs font-medium tracking-widest text-muted-foreground">{hospitalTitle}</p>
        <h3 className="text-base font-semibold tracking-wide text-foreground">
          {zh ? '门诊病历 · 签批前核对' : 'Outpatient Record · Pre-sign Preview'}
        </h3>
        <div className="flex flex-wrap items-center justify-center gap-1.5 pt-0.5">
          <Badge variant="outline">{label}</Badge>
          {statusBadge}
        </div>
      </header>

      {meta && (meta.patientName || meta.registrationNumber || meta.departmentName) ? (
        <dl
          aria-label={zh ? '患者就诊信息' : 'Patient visit metadata'}
          className="grid grid-cols-2 gap-x-4 gap-y-1.5 border-b border-border/80 bg-muted/25 px-3 py-2.5 text-xs sm:grid-cols-3"
        >
          <div>
            <dt className="inline text-muted-foreground">{zh ? '姓名：' : 'Name: '}</dt>
            <dd className="inline font-medium text-foreground">{meta.patientName ?? '—'}</dd>
          </div>
          <div>
            <dt className="inline text-muted-foreground">{zh ? '性别/年龄：' : 'Sex/Age: '}</dt>
            <dd className="inline font-medium tabular-nums text-foreground">
              {[meta.patientGender, meta.patientAge].filter(Boolean).join(' · ') || '—'}
            </dd>
          </div>
          <div>
            <dt className="inline text-muted-foreground">{zh ? '门诊号：' : 'Visit #: '}</dt>
            <dd className="inline font-mono font-medium tabular-nums text-foreground">{meta.registrationNumber ?? '—'}</dd>
          </div>
          {meta.departmentName ? (
            <div>
              <dt className="inline text-muted-foreground">{zh ? '就诊科室：' : 'Dept: '}</dt>
              <dd className="inline font-medium text-foreground">{meta.departmentName}</dd>
            </div>
          ) : null}
          {meta.visitKind ? (
            <div>
              <dt className="inline text-muted-foreground">{zh ? '就诊类型：' : 'Visit: '}</dt>
              <dd className="inline font-medium text-foreground">{meta.visitKind}</dd>
            </div>
          ) : null}
          <div>
            <dt className="inline text-muted-foreground">{zh ? '接诊医师：' : 'Clinician: '}</dt>
            <dd className="inline font-medium text-foreground">{practitionerLabel}</dd>
          </div>
        </dl>
      ) : null}

      <div className="space-y-2 py-3 text-sm leading-relaxed text-foreground">
        {children}
      </div>

      <footer
        aria-label={zh ? '医生签字栏' : 'Physician signature block'}
        className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/80 pt-2.5 text-xs text-muted-foreground"
      >
        <span>
          {zh ? `医生签字：[待签署 · ${practitionerLabel}]` : `Physician: [Pending · ${practitionerLabel}]`}
        </span>
        <span className="font-mono tabular-nums">
          {zh ? '签署日期：[确认后自动签章]' : 'Date: [Generated on sign]'}
        </span>
      </footer>
    </article>
  )
}
