import type { ReactNode } from 'react'
import {
  AlertTriangleIcon,
  ChevronUpIcon,
  ClipboardListIcon,
  FilePlus2Icon,
  FileTextIcon,
  MessageSquarePlusIcon,
  QuoteIcon,
  ShieldAlertIcon,
  Undo2Icon,
} from 'lucide-react'
import type { z } from 'zod'
import type { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import type {
  PrevisitAcceptedUtterance,
  PrevisitHandoff,
  PrevisitSupplement,
  PrevisitSuspectedRisk,
} from '@clinmesh/contracts/previsit-task'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { formatClinicalTime } from '../../shell/clinical-date-time.ts'
import {
  formatDocumentCategory,
  formatRespondent,
  formatShortDate,
  formatSupplementAuthor,
  formatSupplementSource,
  isHandoffDegraded,
  summarizeFirstLayerHighlights,
} from './previsit-handoff-format.ts'
import {
  PREVISIT_FIELD_LABELS_EN,
  PREVISIT_FIELD_LABELS_ZH,
  type PrevisitImportBatch,
  type PrevisitImportableField,
} from './previsit-import-mapper.ts'
import { captureEditableFocusSnapshot, type FocusRestoreSnapshot } from './source-window.tsx'

type ExternalDocumentList = z.infer<typeof externalDocumentsSchema>['documents']

export interface PrevisitImportFeedbackSummary {
  readonly kind: 'imported' | 'reverted'
  readonly importedFields?: readonly PrevisitImportableField[] | undefined
  readonly skippedFields?: readonly PrevisitImportableField[] | undefined
  readonly revertedFields?: readonly PrevisitImportableField[] | undefined
  readonly preservedEditedFields?: readonly PrevisitImportableField[] | undefined
}

function fallbackDocumentTitle(mediaType: 'image/jpeg' | 'application/pdf' | 'application/json', zh: boolean): string {
  if (mediaType === 'application/json') return zh ? '外院检查文字报告' : 'External text report'
  if (mediaType === 'application/pdf') return zh ? '外院 PDF 资料' : 'External PDF document'
  return zh ? '外院图片资料' : 'External image document'
}

export interface PrevisitHandoffDrawerProps {
  readonly activeBatch: PrevisitImportBatch | undefined
  readonly activeDocuments: ExternalDocumentList
  readonly anyImportedUnedited: boolean
  readonly canManuallyImport: boolean
  readonly canRevertImport: boolean
  readonly displayFacts: readonly VisitFact[]
  readonly factsList: ReactNode
  readonly feedback: PrevisitImportFeedbackSummary | undefined
  readonly handoff: PrevisitHandoff
  readonly importPending: boolean
  readonly locale: 'zh-CN' | 'en-US'
  readonly now: string | undefined
  readonly pendingClues: PrevisitHandoff['visitFacts']['clues']
  readonly recordSigned: boolean
  readonly supplements: readonly PrevisitSupplement[]
  readonly suspectedRisks: readonly PrevisitSuspectedRisk[]
  readonly unorganizedMessages: readonly PrevisitAcceptedUtterance[]
  readonly zh: boolean
  readonly onCaptureRestoreTarget: (updater: FocusRestoreSnapshot | undefined | ((prev: FocusRestoreSnapshot | undefined) => FocusRestoreSnapshot | undefined)) => void
  readonly onCollapse?: (() => void) | undefined
  readonly onOpenDocument: (documentId: string) => void
  readonly onOpenImport: () => void
  readonly onOpenRaw: (fact?: VisitFact, risk?: PrevisitSuspectedRisk) => void
  readonly onRevertImport: () => void
}

export default function PrevisitHandoffDrawer({
  activeBatch,
  activeDocuments,
  anyImportedUnedited,
  canManuallyImport,
  canRevertImport,
  displayFacts,
  factsList,
  feedback,
  handoff,
  importPending,
  locale,
  now,
  pendingClues,
  recordSigned,
  supplements,
  suspectedRisks,
  unorganizedMessages,
  zh,
  onCaptureRestoreTarget,
  onCollapse,
  onOpenDocument,
  onOpenImport,
  onOpenRaw,
  onRevertImport,
}: PrevisitHandoffDrawerProps) {
  const fieldLabels = zh ? PREVISIT_FIELD_LABELS_ZH : PREVISIT_FIELD_LABELS_EN
  const degraded = isHandoffDegraded(handoff)
  const handedTime = (zh ? '交接 ' : 'Handoff ') + formatClinicalTime(handoff.handedAt, locale, now)
  const respondent = formatRespondent(handoff, zh)
  const highlights = degraded ? null : summarizeFirstLayerHighlights(displayFacts, handoff, zh)
  const methodLabel = handoff.simulation
    ? (zh ? '模拟自述' : 'Simulated history')
    : handoff.method === 'reception'
    ? (zh ? '接诊时交出' : 'Handed off at consultation')
    : (zh ? '患者提交' : 'Submitted by patient')
  const label = zh ? '诊前交接' : 'Previsit handoff'

  const priority = handoff.priority ? (
    <div className="flex items-baseline gap-2 px-3.5 pt-2.5 pb-0.5 text-[13.5px]">
      <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 translate-y-0.5 text-warning" />
      <strong className="shrink-0 font-semibold text-warning">{zh ? '优先' : 'Priority'}</strong>
      <span className="min-w-0 wrap-anywhere text-foreground">
        <span className="tabular-nums">{formatClinicalTime(handoff.priority.at, locale, now)}</span>
        {zh
          ? ` 自述“${handoff.priority.quote}”，已请其告知现场工作人员`
          : ` reported "${handoff.priority.quote}"; advised to alert onsite staff`}
      </span>
    </div>
  ) : null

  const suspectedRisksSection = suspectedRisks.length > 0 ? (
    <div
      data-handoff-section="suspected-risks"
      className="mx-3.5 my-2 space-y-1.5 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
        <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
          {zh ? '疑似风险线索' : 'Suspected risk cue'}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {zh
            ? '仅医生端展示 · 患者原话，不改变队列，不输出诊断或治疗建议'
            : 'Doctor-only · raw patient words, does not alter queue or propose diagnosis/treatment'}
        </span>
      </div>
      <ul className="space-y-1">
        {suspectedRisks.map((risk, index) => (
          <li
            key={`${risk.sessionId}-${risk.turn}-${index}`}
            className="flex flex-wrap items-baseline justify-between gap-2 text-foreground"
          >
            <div className="min-w-0 flex-1 wrap-anywhere">
              <span className="font-medium text-warning">{risk.label}</span>
              <span className="mx-1.5 text-xs tabular-nums text-muted-foreground">
                {formatClinicalTime(risk.at, locale, now)}
              </span>
              <span>“{risk.quote}”</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 shrink-0 px-1.5 text-xs text-info hover:bg-info/10 hover:text-info"
              onPointerDown={() => onCaptureRestoreTarget(captureEditableFocusSnapshot())}
              onMouseDown={() => onCaptureRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
              onClick={() => onOpenRaw(undefined, risk)}
            >
              {zh ? '查看原话' : 'View quote'}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  ) : null

  const importFeedbackBanner = feedback ? (
    <div
      role="status"
      data-handoff-import-feedback={feedback.kind}
      className="mx-3.5 my-1.5 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-foreground"
    >
      {feedback.kind === 'imported' ? (
        <>
          <span>
            {zh ? '已导入病历草稿：' : 'Imported into draft: '}
            <strong>{(feedback.importedFields ?? []).map(f => fieldLabels[f]).join(zh ? '、' : ', ')}</strong>
          </span>
          {(feedback.skippedFields?.length ?? 0) > 0 ? (
            <span className="text-muted-foreground">
              {zh ? '已保护跳过：' : 'Protected & skipped: '}
              {feedback.skippedFields!.map(f => fieldLabels[f]).join(zh ? '、' : ', ')}
            </span>
          ) : null}
        </>
      ) : (
        <>
          <span>
            {(feedback.revertedFields?.length ?? 0) > 0
              ? (zh
                  ? `已撤回：${feedback.revertedFields!.map(f => fieldLabels[f]).join('、')}`
                  : `Reverted: ${feedback.revertedFields!.map(f => fieldLabels[f]).join(', ')}`)
              : (zh ? '未撤回任何字段' : 'No fields reverted')}
          </span>
          {(feedback.preservedEditedFields?.length ?? 0) > 0 ? (
            <span className="text-warning">
              {zh ? '已保留医生手改：' : 'Preserved doctor edits: '}
              <strong>{feedback.preservedEditedFields!.map(f => fieldLabels[f]).join(zh ? '、' : ', ')}</strong>
            </span>
          ) : null}
        </>
      )}
    </div>
  ) : null

  const unorganizedSection = unorganizedMessages.length > 0 ? (
    <div
      data-handoff-section="unorganized-messages"
      className="border-t border-border/70 bg-warning/5 px-3.5 py-2 text-[13px]"
    >
      <div className="mb-1 flex flex-wrap items-center gap-1.5">
        <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
          {zh ? '接诊时未整理原话' : 'Unorganized at reception'}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {zh ? '接诊抢先冻结，以下原话未写入结构化事实' : 'Frozen at reception before organization'}
        </span>
      </div>
      <ul className="space-y-1">
        {unorganizedMessages.map(item => (
          <li key={item.utteranceId} className="grid grid-cols-[fit-content(40%)_1fr] gap-2 leading-relaxed">
            <span className="text-xs tabular-nums text-muted-foreground">
              {formatClinicalTime(item.at, locale, now)}
              {zh ? ` · 第 ${item.turn} 轮` : ` · T${item.turn}`}
            </span>
            <span className="min-w-0 wrap-anywhere text-foreground">{item.text}</span>
          </li>
        ))}
      </ul>
    </div>
  ) : null

  const supplementsSection = supplements.length > 0 ? (
    <div
      data-handoff-section="post-handoff-supplements"
      className="border-t border-info/30 bg-info/5 px-3.5 py-2 text-[13px]"
    >
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        <MessageSquarePlusIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
        <span className="text-xs font-semibold text-foreground">
          {zh ? '交接后追加陈述' : 'Post-handoff supplements'}
        </span>
        <span className="text-xs text-muted-foreground">
          {zh ? '与原交接明确区分，不自动改写已导入病历' : 'Separate from original handoff'}
        </span>
      </div>
      <ul className="space-y-1.5">
        {supplements.map(item => (
          <li key={item.supplementId} className="rounded-md border border-border/70 bg-background px-2.5 py-1.5">
            <div className="mb-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                {formatSupplementAuthor(item.author, zh)}
              </Badge>
              <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                {formatSupplementSource(item.source, zh)}
              </Badge>
              <span className="tabular-nums">{formatClinicalTime(item.at, locale, now)}</span>
            </div>
            <p className="wrap-anywhere text-foreground">{item.text}</p>
          </li>
        ))}
      </ul>
    </div>
  ) : null

  const attachmentsStrip = (activeDocuments.length > 0 || pendingClues.length > 0) ? (
    <div className="divide-y divide-border/70 border-t border-border/70">
      {activeDocuments.map(doc => {
        const title = doc.title ?? doc.recognition?.name ?? fallbackDocumentTitle(doc.mediaType, zh)
        const institution = doc.institution ?? doc.recognition?.source
        const shortDate = formatShortDate(doc.date ?? doc.recognition?.date)
        const docLabel = [title, institution, shortDate].filter(Boolean).join(' · ')
        const adopted = (doc.accepted?.length ?? 0) > 0
        const categoryLabel = formatDocumentCategory(doc.recognition?.category, doc.recognition?.reportKind, zh)
        const effectiveDuplicate = doc.duplicateOf ?? doc.recognition?.duplicateOf
        const reportItems = doc.recognition?.reportItems ?? []
        const medications = doc.recognition?.medications ?? []
        return (
          <div
            key={`${doc.documentId}:${doc.version}`}
            className="space-y-1.5 px-3 py-2 text-[13px]"
          >
            <div className="flex flex-wrap items-center gap-2">
              <FileTextIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 text-foreground">{docLabel}</span>
              {categoryLabel ? (
                <Badge variant="outline" className="px-1.5 py-0 text-[11px] font-normal">
                  {categoryLabel}
                </Badge>
              ) : null}
              {effectiveDuplicate ? (
                <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? `疑似重复 · ${effectiveDuplicate.slice(0, 8)}` : `Duplicate · ${effectiveDuplicate.slice(0, 8)}`}
                </Badge>
              ) : null}
              {!doc.available ? (
                <Badge variant="destructive" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? '原件已过期' : 'Expired'}
                </Badge>
              ) : adopted ? (
                <Badge variant="success" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? '已采信' : 'Adopted'}
                </Badge>
              ) : (
                <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
                  {zh ? '待核验' : 'Pending verification'}
                </Badge>
              )}
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="ml-auto h-6.5 px-2.5 text-xs"
                onPointerDown={() => onCaptureRestoreTarget(captureEditableFocusSnapshot())}
                onMouseDown={() => onCaptureRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
                onClick={() => onOpenDocument(doc.documentId)}
              >
                {zh ? '核验' : 'Verify'}
              </Button>
            </div>

            {doc.recognition?.summary ? (
              <p className="pl-6 text-xs text-muted-foreground wrap-anywhere">
                <span className="font-medium text-foreground">{zh ? '识别摘要（待核对原件）：' : 'Recognized summary (unverified): '}</span>
                {doc.recognition.summary}
              </p>
            ) : null}

            {reportItems.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pl-6 text-xs">
                {reportItems.map((item, idx) => (
                  <span
                    key={`${doc.documentId}-item-${idx}`}
                    className={cn(
                      'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 tabular-nums',
                      item.status === 'high' || item.status === 'low' || item.status === 'marked' || item.status === 'conflict'
                        ? 'border-warning/40 bg-warning/10 text-foreground'
                        : 'border-border bg-muted/30 text-muted-foreground',
                    )}
                  >
                    <span>{item.name}</span>
                    <strong className="font-medium text-foreground">
                      {item.value}{item.unit ? ` ${item.unit}` : ''}
                    </strong>
                    {item.flag ? <span className="text-warning">{item.flag}</span> : null}
                  </span>
                ))}
              </div>
            ) : null}

            {medications.length > 0 ? (
              <div className="pl-6 text-xs text-muted-foreground wrap-anywhere">
                <span className="font-medium text-foreground">
                  {zh ? '识别药盒（未核实，不自动入用药史）：' : 'Recognized medication box (unverified): '}
                </span>
                {medications.map(med => (
                  [med.name, med.specification].filter(Boolean).join(' ')
                )).join(zh ? '；' : '; ')}
              </div>
            ) : null}

            {adopted && doc.accepted?.length ? (
              <p className="pl-6 text-xs text-success wrap-anywhere">
                {zh ? '已采信依据：' : 'Adopted facts: '}
                {doc.accepted.map(entry => entry.description).join(zh ? '；' : '; ')}
              </p>
            ) : null}
          </div>
        )
      })}
      {pendingClues.map((clue, index) => (
        <div
          key={`${clue.title}-${index}`}
          className="flex flex-wrap items-center gap-2.5 px-3 py-2 text-[13px]"
        >
          <FileTextIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 text-foreground">{clue.title}</span>
          <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
            {zh ? '未上传' : 'Not uploaded'}
          </Badge>
        </div>
      ))}
    </div>
  ) : null

  const recordStatusBadge = recordSigned ? (
    <Badge
      variant="success"
      data-handoff-record-status="doctor-verified-signed"
      className="shrink-0 px-1.5 py-0 text-[11px] font-normal"
    >
      {zh ? '医生已核验并签署' : 'Doctor verified & signed'}
    </Badge>
  ) : activeBatch ? (
    <Badge
      variant={anyImportedUnedited ? 'info' : 'secondary'}
      data-handoff-record-status={anyImportedUnedited ? 'self-reported-imported' : 'doctor-edited'}
      className="shrink-0 px-1.5 py-0 text-[11px] font-normal"
    >
      {anyImportedUnedited
        ? (zh ? '患者自述导入（待核对）' : 'Self-reported import (pending review)')
        : (zh ? '导入后医生已修改' : 'Edited by doctor after import')}
    </Badge>
  ) : null

  if (degraded) {
    return (
      <section
        aria-label={label}
        data-handoff-collapsed="false"
        data-handoff-mode="degraded"
        className="overflow-hidden rounded-lg border border-border bg-card"
      >
        <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
          <ClipboardListIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
          <h3 className="text-[13px] font-semibold text-foreground">{label}</h3>
          <span className="text-xs text-muted-foreground tabular-nums">
            {handedTime} {methodLabel}
          </span>
          {!handoff.reviewed ? (
            <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
              {zh ? '患者未核对' : 'Unreviewed'}
            </Badge>
          ) : null}
          {respondent ? (
            <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
              {respondent}
            </Badge>
          ) : null}
          {recordStatusBadge}
          {onCollapse === undefined ? null : (
            <div className="ml-auto flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-expanded={true}
                className="h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={onCollapse}
              >
                <ChevronUpIcon aria-hidden="true" className="size-3.5" />
                <span>{zh ? '收起' : 'Collapse'}</span>
              </Button>
            </div>
          )}
        </header>

        {priority}
        {suspectedRisksSection}
        <div className="flex items-center gap-2 bg-warning/10 px-3 py-2 text-[13px] text-warning">
          <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          <span>{handoff.simulation
            ? (zh ? 'AI 整理未完成，以下为模拟自述，请核实。' : 'AI summary incomplete. Verify the simulated history below.')
            : (zh ? '本次预问诊未经智能整理，以下为患者原话' : 'Not organized by AI. Raw patient messages below.')}</span>
        </div>

        <div className="divide-y divide-border/70 px-3.5 py-1.5">
          {handoff.messages.map(message => (
            <div
              key={`${message.sessionId}-${message.turn}`}
              className="grid grid-cols-[fit-content(40%)_1fr] gap-2.5 py-1.5 text-[13.5px] leading-relaxed"
            >
              <span className="pt-0.5 text-xs tabular-nums text-muted-foreground">
                {formatClinicalTime(message.at, locale, now)}
              </span>
              <span className="min-w-0 whitespace-pre-line wrap-anywhere text-foreground">{message.text}</span>
            </div>
          ))}
        </div>

        {unorganizedSection}
        {supplementsSection}
        {factsList}
        {attachmentsStrip}
      </section>
    )
  }

  return (
    <section
      aria-label={label}
      data-handoff-collapsed="false"
      data-handoff-mode="structured"
      className="overflow-hidden rounded-lg border border-border bg-card"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5">
        <ClipboardListIcon
          aria-hidden="true"
          className={cn('size-3.5 shrink-0', handoff.priority || suspectedRisks.length > 0 ? 'text-warning' : 'text-muted-foreground')}
        />
        <h3 className="text-[13px] font-semibold text-foreground">{label}</h3>
        <span className="text-xs text-muted-foreground tabular-nums">
          {handedTime} {methodLabel}
        </span>
        {handoff.simulation ? (
          <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
            {zh ? '待医生核实' : 'Needs clinician review'}
          </Badge>
        ) : handoff.reviewed ? (
          <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
            {zh ? '患者已核对' : 'Reviewed'}
          </Badge>
        ) : (
          <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
            {zh ? '患者未核对' : 'Unreviewed'}
          </Badge>
        )}
        {respondent ? (
          <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-normal">
            {respondent}
          </Badge>
        ) : null}
        {recordStatusBadge}
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {canManuallyImport ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-6 gap-1 px-2 text-xs"
              onPointerDown={() => onCaptureRestoreTarget(captureEditableFocusSnapshot())}
              onMouseDown={() => onCaptureRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
              onClick={onOpenImport}
            >
              <FilePlus2Icon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '核对并导入病历' : 'Review & import'}</span>
            </Button>
          ) : null}
          {canRevertImport ? (
            <Button
              agentResponsibility
              type="button"
              variant="outline"
              size="xs"
              disabled={importPending}
              className="h-6 gap-1 px-2 text-xs"
              onClick={onRevertImport}
            >
              <Undo2Icon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '撤回导入' : 'Undo import'}</span>
            </Button>
          ) : null}
          {handoff.messages.length > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 gap-1 px-1.5 text-xs text-info hover:bg-info/10 hover:text-info"
              onPointerDown={() => onCaptureRestoreTarget(captureEditableFocusSnapshot())}
              onMouseDown={() => onCaptureRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
              onClick={() => onOpenRaw(undefined, undefined)}
            >
              <QuoteIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '原话' : 'Quotes'}</span>
            </Button>
          ) : null}
          {onCollapse === undefined ? null : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-expanded={true}
              className="h-6 gap-1 px-1.5 text-xs text-muted-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={onCollapse}
            >
              <ChevronUpIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '收起' : 'Collapse'}</span>
            </Button>
          )}
        </div>
      </header>

      {priority}
      {suspectedRisksSection}
      {importFeedbackBanner}

      {handoff.departmentMismatch ? (
        <div className="flex items-baseline gap-2 px-3.5 pt-1.5 text-[13px] text-warning">
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 translate-y-0.5" />
          <span>{handoff.departmentMismatch}</span>
        </div>
      ) : null}

      <p className="px-3.5 pt-2.5 pb-1 text-sm leading-relaxed text-foreground wrap-anywhere">
        {zh ? '主诉：' : 'Chief complaint: '}{handoff.chiefComplaint ?? (zh ? '未整理' : 'Not summarized')}
      </p>
      {handoff.summary && handoff.summary !== handoff.chiefComplaint ? (
        <p className="px-3.5 pb-1 text-[13.5px] whitespace-pre-line wrap-anywhere">{handoff.summary}</p>
      ) : null}

      {highlights && (highlights.keyHistoryMedAllergy.length > 0 || highlights.pendingVerificationItems.length > 0) ? (
        <div className="space-y-1 px-3.5 pb-1.5 text-xs text-muted-foreground">
          {highlights.keyHistoryMedAllergy.length > 0 ? (
            <p className="wrap-anywhere">
              <span className="font-medium text-foreground">{zh ? '重要病史/用药/过敏：' : 'Key history/meds/allergies: '}</span>
              {highlights.keyHistoryMedAllergy.join(zh ? '；' : '; ')}
            </p>
          ) : null}
          {highlights.pendingVerificationItems.length > 0 ? (
            <p className="wrap-anywhere">
              <span className="font-medium text-foreground">{zh ? '待核实项：' : 'Pending verification: '}</span>
              {highlights.pendingVerificationItems.join(zh ? '；' : '; ')}
            </p>
          ) : null}
        </div>
      ) : null}

      {handoff.questions.length > 0 ? (
        <div className="px-3.5 pb-2.5 text-[13.5px] text-muted-foreground wrap-anywhere">
          <span>{zh ? '想问医生：' : 'Questions for doctor: '}</span>
          <span className="font-medium text-foreground">{handoff.questions.join(zh ? '；' : '; ')}</span>
        </div>
      ) : null}

      {factsList}
      {unorganizedSection}
      {supplementsSection}
      {attachmentsStrip}
    </section>
  )
}
