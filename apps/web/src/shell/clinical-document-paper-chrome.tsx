import { Badge } from '@clinmesh/ui/components/badge'
import { cn } from '@clinmesh/ui/lib/utils'
import { CheckCircleIcon } from 'lucide-react'
import type { CSSProperties, ReactNode, Ref } from 'react'
import type { WorkspaceLocale } from './workspace-i18n.ts'

export interface PaperVitalSigns {
  readonly temperatureC: number
  readonly pulseBpm: number
  readonly respirationBpm: number
  readonly bloodPressure: {
    readonly systolicMmHg: number
    readonly diastolicMmHg: number
  }
  readonly oxygenSaturationPct: number
}

export interface PaperImpressionDiagnosis {
  readonly key: string
  readonly code: string
  readonly display: string
  readonly note?: string | undefined
  readonly role: 'primary' | 'secondary'
  readonly verificationStatusLabel: string
  readonly verificationStatusVariant?: 'warning' | 'info' | 'success' | 'secondary' | undefined
}

export interface PaperMetaGridData {
  readonly patientName: string
  readonly patientGender: string
  readonly patientAge: string
  readonly registrationNumber: string
  readonly patientIdentifier: string
  readonly visitKind: string
  readonly visitTime: string
  readonly departmentName: string
  readonly practitionerName: string
}

const leadingVitalsLinePattern =
  /^(?:(?:分诊)?生命体征\s*[:：]\s*)?T\s*[:：]?\s*([\d.]+)\s*(?:°C|℃)[，,\s]+P\s*[:：]?\s*(\d+)\s*(?:次\/分|bpm)[，,\s]+R\s*[:：]?\s*(\d+)\s*(?:次\/分|\/min)[，,\s]+BP\s*[:：]?\s*(\d+)\/(\d+)\s*mmHg(?:[，,\s]+SpO[₂2]\s*[:：]?\s*(\d+)%)?[。.;；]?\s*/i

/** 判断体格检查正文开头是否已含生命体征行，避免与结构化生命体征条重复展示。 */
export function hasLeadingVitalsText(text: string): boolean {
  return leadingVitalsLinePattern.test(text.trimStart())
}

/**
 * 解析只读病历单中「体格检查」的展示策略：
 * - 正文不含体征行：展示分诊体征条 + 正文
 * - 正文开头为与分诊一致的预填体征行：展示格式化体征条 + 去除重复前缀后的补充查体正文
 * - 正文开头为医生修订后的复测体征行：仅展示医生正文，避免与旧分诊体征冲突或重复
 */
export function resolvePaperPhysicalExamDisplay(
  text: string,
  vitals: PaperVitalSigns | undefined,
): { bodyText: string; showVitalsStrip: boolean } {
  const trimmedStart = text.trimStart()
  const match = leadingVitalsLinePattern.exec(trimmedStart)
  if (match === null) {
    return { bodyText: text, showVitalsStrip: vitals !== undefined }
  }
  if (vitals === undefined) {
    return { bodyText: text, showVitalsStrip: false }
  }
  const sameAsTriage =
    Number(match[1]) === vitals.temperatureC
    && Number(match[2]) === vitals.pulseBpm
    && Number(match[3]) === vitals.respirationBpm
    && Number(match[4]) === vitals.bloodPressure.systolicMmHg
    && Number(match[5]) === vitals.bloodPressure.diastolicMmHg
    && (match[6] === undefined || Number(match[6]) === vitals.oxygenSaturationPct)
  if (!sameAsTriage) {
    return { bodyText: text, showVitalsStrip: false }
  }
  return {
    bodyText: trimmedStart.slice(match[0].length),
    showVitalsStrip: true,
  }
}

export function PaperVitalsStrip({
  locale,
  vitals,
}: {
  locale: WorkspaceLocale
  vitals: PaperVitalSigns | undefined
}): React.JSX.Element | null {
  if (vitals === undefined) return null
  const zh = locale === 'zh-CN'
  return (
    <div aria-label={zh ? '生命体征' : 'Vital signs'} className="cm-emr-vitals-strip" role="group">
      <span className="whitespace-nowrap">
        T：<span className="cm-emr-vital-val">{vitals.temperatureC}</span>℃
      </span>
      <span className="whitespace-nowrap">
        P：<span className="cm-emr-vital-val">{vitals.pulseBpm}</span>{zh ? '次/分' : ' bpm'}
      </span>
      <span className="whitespace-nowrap">
        R：<span className="cm-emr-vital-val">{vitals.respirationBpm}</span>{zh ? '次/分' : '/min'}
      </span>
      <span className="whitespace-nowrap">
        BP：<span className="cm-emr-vital-val">{vitals.bloodPressure.systolicMmHg}/{vitals.bloodPressure.diastolicMmHg}</span>mmHg
      </span>
      <span className="whitespace-nowrap">
        SpO₂：<span className="cm-emr-vital-val">{vitals.oxygenSaturationPct}</span>%
      </span>
    </div>
  )
}

export function PaperImpressionDiagnosisSection({
  diagnoses,
  locale,
  showEmpty = true,
}: {
  diagnoses: readonly PaperImpressionDiagnosis[]
  locale: WorkspaceLocale
  showEmpty?: boolean | undefined
}): React.JSX.Element | null {
  if (diagnoses.length === 0 && !showEmpty) return null
  const zh = locale === 'zh-CN'
  return (
    <div className="cm-emr-row" data-clinical-document-section="impression-diagnosis">
      <div className="cm-emr-row-layout flex flex-col gap-1 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
        <span className="cm-emr-label-col">
          <span>{zh ? '印象诊断' : 'Impression'}</span>
          <span aria-hidden="true">{zh ? '：' : ': '}</span>
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {diagnoses.length === 0 ? (
            <p className="py-0.5 text-sm text-muted-foreground">
              {zh ? '暂未录入西医诊断' : 'No Western diagnoses recorded yet'}
            </p>
          ) : (
            <ol className="flex flex-col gap-1">
              {diagnoses.map((entry, index) => (
                <li className="cm-emr-diag-item" key={entry.key}>
                  <span className="font-semibold">
                    {index + 1}. {entry.display}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    ({entry.code})
                  </span>
                  {entry.role === 'primary' ? (
                    <Badge className="h-5 px-1.5 font-sans text-[11px]" variant="success">
                      {zh ? '主诊断' : 'Primary'}
                    </Badge>
                  ) : null}
                  <Badge className="h-5 px-1.5 font-sans text-[11px]" variant={entry.verificationStatusVariant ?? 'secondary'}>
                    {entry.verificationStatusLabel}
                  </Badge>
                  {entry.note?.trim() ? (
                    <span className="text-xs text-muted-foreground">· {entry.note.trim()}</span>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </div>
  )
}

export function PaperSheetShell({
  children,
  clean = false,
  headerBadges,
  hospitalTitle,
  inDialog = false,
  locale,
  meta,
  paperKind,
  paperRef,
  practitionerLabel,
  registrationNumber,
  revisionNumber,
  showCropMarks = false,
  showPageNumber = false,
  signPaperMarker = false,
  signed = false,
  signedAtLabel,
  signedPaperMarker = false,
  zoomPercent,
  zoomStyle,
}: {
  children: ReactNode
  clean?: boolean | undefined
  headerBadges?: ReactNode
  hospitalTitle: string
  inDialog?: boolean | undefined
  locale: WorkspaceLocale
  meta?: PaperMetaGridData | undefined
  paperKind: 'printable' | 'preview'
  paperRef?: Ref<HTMLElement> | undefined
  practitionerLabel: string
  registrationNumber?: string | undefined
  revisionNumber?: number | undefined
  showCropMarks?: boolean | undefined
  showPageNumber?: boolean | undefined
  signPaperMarker?: boolean | undefined
  signed?: boolean | undefined
  signedAtLabel?: string | undefined
  signedPaperMarker?: boolean | undefined
  zoomPercent?: number | undefined
  zoomStyle?: CSSProperties | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const documentTitle = zh ? '门诊病历' : 'Outpatient Medical Record'
  const registrationSuffix = registrationNumber && registrationNumber !== '—' ? ` · ${registrationNumber}` : ''

  return (
    <article
      className={cn(
        'cm-emr-paper',
        clean && 'cm-emr-paper--clean',
        inDialog && 'cm-emr-paper--dialog',
      )}
      data-clinical-document-paper={paperKind}
      data-clinical-document-signed-paper={signedPaperMarker ? '' : undefined}
      data-clinical-sign-paper={signPaperMarker ? 'true' : undefined}
      data-emr-paper-mode={clean ? 'clean' : 'edit'}
      data-emr-paper-zoom={zoomPercent !== undefined ? String(zoomPercent) : undefined}
      ref={paperRef}
      style={zoomStyle}
    >
      {showCropMarks ? (
        <>
          <span aria-hidden="true" className="cm-emr-crop cm-emr-crop--tl" />
          <span aria-hidden="true" className="cm-emr-crop cm-emr-crop--tr" />
          <span aria-hidden="true" className="cm-emr-crop cm-emr-crop--bl" />
          <span aria-hidden="true" className="cm-emr-crop cm-emr-crop--br" />
        </>
      ) : null}

      <div className="cm-emr-header">
        <div className="cm-emr-hospital">{hospitalTitle}</div>
        <div className="cm-emr-subtitle">{documentTitle}</div>
        {headerBadges}
      </div>

      {meta !== undefined ? (
        <>
          <div aria-label={zh ? '患者就诊信息' : 'Patient visit metadata'} className="cm-emr-meta-grid" role="group">
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '姓名：' : 'Name: '}</span>
              <span className="cm-emr-meta-val">{meta.patientName}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '性别：' : 'Sex: '}</span>
              <span className="cm-emr-meta-val">{meta.patientGender}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '年龄：' : 'Age: '}</span>
              <span className="cm-emr-meta-val tabular-nums">{meta.patientAge}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '门诊号：' : 'Visit #: '}</span>
              <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{meta.registrationNumber}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '患者号：' : 'Patient #: '}</span>
              <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{meta.patientIdentifier}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '就诊类型：' : 'Visit type: '}</span>
              <span className="cm-emr-meta-val">{meta.visitKind}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '就诊日期：' : 'Date: '}</span>
              <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{meta.visitTime}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '就诊科室：' : 'Dept: '}</span>
              <span className="cm-emr-meta-val">{meta.departmentName}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '接诊医生：' : 'Doctor: '}</span>
              <span className="cm-emr-meta-val">{meta.practitionerName}</span>
            </div>
          </div>
          <hr className="cm-emr-divider" />
        </>
      ) : null}

      <div className="cm-emr-body">
        {children}
      </div>

      <div aria-label={zh ? '医生签字栏' : 'Physician signature block'} className="cm-emr-sign-grid" role="group">
        <div className="cm-emr-sign-cell cm-emr-sign-blank">
          {signed ? (
            <span className="inline-flex items-center gap-1.5 font-sans text-xs font-medium text-success">
              <CheckCircleIcon aria-hidden="true" className="size-3.5" />
              {revisionNumber !== undefined
                ? (zh ? `电子病历已签章生效（第 ${revisionNumber} 版）` : `Signed electronic record (v${revisionNumber})`)
                : (zh ? '电子病历已签章生效' : 'Signed electronic record')}
            </span>
          ) : (
            <span className="font-sans text-xs text-muted-foreground">
              {revisionNumber !== undefined
                ? (zh ? `待签署（第 ${revisionNumber} 版）` : `Pending signature (v${revisionNumber})`)
                : (zh ? '待签署' : 'Pending signature')}
            </span>
          )}
        </div>
        <div className="cm-emr-sign-cell justify-end gap-1.5">
          <span>{zh ? '医生签字：' : 'Physician: '}</span>
          <span className={cn('min-w-28 text-left font-semibold', !signed && 'font-sans text-xs font-normal text-muted-foreground')}>
            {signed
              ? practitionerLabel
              : (zh ? `[待签署 · ${practitionerLabel}]` : `[Pending · ${practitionerLabel}]`)}
          </span>
        </div>
        <div className="cm-emr-sign-cell cm-emr-sign-blank">
          {revisionNumber !== undefined ? (
            <span className="font-sans text-[11px] text-muted-foreground tabular-nums">
              {signed
                ? (zh ? `签署版本：第 ${revisionNumber} 版${registrationSuffix}` : `Revision #${revisionNumber}${registrationSuffix}`)
                : (zh ? `拟签署版本：第 ${revisionNumber} 版${registrationSuffix}` : `Target revision #${revisionNumber}${registrationSuffix}`)}
            </span>
          ) : registrationNumber && registrationNumber !== '—' ? (
            <span className="font-sans text-[11px] text-muted-foreground tabular-nums">{registrationNumber}</span>
          ) : null}
        </div>
        <div className="cm-emr-sign-cell justify-end gap-1.5">
          <span>{zh ? '日期：' : 'Date: '}</span>
          <span className={cn('min-w-28 text-left font-mono text-xs tabular-nums', !signed && 'font-sans text-muted-foreground')}>
            {signedAtLabel ?? (zh ? '[签署后自动生成]' : '[Generated on sign]')}
          </span>
        </div>
      </div>

      <p className="cm-emr-footer-note">
        {zh
          ? '为了您和家人的健康，请勿吸烟！如需戒烟帮助，请咨询戒烟医生。'
          : 'For the health of you and your family, please do not smoke. Consult your physician for cessation support.'}
      </p>
      {showPageNumber ? (
        <p aria-hidden="true" className="cm-emr-page-num">
          {zh ? '第 1 页 / 共 1 页' : 'Page 1 of 1'}
        </p>
      ) : null}
    </article>
  )
}
