import {
  PREVISIT_IMPORTABLE_DOCUMENT_FIELDS,
  previsitVisualContentSchema,
  type PrevisitAttachmentKind,
  type PrevisitFollowUpItem,
  type PrevisitImportableDocumentField,
} from '@clinmesh/contracts/patient-channel'
import {
  findPrevisitFollowUpGroup,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitComplaintLabels,
  resolvePrevisitFollowUpLabels,
  resolvePrevisitQualityLabels,
} from '@clinmesh/contracts/previsit-visual-catalog'
import type { PrevisitSummarySession } from '@clinmesh/contracts/previsit-summary'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader } from '@clinmesh/ui/components/card'
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@clinmesh/ui/components/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@clinmesh/ui/components/dialog'
import { useQuery } from '@tanstack/react-query'
import {
  ChevronDownIcon,
  ClipboardListIcon,
  ExternalLinkIcon,
  EyeIcon,
  FilePlus2Icon,
  FileTextIcon,
  HelpCircleIcon,
  ImageIcon,
  MessageSquareQuoteIcon,
  PaperclipIcon,
  Undo2Icon,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { getDoctorCasePrevisit } from '../../shell/api-client.ts'
import { formatShanghaiMinute } from '../../shell/workspace-format.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  PREVISIT_FIELD_LABELS_EN,
  PREVISIT_FIELD_LABELS_ZH,
  countAvailablePrevisitDraftFields,
} from './previsit-draft-import.ts'

export interface PrevisitImportFeedback {
  readonly sessionId: string
  readonly importedFields: readonly PrevisitImportableDocumentField[]
  readonly skippedFields: readonly PrevisitImportableDocumentField[]
  readonly preservedEditedFields?: readonly PrevisitImportableDocumentField[] | undefined
}

function respondentLabel(respondent: PrevisitSummarySession['respondent'], locale: WorkspaceLocale): string {
  if (respondent === 'family') return locale === 'zh-CN' ? '家属代填' : 'Family'
  return locale === 'zh-CN' ? '患者本人' : 'Self'
}

function statusBadgeLabel(status: PrevisitSummarySession['status'], locale: WorkspaceLocale): string {
  switch (status) {
    case 'submitted': return locale === 'zh-CN' ? '已提交' : 'Submitted'
    case 'bound': return locale === 'zh-CN' ? '已绑定病例' : 'Bound to case'
    case 'active': return locale === 'zh-CN' ? '填写中（草稿）' : 'In progress (draft)'
    case 'expired': return locale === 'zh-CN' ? '已过期' : 'Expired'
  }
}

function followUpReasonLabel(reason: PrevisitFollowUpItem['reason'], locale: WorkspaceLocale): string {
  switch (reason) {
    case 'submitted-early': return locale === 'zh-CN' ? '提前提交' : 'Submitted early'
    case 'uncertain': return locale === 'zh-CN' ? '患者不清楚' : 'Uncertain'
    case 'not-asked': return locale === 'zh-CN' ? '尚未询问' : 'Not yet asked'
  }
}

function attachmentKindLabel(kind: PrevisitAttachmentKind, locale: WorkspaceLocale): string {
  switch (kind) {
    case 'lab-report': return locale === 'zh-CN' ? '外院报告' : 'Lab report'
    case 'report-or-medication': return locale === 'zh-CN' ? '报告或药盒' : 'Report or medication package'
    case 'medication-box': return locale === 'zh-CN' ? '药盒照片' : 'Medication'
    case 'symptom-photo': return locale === 'zh-CN' ? '患处照片' : 'Symptom'
    case 'other': return locale === 'zh-CN' ? '补充资料' : 'Record'
  }
}

function formatAttachmentBytes(sizeBytes: number | undefined): string {
  if (sizeBytes === undefined || sizeBytes <= 0) return ''
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

function renderContentFields(content: PrevisitSummarySession['content'], locale: WorkspaceLocale): ReactNode {
  const text = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  if (typeof content === 'object' && content !== null && 'kind' in content && content.kind === 'placeholder-v1') {
    const chiefComplaint = 'chiefComplaint' in content && typeof content.chiefComplaint === 'string'
      ? content.chiefComplaint.trim()
      : ''
    const supplementalNotes = 'supplementalNotes' in content && typeof content.supplementalNotes === 'string'
      ? content.supplementalNotes.trim()
      : ''
    return (
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        <div className="rounded-md border bg-muted/30 p-2.5">
          <dt className="text-xs text-muted-foreground">{text('患者主诉原文', 'Patient chief complaint')}</dt>
          <dd className="mt-1 whitespace-pre-wrap text-foreground">
            {chiefComplaint.length > 0 ? chiefComplaint : text('患者选择进诊室当面说明', 'To be discussed in person')}
          </dd>
        </div>
        <div className="rounded-md border bg-muted/30 p-2.5">
          <dt className="text-xs text-muted-foreground">{text('补充说明原文', 'Supplemental notes')}</dt>
          <dd className="mt-1 whitespace-pre-wrap text-foreground">
            {supplementalNotes.length > 0 ? supplementalNotes : text('未填写', 'None provided')}
          </dd>
        </div>
      </dl>
    )
  }

  const visualParsed = previsitVisualContentSchema.safeParse(content)
  if (visualParsed.success) {
    const v = visualParsed.data
    const complaints = resolvePrevisitComplaintLabels(v.selectedComplaints)
    const parts = resolvePrevisitBodyPartLabels(v.selectedBodyParts)
    const qualities = resolvePrevisitQualityLabels(v.selectedQualities)
    const followUps = [
      ...resolvePrevisitFollowUpLabels(v.selectedFollowUps),
      ...v.dynamicFollowUpAnswers.map(item => item.label),
    ]
    const denied = [
      ...v.deniedFollowUpGroups
        .map(id => findPrevisitFollowUpGroup(id)?.deniedSummary)
        .filter((entry): entry is string => entry !== undefined && entry.length > 0),
      ...v.dynamicDeniedSummaries,
    ]
    const revisitRedFlags = resolvePrevisitFollowUpLabels(v.revisitRedFlags)
    const safetyLines: string[] = []
    if (v.allergyStatus === 'none-known') safetyLines.push(text('过敏：无已知药物过敏', 'Allergies: None known'))
    else if (v.allergyStatus === 'reported' && v.selectedAllergies.length > 0) {
      safetyLines.push(text(`过敏：${v.selectedAllergies.join('、')}`, `Allergies: ${v.selectedAllergies.join(', ')}`))
    }
    if (v.chronicStatus === 'none') safetyLines.push(text('慢病：否认常见慢病史', 'Chronic: None reported'))
    else if (v.chronicStatus === 'reported' && v.selectedChronic.length > 0) {
      safetyLines.push(text(`慢病：${v.selectedChronic.join('、')}`, `Chronic: ${v.selectedChronic.join(', ')}`))
    }
    if (v.preVisitMedication) safetyLines.push(text(`院前用药：${v.preVisitMedication}`, `Pre-visit meds: ${v.preVisitMedication}`))

    const cells: Array<{ readonly key: string; readonly label: string; readonly value: string }> = []
    if (v.revisitChange || v.revisitAdherence || v.revisitNeeds.length > 0 || revisitRedFlags.length > 0) {
      if (v.revisitChange) cells.push({ key: 'revisitChange', label: text('复诊症状变化', 'Revisit status'), value: v.revisitChange })
      if (v.revisitAdherence) cells.push({ key: 'revisitAdherence', label: text('服药依从性', 'Adherence'), value: v.revisitAdherence })
      if (v.revisitNeeds.length > 0) cells.push({ key: 'revisitNeeds', label: text('本次诉求', 'Visit needs'), value: v.revisitNeeds.join('、') })
      if (revisitRedFlags.length > 0) cells.push({ key: 'revisitRedFlags', label: text('新发伴随不适', 'New symptoms'), value: revisitRedFlags.join('、') })
    } else {
      if (complaints.length > 0) cells.push({ key: 'complaints', label: text('自选主诉', 'Selected complaints'), value: complaints.join('、') })
      if (parts.length > 0 || v.bodyPartUnsure) {
        cells.push({
          key: 'parts',
          label: text('定位部位', 'Anatomical sites'),
          value: v.bodyPartUnsure ? text('患者自报位置不固定', 'Uncertain site') : parts.join('、'),
        })
      }
      const courseParts = [
        v.severityScore !== undefined ? `${v.severityScore}/10 分` : '',
        v.duration ?? '',
        v.timing ?? '',
        qualities.join('、'),
      ].filter(item => item.length > 0)
      if (courseParts.length > 0) {
        cells.push({ key: 'course', label: text('程度、时程与性质', 'Severity, duration & quality'), value: courseParts.join(' · ') })
      }
      if (v.agentFindings.length > 0) {
        cells.push({
          key: 'agentFindings',
          label: text('AI 专项核对记录', 'AI-guided intake findings'),
          value: v.agentFindings.map(item => `${item.label}：${item.value}`).join('；'),
        })
      }
      if (v.matchedDiseasePacks.length > 0) {
        const sourceTag = (src: 'prior-history' | 'chief-complaint' | 'department') => (
          src === 'prior-history'
            ? text('既往史协同', 'Prior history')
            : src === 'chief-complaint'
              ? text('主诉触发', 'Chief complaint')
              : text('科室默认', 'Department')
        )
        cells.push({
          key: 'matchedDiseasePacks',
          label: text('已协同专病包', 'Coordinated disease packs'),
          value: v.matchedDiseasePacks.map(p => `${p.titleZh}（${sourceTag(p.matchSource)}）`).join('、'),
        })
      }
      if (followUps.length > 0) {
        cells.push({ key: 'followUps', label: text('鉴别追问肯定项', 'Affirmative follow-ups'), value: followUps.join('、') })
      }
      if (denied.length > 0) {
        cells.push({ key: 'denied', label: text('患者明确否认', 'Explicitly denied'), value: denied.join('、') })
      }
      if (safetyLines.length > 0) {
        cells.push({ key: 'safety', label: text('过敏、慢病与院前用药', 'Allergies, chronic & meds'), value: safetyLines.join('；') })
      }
      if (v.menstrualNote) {
        cells.push({ key: 'menstrual', label: text('月经史', 'Menstrual history'), value: v.menstrualNote })
      }
      if (v.obstetricNote) {
        cells.push({ key: 'obstetric', label: text('孕产史', 'Obstetric history'), value: v.obstetricNote })
      }
    }
    if (v.freeNote) {
      cells.push({ key: 'freeNote', label: text('补充说明原文', 'Supplemental notes'), value: v.freeNote })
    }
    if (cells.length === 0) {
      cells.push({
        key: 'empty',
        label: text('填报说明', 'Intake note'),
        value: text('患者选择进诊室当面说明', 'Patient chose to discuss in person'),
      })
    }
    return (
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        {cells.map(cell => (
          <div key={cell.key} className="rounded-md border bg-muted/30 p-2.5">
            <dt className="text-xs text-muted-foreground">{cell.label}</dt>
            <dd className="mt-1 whitespace-pre-wrap text-foreground">{cell.value}</dd>
          </div>
        ))}
      </dl>
    )
  }

  return (
    <pre className="overflow-x-auto rounded-md border bg-muted/30 p-2.5 text-xs text-foreground">
      {JSON.stringify(content, null, 2)}
    </pre>
  )
}

export function PrevisitSummary({
  canApplyDraft,
  canImportDraft = false,
  caseId,
  handledPromptKeys,
  importFeedback,
  locale,
  onImportDraft,
  onMarkPromptHandled,
  onUndoImport,
  scope,
}: {
  canApplyDraft?: ((session: PrevisitSummarySession) => boolean) | undefined
  canImportDraft?: boolean | undefined
  caseId: string
  handledPromptKeys?: ReadonlySet<string> | undefined
  importFeedback?: PrevisitImportFeedback | undefined
  locale: WorkspaceLocale
  onImportDraft?: ((session: PrevisitSummarySession) => void) | undefined
  onMarkPromptHandled?: ((promptKey: string) => void) | undefined
  onUndoImport?: (() => void) | undefined
  scope: readonly unknown[]
}): React.JSX.Element | null {
  const text = (zh: string, en: string) => locale === 'zh-CN' ? zh : en
  const fieldLabels = locale === 'zh-CN' ? PREVISIT_FIELD_LABELS_ZH : PREVISIT_FIELD_LABELS_EN
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null)
  const [localHandledKeys, setLocalHandledKeys] = useState<ReadonlySet<string>>(() => new Set())
  const effectiveHandledKeys = handledPromptKeys ?? localHandledKeys
  const markPromptHandled = (promptKey: string) => {
    if (onMarkPromptHandled !== undefined) {
      onMarkPromptHandled(promptKey)
    } else {
      setLocalHandledKeys(prev => (prev.has(promptKey) ? prev : new Set(prev).add(promptKey)))
    }
  }
  const previsitQuery = useQuery({
    queryFn: ({ signal }) => getDoctorCasePrevisit(caseId, signal),
    queryKey: ['doctor-previsit', ...scope, caseId],
    retry: false,
  })

  if (previsitQuery.isPending || previsitQuery.isError) return null
  const sessions = previsitQuery.data?.sessions ?? []
  if (sessions.length === 0) return null

  const latest = sessions[0]!
  const timestamp = latest.submittedAt ?? latest.updatedAt
  const availableDraftFields = countAvailablePrevisitDraftFields(latest.clinicalDraft)
  const activeFeedback = importFeedback?.sessionId === latest.sessionId ? importFeedback : undefined
  const promptKey = `${caseId}:${latest.sessionId}`
  const alreadyImported = activeFeedback !== undefined && activeFeedback.importedFields.length > 0
  const canUndo = alreadyImported && onUndoImport !== undefined
  const canPromptImport = onImportDraft !== undefined
    && canImportDraft
    && availableDraftFields > 0
    && !alreadyImported
    && !effectiveHandledKeys.has(promptKey)
    && (canApplyDraft?.(latest) ?? true)
  const importConfirmPrompt = text(
    '确认将患者诊前自述（仅 7 项白名单字段）导入当前未签署病历草稿？',
    'Confirm importing patient self-reported previsit draft (7 whitelist fields only) into the unsigned clinical record?',
  )
  const previewDraftFields = PREVISIT_IMPORTABLE_DOCUMENT_FIELDS.flatMap((field) => {
    const value = latest.clinicalDraft[field]?.trim()
    return value !== undefined && value.length > 0
      ? [{ field, label: fieldLabels[field], value }]
      : []
  })

  const undoActionNode = !canUndo ? null : (
    <Button
      onClick={onUndoImport}
      size="sm"
      type="button"
      variant="outline"
    >
      <Undo2Icon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
      {text('撤回导入', 'Undo import')}
    </Button>
  )

  return (
    <section
      aria-label={text('诊前预问诊小结（待核实）', 'Previsit intake summary (unverified)')}
      className="shrink-0"
      data-agent-hidden=""
    >
      <Collapsible defaultOpen key={`${caseId}:${latest.sessionId}`}>
        <Card className="gap-2 py-3" size="sm">
          <CardHeader className="py-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CollapsibleTrigger className="group flex flex-1 flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                <ClipboardListIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                <span>{text('诊前预问诊小结（待核实）', 'Previsit Intake Summary (Unverified)')}</span>
                <Badge variant="outline">{respondentLabel(latest.respondent, locale)}</Badge>
                <Badge variant={latest.status === 'submitted' || latest.status === 'bound' ? 'secondary' : 'outline'}>
                  {statusBadgeLabel(latest.status, locale)}
                </Badge>
                <time className="text-xs font-normal text-muted-foreground tabular-nums" dateTime={timestamp}>
                  {formatShanghaiMinute(timestamp)}
                </time>
                <ChevronDownIcon
                  aria-hidden="true"
                  className="ml-auto size-4 text-muted-foreground transition-transform group-data-panel-open:rotate-180"
                />
              </CollapsibleTrigger>
              {undoActionNode}
            </div>
          </CardHeader>
          <CollapsiblePanel>
            <CardContent className="flex flex-col gap-3 pt-1">

              {activeFeedback !== undefined ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-foreground" role="status">
                  <div className="flex flex-wrap items-center gap-2">
                    {activeFeedback.importedFields.length > 0 ? (
                      <span>
                        {text('已导入病历草稿：', 'Imported to draft: ')}
                        <strong>{activeFeedback.importedFields.map(field => fieldLabels[field]).join('、')}</strong>
                      </span>
                    ) : (activeFeedback.preservedEditedFields?.length ?? 0) > 0 ? (
                      <span>
                        {text('已撤回未改动导入字段，并保留医生后续手改字段：', 'Reverted untouched imported fields; preserved doctor edits: ')}
                        <strong>{activeFeedback.preservedEditedFields!.map(field => fieldLabels[field]).join('、')}</strong>
                      </span>
                    ) : (
                      <span>{text('未覆写任何字段（对应字段已由医生手改或已有内容）。', 'No fields overwritten (already edited by doctor).')}</span>
                    )}
                    {activeFeedback.skippedFields.length > 0 ? (
                      <span className="text-muted-foreground">
                        {text('已保护并跳过医生手改字段：', 'Skipped doctor-edited fields: ')}
                        {activeFeedback.skippedFields.map(field => fieldLabels[field]).join('、')}
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {latest.openingPrompt !== '' ? (
                <div className="rounded-md border bg-muted/20 p-2.5 text-sm">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <MessageSquareQuoteIcon aria-hidden="true" className="size-3.5" />
                    <span>{text('推荐接诊开场白', 'Suggested opening question')}</span>
                  </div>
                  <p className="mt-1 text-foreground">“{latest.openingPrompt}”</p>
                </div>
              ) : null}

              {latest.summary !== '' ? (
                <div className="rounded-md border bg-background p-2.5 text-sm">
                  <div className="text-xs font-medium text-muted-foreground">
                    {text('诊前小结', 'Summary')}
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-foreground">{latest.summary}</p>
                </div>
              ) : null}

              {renderContentFields(latest.content, locale)}

              {latest.pendingFollowUps.length > 0 ? (
                <div className="rounded-md border bg-muted/20 p-2.5 text-sm">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <HelpCircleIcon aria-hidden="true" className="size-3.5" />
                    <span>{text('诊中待补问清单', 'Pending follow-up questions')}</span>
                  </div>
                  <ul className="mt-1.5 flex flex-col gap-1.5">
                    {latest.pendingFollowUps.map(item => (
                      <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                        <span>• {item.question}</span>
                        <Badge className="h-4.5 px-1.5 py-0 text-[10px]" variant="outline">
                          {followUpReasonLabel(item.reason, locale)}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {latest.attachments.length > 0 ? (
                <div className="rounded-md border bg-muted/20 p-2.5 text-sm">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <PaperclipIcon aria-hidden="true" className="size-3.5" />
                    <span>
                      {text(
                        `患者上传外院资料（${latest.attachments.length} 份）`,
                        `Patient uploaded records (${latest.attachments.length})`,
                      )}
                    </span>
                  </div>
                  <ul className="mt-2 flex flex-col gap-2">
                    {latest.attachments.map((item) => {
                      const attachmentUrl = `/api/his/v1/doctor/cases/${encodeURIComponent(caseId)}/previsit/attachments/${encodeURIComponent(item.attachmentId)}`
                      const isImage = item.mimeType !== undefined && item.mimeType.startsWith('image/')
                      const isExpanded = previewAttachmentId === item.attachmentId
                      const sizeLabel = formatAttachmentBytes(item.sizeBytes)
                      return (
                        <li key={item.attachmentId} className="rounded-md border bg-background p-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              {isImage
                                ? <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                                : <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
                              <Badge className="h-4.5 px-1.5 py-0 text-[10px]" variant="secondary">
                                {attachmentKindLabel(item.kind, locale)}
                              </Badge>
                              <span className="truncate text-xs font-medium text-foreground">{item.label}</span>
                              {sizeLabel !== '' ? (
                                <span className="text-[11px] text-muted-foreground tabular-nums">{sizeLabel}</span>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-1.5">
                              {isImage ? (
                                <Button
                                  onClick={() => setPreviewAttachmentId(prev => (prev === item.attachmentId ? null : item.attachmentId))}
                                  size="sm"
                                  type="button"
                                  variant="outline"
                                >
                                  <EyeIcon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
                                  {isExpanded ? text('收起', 'Hide') : text('预览', 'Preview')}
                                </Button>
                              ) : null}
                              <a
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                                href={attachmentUrl}
                                rel="noopener noreferrer"
                                target="_blank"
                              >
                                <ExternalLinkIcon aria-hidden="true" className="size-3" />
                                <span>{text('新窗口打开', 'Open')}</span>
                              </a>
                            </div>
                          </div>
                          {isImage && isExpanded ? (
                            <div className="mt-2 overflow-hidden rounded-md border bg-muted/30 p-2">
                              <img
                                alt={item.label}
                                className="max-h-72 max-w-full rounded object-contain"
                                src={attachmentUrl}
                              />
                            </div>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ) : null}

              <p className="text-xs text-muted-foreground">
                {text(
                  '安全提示：以上内容均标注「患者诊前自述」，导入仅填写白名单 7 项且跳过医生手改字段，需经您当面核实并签署后生效。',
                  'Safety note: Patient-reported previsit notes only populate the 7 whitelist fields without overwriting doctor edits and require clinician verification before signing.',
                )}
              </p>
            </CardContent>
          </CollapsiblePanel>
        </Card>
      </Collapsible>

      <Dialog
        onOpenChange={(open) => {
          if (!open) markPromptHandled(promptKey)
        }}
        open={canPromptImport}
      >
        <DialogContent className="sm:max-w-lg" data-agent-hidden="">
          <DialogHeader>
            <DialogTitle>{text('发现患者诊前预问诊信息', 'Previsit Intake Information Available')}</DialogTitle>
            <DialogDescription>
              {text(
                '当前患者已提交诊前预问诊，是否将以下患者自述导入当前未签署病历草稿？',
                'This patient has submitted previsit intake notes. Import the self-reported fields below into the unsigned clinical record draft?',
              )}
            </DialogDescription>
          </DialogHeader>

          <div className="flex max-h-[55svh] flex-col gap-3 overflow-y-auto px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{respondentLabel(latest.respondent, locale)}</Badge>
              <time className="text-xs text-muted-foreground tabular-nums" dateTime={timestamp}>
                {formatShanghaiMinute(timestamp)}
              </time>
              {latest.attachments.length > 0 ? (
                <Badge variant="secondary">
                  {text(`外院资料 ${latest.attachments.length} 份`, `${latest.attachments.length} attachments`)}
                </Badge>
              ) : null}
            </div>

            <dl className="flex flex-col gap-2 text-sm">
              {previewDraftFields.map(item => (
                <div key={item.field} className="rounded-md border bg-muted/30 px-3 py-2">
                  <dt className="text-xs text-muted-foreground">{item.label}</dt>
                  <dd className="mt-1 whitespace-pre-wrap text-foreground">{item.value}</dd>
                </div>
              ))}
            </dl>

            <p className="text-xs text-muted-foreground">
              {text(
                '安全提示：仅导入白名单 7 项（主诉、现病史、既往史、过敏史、家族史、月经史、孕产史），自动跳过医生已手改字段，绝不改动体格检查与评估处置，导入后可撤回，签署前仍需您当面核实。',
                'Safety note: Only the 7 whitelist fields are imported while skipping doctor-edited fields; examination and assessment fields are never modified. Imports can be undone and require verification before signing.',
              )}
            </p>
          </div>

          <DialogFooter>
            <Button
              onClick={() => markPromptHandled(promptKey)}
              size="sm"
              type="button"
              variant="outline"
            >
              {text('暂不导入', 'Skip for now')}
            </Button>
            <Button
              data-agent-confirm={importConfirmPrompt}
              onClick={() => {
                markPromptHandled(promptKey)
                onImportDraft?.(latest)
              }}
              size="sm"
              type="button"
            >
              <FilePlus2Icon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
              {text('确认导入病历草稿', 'Import to record draft')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
