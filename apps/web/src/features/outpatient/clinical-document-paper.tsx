import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Checkbox } from '@clinmesh/ui/components/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@clinmesh/ui/components/dropdown-menu'
import { Input } from '@clinmesh/ui/components/input'
import { cn } from '@clinmesh/ui/lib/utils'
import { ArrowRightIcon, CheckCircleIcon, ChevronDownIcon, ListPlusIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { getWorkspaceMessages, WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { sortDiagnosesPrimaryFirst } from './diagnosis-role-control.tsx'
import { diagnosisVerificationLabel, type DiagnosisVerificationStatus } from './diagnosis-verification.tsx'
import { patientAge } from './patient-summary.tsx'

export { sortDiagnosesPrimaryFirst }

export const EMR_PAPER_ZOOM_LEVELS = [70, 80, 90, 100, 110, 125, 150] as const
export type EmrPaperZoomPercent = (typeof EMR_PAPER_ZOOM_LEVELS)[number]
export const DEFAULT_EMR_PAPER_ZOOM: EmrPaperZoomPercent = 100

export function isEmrPaperZoomPercent(value: number): value is EmrPaperZoomPercent {
  return (EMR_PAPER_ZOOM_LEVELS as readonly number[]).includes(value)
}

export function getEmrPaperZoomStyle(zoomPercent: EmrPaperZoomPercent): CSSProperties {
  return { '--emr-paper-scale': zoomPercent / 100 } as CSSProperties
}

export function ClinicalDocumentZoomControl({
  locale,
  onChange,
  value,
}: {
  locale: WorkspaceLocale
  onChange: (next: EmrPaperZoomPercent) => void
  value: EmrPaperZoomPercent
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const currentIndex = EMR_PAPER_ZOOM_LEVELS.indexOf(value)
  const canZoomOut = currentIndex > 0
  const canZoomIn = currentIndex >= 0 && currentIndex < EMR_PAPER_ZOOM_LEVELS.length - 1

  const handleZoomOut = () => {
    if (!canZoomOut) return
    const next = EMR_PAPER_ZOOM_LEVELS[currentIndex - 1]
    if (next !== undefined) onChange(next)
  }

  const handleZoomIn = () => {
    if (!canZoomIn) return
    const next = EMR_PAPER_ZOOM_LEVELS[currentIndex + 1]
    if (next !== undefined) onChange(next)
  }

  return (
    <div
      aria-label={zh ? '病历缩放比例' : 'Document zoom'}
      className="inline-flex items-center"
      data-emr-zoom-control=""
      role="group"
    >
      <Button
        aria-label={zh ? '缩小病历' : 'Zoom out'}
        className="h-6 rounded-r-none border-r-0 px-1.5"
        disabled={!canZoomOut}
        onClick={handleZoomOut}
        size="xs"
        title={zh ? '缩小病历' : 'Zoom out'}
        type="button"
        variant="outline"
      >
        <ZoomOutIcon aria-hidden="true" className="size-3.5" />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={(
            <Button
              aria-label={zh ? `病历缩放比例 ${value}%` : `Document zoom ${value}%`}
              className="h-6 min-w-14 justify-between gap-1 rounded-none px-2 font-mono text-xs tabular-nums"
              size="xs"
              title={zh ? '选择病历显示比例' : 'Select document zoom'}
              type="button"
              variant="outline"
            />
          )}
        >
          <span>{value}%</span>
          <ChevronDownIcon aria-hidden="true" className="size-3 opacity-70" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-28">
          <DropdownMenuRadioGroup
            onValueChange={next => {
              const parsed = Number(next)
              if (isEmrPaperZoomPercent(parsed)) onChange(parsed)
            }}
            value={String(value)}
          >
            {EMR_PAPER_ZOOM_LEVELS.map(level => (
              <DropdownMenuRadioItem
                className="font-mono text-xs tabular-nums"
                closeOnSelect
                key={level}
                value={String(level)}
              >
                <span>{level}%</span>
                {level === DEFAULT_EMR_PAPER_ZOOM ? (
                  <span className="ml-auto font-sans text-[11px] text-muted-foreground">
                    {zh ? '默认' : 'Default'}
                  </span>
                ) : null}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        aria-label={zh ? '放大病历' : 'Zoom in'}
        className="h-6 rounded-l-none border-l-0 px-1.5"
        disabled={!canZoomIn}
        onClick={handleZoomIn}
        size="xs"
        title={zh ? '放大病历' : 'Zoom in'}
        type="button"
        variant="outline"
      >
        <ZoomInIcon aria-hidden="true" className="size-3.5" />
      </Button>
    </div>
  )
}

export interface ClinicalDocumentPaperMeta {
  departmentName?: string | undefined
  hospitalName?: string | undefined
  practitionerName?: string | undefined
  visitTime?: string | undefined
}

export interface PaperDiagnosisEntry {
  catalogItemId: string
  code: string
  display: string
  note?: string | undefined
  role: 'primary' | 'secondary'
  verificationStatus: DiagnosisVerificationStatus
}

type PresentationVitalSigns = NonNullable<NonNullable<DoctorCaseDetail['presentation']>['vitalSigns']>

const leadingVitalsLinePattern =
  /^T\s*[:：]?\s*([\d.]+)\s*(?:°C|℃)[，,\s]+P\s*[:：]?\s*(\d+)\s*(?:次\/分|bpm)[，,\s]+R\s*[:：]?\s*(\d+)\s*(?:次\/分|\/min)[，,\s]+BP\s*[:：]?\s*(\d+)\/(\d+)\s*mmHg(?:[，,\s]+SpO₂\s*[:：]?\s*(\d+)%)?[。.;；]?\s*/i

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
  vitals: PresentationVitalSigns | undefined,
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

export function extractPaperDiagnoses(
  detail: DoctorCaseDetail | undefined,
  catalog: ClinicalCatalog['diagnoses'] | undefined,
  locale: WorkspaceLocale,
): PaperDiagnosisEntry[] {
  if (detail?.diagnosis === undefined) return []
  const confirmed = detail.diagnosis.confirmation?.entries
  if (confirmed !== undefined && confirmed.length > 0) {
    return sortDiagnosesPrimaryFirst(
      confirmed
        .filter(entry => entry.verificationStatus !== 'refuted')
        .map(entry => ({
          catalogItemId: entry.catalogItemId,
          code: entry.code,
          display: entry.display,
          note: entry.note,
          role: entry.role,
          verificationStatus: entry.verificationStatus,
        })),
    )
  }
  const draft = detail.diagnosis.draft?.entries
  if (draft === undefined || draft.length === 0) return []
  const catalogById = new Map((catalog ?? []).map(item => [item.id, item]))
  return sortDiagnosesPrimaryFirst(
    draft
      .filter(entry => entry.verificationStatus !== 'refuted')
      .map(entry => {
        const local = catalogById.get(entry.catalogItemId)
        return {
          catalogItemId: entry.catalogItemId,
          code: entry.referenceConcept?.code ?? local?.code ?? entry.catalogItemId,
          display: entry.referenceConcept?.display
            ?? (locale === 'zh-CN' ? local?.nameZh : local?.nameEn)
            ?? local?.nameZh
            ?? entry.catalogItemId,
          note: entry.note,
          role: entry.role,
          verificationStatus: entry.verificationStatus,
        }
      }),
  )
}

export function formatPaperDiagnosisLine(
  entry: PaperDiagnosisEntry,
  index: number,
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  const roleTag = entry.role === 'primary' ? (zh ? '主诊' : 'Primary') : ''
  const statusTag = diagnosisVerificationLabel(entry.verificationStatus, locale)
  const meta = [roleTag, statusTag].filter(Boolean).join(' · ')
  const codeText = entry.code ? (zh ? `（${entry.code}）` : ` (${entry.code})`) : ''
  const metaText = meta ? (zh ? `［${meta}］` : ` [${meta}]`) : ''
  const noteText = entry.note?.trim() ? ` — ${entry.note.trim()}` : ''
  return `${index + 1}. ${entry.display}${codeText}${metaText}${noteText}`
}

function resolveVisitKindLabel(
  detail: DoctorCaseDetail | undefined,
  messages: ReturnType<typeof getWorkspaceMessages>,
): string {
  const kind = detail?.clinicalHistory?.visitKind
  if (kind === 'initial') return messages.clinicalVisitInitial
  if (kind === 'follow-up') return messages.clinicalVisitFollowUp
  if (detail?.status === 'first-visit') return messages.clinicalVisitInitial
  if (detail?.status === 'revisit-draft' || detail?.status === 'awaiting-revisit') return messages.clinicalVisitFollowUp
  return '—'
}

function resolveVisitTimeLabel(
  detail: DoctorCaseDetail | undefined,
  paperMeta: ClinicalDocumentPaperMeta | undefined,
  signedAt: string | undefined,
  locale: WorkspaceLocale,
): string {
  const candidate = paperMeta?.visitTime
    ?? detail?.clinicalDocument?.signed[0]?.signedAt
    ?? detail?.clinicalDocument?.draft?.updatedAt
    ?? detail?.consultation?.turns[0]?.recordedAt
    ?? detail?.diagnosis?.confirmation?.confirmedAt
    ?? signedAt
  if (candidate === undefined || candidate.trim().length === 0) return '—'
  return formatClinicalDateTime(candidate, locale)
}

export function ClinicalDocumentPaperFrame({
  children,
  clean = false,
  detail,
  inDialog = false,
  locale,
  messages,
  paperMeta,
  revisionNumber,
  revisionReason,
  signed = false,
  signedAt,
  stampLabel,
  stampTone = 'draft',
  zoomPercent = DEFAULT_EMR_PAPER_ZOOM,
}: {
  children: ReactNode
  clean?: boolean | undefined
  detail?: DoctorCaseDetail | undefined
  inDialog?: boolean | undefined
  locale: WorkspaceLocale
  messages: ReturnType<typeof getWorkspaceMessages>
  paperMeta?: ClinicalDocumentPaperMeta | undefined
  revisionNumber?: number | undefined
  revisionReason?: string | undefined
  signed?: boolean | undefined
  signedAt?: string | undefined
  stampLabel?: string | undefined
  stampTone?: 'draft' | 'revising' | 'signed' | undefined
  zoomPercent?: EmrPaperZoomPercent | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const hospitalTitle = paperMeta?.hospitalName?.trim()
    || (zh ? 'ClinMesh 医疗中心' : 'ClinMesh Medical Center')
  const documentTitle = zh ? '门诊病历' : 'Outpatient Medical Record'

  const patient = detail?.patient
  const age = patientAge(patient?.birthDate)
  const genderKey = patient?.gender ? (`gender_${patient.gender}` as 'gender_male') : undefined
  const genderLabel = genderKey !== undefined && genderKey in messages
    ? messages[genderKey]
    : (patient?.gender ?? '—')
  const ageLabel = age === undefined
    ? '—'
    : messages.patientAge.replace('{age}', String(age))
  const registrationNo = detail?.registrationNumber?.trim() || '—'
  const patientNo = patient?.identifier?.trim() || '—'
  const visitKindLabel = resolveVisitKindLabel(detail, messages)
  const visitDateLabel = resolveVisitTimeLabel(detail, paperMeta, signedAt, locale)
  const departmentLabel = paperMeta?.departmentName?.trim() || '—'
  const practitionerLabel = paperMeta?.practitionerName?.trim() || '—'
  const formattedSignedAt = signedAt === undefined ? undefined : formatClinicalDateTime(signedAt, locale)

  const stampVariant = stampTone === 'signed'
    ? 'outline'
    : stampTone === 'revising'
      ? 'warning'
      : 'secondary'

  const effectiveZoom = inDialog ? DEFAULT_EMR_PAPER_ZOOM : zoomPercent

  return (
    <article
      className={cn(
        'cm-emr-paper',
        clean && 'cm-emr-paper--clean',
        inDialog && 'cm-emr-paper--dialog',
      )}
      data-clinical-document-paper={inDialog ? 'preview' : 'printable'}
      data-emr-paper-mode={clean ? 'clean' : 'edit'}
      data-emr-paper-zoom={String(effectiveZoom)}
      style={getEmrPaperZoomStyle(effectiveZoom)}
    >
      <span aria-hidden="true" className="cm-emr-crop cm-emr-crop--tl" />
      <span aria-hidden="true" className="cm-emr-crop cm-emr-crop--tr" />
      <span aria-hidden="true" className="cm-emr-crop cm-emr-crop--bl" />
      <span aria-hidden="true" className="cm-emr-crop cm-emr-crop--br" />

      <header className="cm-emr-header">
        <div className="cm-emr-hospital">{hospitalTitle}</div>
        <div className="cm-emr-subtitle">{documentTitle}</div>
        {stampLabel === undefined ? null : (
          <div className="cm-emr-edit-only absolute top-0 right-0">
            <Badge
              className={cn(
                stampTone === 'signed' && 'border-success/40 bg-success/10 text-success',
                stampTone === 'draft' && 'border-info/40 bg-info/10 text-info',
              )}
              variant={stampVariant}
            >
              {stampLabel}
            </Badge>
          </div>
        )}
      </header>

      {detail === undefined ? null : (
        <>
          <div aria-label={zh ? '患者就诊信息' : 'Patient visit metadata'} className="cm-emr-meta-grid" role="group">
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '姓名：' : 'Name: '}</span>
              <span className="cm-emr-meta-val">{patient?.name ?? '—'}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '性别：' : 'Sex: '}</span>
              <span className="cm-emr-meta-val">{genderLabel}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '年龄：' : 'Age: '}</span>
              <span className="cm-emr-meta-val tabular-nums">{ageLabel}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '门诊号：' : 'Visit #: '}</span>
              <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{registrationNo}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '患者号：' : 'Patient #: '}</span>
              <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{patientNo}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '就诊类型：' : 'Visit type: '}</span>
              <span className="cm-emr-meta-val">{visitKindLabel}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '就诊日期：' : 'Date: '}</span>
              <span className="cm-emr-meta-val font-mono text-xs tabular-nums">{visitDateLabel}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '就诊科室：' : 'Dept: '}</span>
              <span className="cm-emr-meta-val">{departmentLabel}</span>
            </div>
            <div className="cm-emr-meta-cell">
              <span className="cm-emr-meta-key">{zh ? '接诊医生：' : 'Doctor: '}</span>
              <span className="cm-emr-meta-val">{practitionerLabel}</span>
            </div>
          </div>
          <hr className="cm-emr-divider" />
        </>
      )}

      <div className="cm-emr-body">
        {children}
      </div>

      {revisionReason === undefined || revisionReason.trim().length === 0 ? null : (
        <div className="mt-3 rounded-md border bg-muted/40 px-3 py-2 text-xs">
          <span className="font-medium text-muted-foreground">{messages.revisionReason}{zh ? '：' : ': '}</span>
          <span className="whitespace-pre-wrap break-words font-medium text-foreground">{revisionReason}</span>
        </div>
      )}

      <div aria-label={zh ? '医生签字栏' : 'Physician signature block'} className="cm-emr-sign-grid" role="group">
        <div className="cm-emr-sign-cell cm-emr-sign-blank">
          {signed ? (
            <span className="inline-flex items-center gap-1.5 font-sans text-xs font-medium text-success">
              <CheckCircleIcon aria-hidden="true" className="size-3.5" />
              {revisionNumber !== undefined
                ? (zh ? `电子病历已签章生效（第 ${revisionNumber} 版）` : `Signed electronic record (v${revisionNumber})`)
                : (zh ? '电子病历已签章生效' : 'Signed electronic record')}
            </span>
          ) : formattedSignedAt !== undefined ? (
            <span className="font-sans text-xs text-muted-foreground">
              {revisionNumber !== undefined
                ? (zh ? `待确认签署（第 ${revisionNumber} 版）` : `Pending signature confirmation (v${revisionNumber})`)
                : (zh ? '待确认签署' : 'Pending signature confirmation')}
            </span>
          ) : null}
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
          {revisionNumber !== undefined && detail !== undefined ? (
            <span className="font-sans text-[11px] text-muted-foreground tabular-nums">
              {signed
                ? (zh
                  ? `签署版本：第 ${revisionNumber} 版${detail.registrationNumber ? ` · ${detail.registrationNumber}` : ''}`
                  : `Revision #${revisionNumber}${detail.registrationNumber ? ` · ${detail.registrationNumber}` : ''}`)
                : (zh
                  ? `拟签署版本：第 ${revisionNumber} 版${detail.registrationNumber ? ` · ${detail.registrationNumber}` : ''}`
                  : `Target revision #${revisionNumber}${detail.registrationNumber ? ` · ${detail.registrationNumber}` : ''}`)}
            </span>
          ) : null}
        </div>
        <div className="cm-emr-sign-cell justify-end gap-1.5">
          <span>{zh ? '日期：' : 'Date: '}</span>
          <span className={cn('min-w-28 text-left font-mono text-xs tabular-nums', !signed && 'font-sans text-muted-foreground')}>
            {formattedSignedAt ?? (zh ? '[签署后自动生成]' : '[Generated on sign]')}
          </span>
        </div>
      </div>

      <p className="cm-emr-footer-note">
        {zh
          ? '为了您和家人的健康，请勿吸烟！如需戒烟帮助，请咨询戒烟医生。'
          : 'For the health of you and your family, please do not smoke. Consult your physician for cessation support.'}
      </p>
      <p aria-hidden="true" className="cm-emr-page-num">
        {zh ? '第 1 页 / 共 1 页' : 'Page 1 of 1'}
      </p>
    </article>
  )
}

export function ClinicalDocumentPaperVitalsStrip({
  detail,
  locale,
}: {
  detail?: DoctorCaseDetail | undefined
  locale: WorkspaceLocale
}): React.JSX.Element | null {
  const vitals = detail?.presentation?.vitalSigns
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

export function ClinicalDocumentPaperDiagnosisSection({
  diagnoses,
  editable,
  locale,
  onOpenDiagnosis,
  onOpenInsertDialog,
}: {
  diagnoses: readonly PaperDiagnosisEntry[]
  editable: boolean
  locale: WorkspaceLocale
  onOpenDiagnosis?: (() => void) | undefined
  onOpenInsertDialog?: (() => void) | undefined
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  return (
    <div className="cm-emr-row" data-clinical-document-section="impression-diagnosis">
      <div className="cm-emr-row-layout flex flex-col gap-1 @min-[540px]/emr-paper:flex-row @min-[540px]/emr-paper:items-start @min-[540px]/emr-paper:gap-1.5">
        <span className="cm-emr-label-col">
          {zh ? '印象诊断：' : 'Impression: '}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          {diagnoses.length === 0 ? (
            <p className="py-0.5 text-sm text-muted-foreground">
              {zh ? '暂未录入西医诊断' : 'No Western diagnoses recorded yet'}
            </p>
          ) : (
            <ol className="flex flex-col gap-1">
              {diagnoses.map((entry, index) => (
                <li className="cm-emr-diag-item" key={entry.catalogItemId}>
                  <span className="font-semibold">
                    {index + 1}. {entry.display}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground">
                    ({entry.code})
                  </span>
                  {entry.role === 'primary' ? (
                    <Badge className="h-5 border-success/40 bg-success/10 px-1.5 font-sans text-[11px] text-success" variant="outline">
                      {zh ? '主诊断' : 'Primary'}
                    </Badge>
                  ) : null}
                  <Badge className="h-5 px-1.5 font-sans text-[11px]" variant="secondary">
                    {diagnosisVerificationLabel(entry.verificationStatus, locale)}
                  </Badge>
                  {entry.note?.trim() ? (
                    <span className="text-xs text-muted-foreground">· {entry.note.trim()}</span>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
          {editable && (onOpenInsertDialog !== undefined || onOpenDiagnosis !== undefined) ? (
            <div className="cm-emr-edit-only flex flex-wrap items-center gap-1.5 pt-0.5 font-sans">
              {onOpenInsertDialog === undefined || diagnoses.length === 0 ? null : (
                <Button onClick={onOpenInsertDialog} size="xs" type="button" variant="outline">
                  <ListPlusIcon aria-hidden="true" data-icon="inline-start" />
                  {zh ? '插入诊断至评估' : 'Insert diagnoses'}
                </Button>
              )}
              {onOpenDiagnosis === undefined ? null : (
                <Button onClick={onOpenDiagnosis} size="xs" type="button" variant="ghost">
                  {zh ? '管理本诊诊断' : 'Manage diagnoses'}
                  <ArrowRightIcon aria-hidden="true" data-icon="inline-end" />
                </Button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function InsertDiagnosisDialog({
  diagnoses,
  locale,
  onInsert,
  onOpenChange,
  open,
}: {
  diagnoses: readonly PaperDiagnosisEntry[]
  locale: WorkspaceLocale
  onInsert: (selected: PaperDiagnosisEntry[]) => void
  onOpenChange: (open: boolean) => void
  open: boolean
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const [query, setQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(diagnoses.map(item => item.catalogItemId)))
  const wasOpenRef = useRef(false)

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setQuery('')
      setSelectedIds(new Set(diagnoses.map(item => item.catalogItemId)))
    }
    wasOpenRef.current = open
  }, [open, diagnoses])

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen)
  }

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    if (normalized.length === 0) return diagnoses
    return diagnoses.filter(item =>
      item.display.toLowerCase().includes(normalized)
      || item.code.toLowerCase().includes(normalized),
    )
  }, [diagnoses, query])

  const selectedList = useMemo(
    () => diagnoses.filter(item => selectedIds.has(item.catalogItemId)),
    [diagnoses, selectedIds],
  )
  const allFilteredSelected = filtered.length > 0 && filtered.every(item => selectedIds.has(item.catalogItemId))

  const toggleItem = (id: string) => {
    setSelectedIds(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllFiltered = (checked: boolean) => {
    setSelectedIds(current => {
      const next = new Set(current)
      for (const item of filtered) {
        if (checked) next.add(item.catalogItemId)
        else next.delete(item.catalogItemId)
      }
      return next
    })
  }

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{zh ? '插入西医诊断' : 'Insert diagnoses'}</DialogTitle>
          <DialogDescription>
            {zh
              ? '勾选本次就诊的西医诊断条目，以规范格式追加至病历「评估」区（病历单「印象诊断」栏已自动同步）。'
              : 'Select Western diagnoses from this encounter to append into the clinical assessment section.'}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
              <Checkbox
                aria-label={zh ? '全选西医诊断' : 'Select all diagnoses'}
                checked={allFilteredSelected}
                onCheckedChange={checked => toggleAllFiltered(checked === true)}
              />
              <span>
                {zh
                  ? `全选（已选 ${selectedList.length}/${diagnoses.length}）`
                  : `Select all (${selectedList.length}/${diagnoses.length})`}
              </span>
            </label>
            <Input
              aria-label={zh ? '筛选编码或诊断名称' : 'Filter diagnosis code or name'}
              className="h-8 w-56 text-xs"
              onChange={event => setQuery(event.currentTarget.value)}
              placeholder={zh ? '筛选编码 / 诊断名称...' : 'Filter code or name...'}
              value={query}
            />
          </div>
          {filtered.length === 0 ? (
            <p className="rounded-md border border-dashed py-6 text-center text-xs text-muted-foreground">
              {zh ? '未匹配到可插入的西医诊断条目。' : 'No matching diagnoses found.'}
            </p>
          ) : (
            <div className="grid max-h-[45vh] grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
              {filtered.map(item => {
                const checked = selectedIds.has(item.catalogItemId)
                return (
                  <label
                    className={cn(
                      'flex w-full cursor-pointer items-start gap-2.5 rounded-md border p-2.5 text-left text-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
                      checked ? 'border-info/50 bg-info/10 hover:bg-info/15' : 'bg-card hover:bg-muted/50',
                    )}
                    key={item.catalogItemId}
                  >
                    <Checkbox
                      checked={checked}
                      className="mt-0.5 shrink-0"
                      onCheckedChange={() => toggleItem(item.catalogItemId)}
                    />
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">{item.display}</span>
                        {item.role === 'primary' ? (
                          <Badge className="h-5 border-success/40 bg-success/10 px-1.5 text-[11px] text-success" variant="outline">
                            {zh ? '主诊断' : 'Primary'}
                          </Badge>
                        ) : null}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        <span className="font-mono">{item.code}</span>
                        {' · '}
                        {diagnosisVerificationLabel(item.verificationStatus, locale)}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          )}
        </div>
        <DialogFooter className="sm:justify-between">
          <span className="self-center text-xs text-muted-foreground">
            {zh ? `将插入 ${selectedList.length} 条西医诊断` : `${selectedList.length} diagnosis(es) selected`}
          </span>
          <div className="flex items-center gap-2">
            <Button onClick={() => onOpenChange(false)} type="button" variant="outline">
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button
              disabled={selectedList.length === 0}
              onClick={() => {
                onInsert(selectedList)
                onOpenChange(false)
              }}
              type="button"
            >
              {zh ? `插入到评估（${selectedList.length}）` : `Insert (${selectedList.length})`}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
