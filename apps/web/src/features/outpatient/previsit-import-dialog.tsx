import { useEffect, useState } from 'react'
import { AlertTriangleIcon, FilePlus2Icon, QuoteIcon } from 'lucide-react'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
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
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import {
  PREVISIT_FIELD_LABELS_EN,
  PREVISIT_FIELD_LABELS_ZH,
  PREVISIT_IMPORTABLE_FIELDS,
  type PrevisitFieldCurrentState,
  type PrevisitImportFieldDraft,
  type PrevisitImportableField,
} from './previsit-import-mapper.ts'

export interface PrevisitImportDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly drafts: readonly PrevisitImportFieldDraft[]
  readonly fieldStates: Readonly<Record<PrevisitImportableField, PrevisitFieldCurrentState>>
  readonly simulated?: boolean
  readonly reviewedByPatient: boolean
  readonly pending: boolean
  readonly error: string | null
  readonly zh: boolean
  readonly onConfirm: (selectedFields: readonly PrevisitImportableField[]) => void
}

export function PrevisitImportDialog({
  open,
  onOpenChange,
  drafts,
  fieldStates,
  simulated,
  reviewedByPatient,
  pending,
  error,
  zh,
  onConfirm,
}: PrevisitImportDialogProps): React.JSX.Element {
  const now = useClinicalNow()
  const locale = zh ? 'zh-CN' : 'en-US'
  const fieldLabels = zh ? PREVISIT_FIELD_LABELS_ZH : PREVISIT_FIELD_LABELS_EN
  const [selected, setSelected] = useState<ReadonlySet<PrevisitImportableField>>(() => new Set())

  useEffect(() => {
    if (!open) return
    const next = new Set<PrevisitImportableField>()
    for (const draft of drafts) {
      if (!fieldStates[draft.field]?.protectedByDefault) {
        next.add(draft.field)
      }
    }
    setSelected(next)
  }, [open, drafts, fieldStates])

  const draftFields = new Set(drafts.map(item => item.field))
  const omittedFields = PREVISIT_IMPORTABLE_FIELDS.filter(field => !draftFields.has(field))
  const selectedList = PREVISIT_IMPORTABLE_FIELDS.filter(field => selected.has(field))

  const toggleField = (field: PrevisitImportableField, checked: boolean) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (checked) next.add(field)
      else next.delete(field)
      return next
    })
  }

  const confirmPrompt = zh
    ? '确认将勾选的患者诊前自述（仅限 7 项白名单字段）导入当前未签署病历草稿？'
    : 'Confirm importing selected patient self-reported fields (7-field whitelist only) into the unsigned record draft?'

  return (
    <Dialog open={open} pending={pending} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-agent-hidden="">
        <DialogHeader>
          <DialogTitle>
            {zh ? '核对并导入诊前自述' : 'Review & import previsit notes'}
          </DialogTitle>
          <DialogDescription>
            {zh
              ? '请逐项核对拟导入的 7 项白名单病历草稿及原话出处。确认后仅写入当前未签署病历草稿（Clinical Changeset），默认保护已有手工编辑内容。'
              : 'Review each whitelist draft field and its source quotes. Confirming writes only to the unsigned clinical note changeset and protects existing doctor edits by default.'}
          </DialogDescription>
        </DialogHeader>

        <div className="flex max-h-[60svh] flex-col gap-3 overflow-y-auto px-4 py-3">
          {!reviewedByPatient ? (
            <Alert className="border-warning/40 bg-warning/10 text-warning">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription>
                {simulated
                  ? (zh ? '内容来自模拟患者自述，请核实后再导入。' : 'Verify the simulated history before importing.')
                  : zh
                  ? '接诊自动交出 · 患者尚未核对，导入前请当面核实。'
                  : 'Auto-handed off at reception · not yet reviewed by patient. Verify in person before importing.'}
              </AlertDescription>
            </Alert>
          ) : null}

          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          <p className="text-xs leading-relaxed text-muted-foreground">
            {zh
              ? '严格限定 7 项白名单（主诉、现病史、既往史、过敏史、家族史、月经史、孕产史）；体格检查、辅助检查、评估、处置与随访绝不会被改动。缺证据项自动留空，不编造阴性症状、诊断或治疗。'
              : 'Strictly limited to the 7 whitelist fields. Physical examination, auxiliary examination, assessment, disposition, and follow-up are never modified. Fields without evidence stay empty.'}
            {omittedFields.length > 0 ? (
              <span>
                {zh
                  ? ` 本次缺证据留空：${omittedFields.map(field => fieldLabels[field]).join('、')}。`
                  : ` Left empty due to missing evidence: ${omittedFields.map(field => fieldLabels[field]).join(', ')}.`}
              </span>
            ) : null}
          </p>

          <div className="flex flex-col gap-2.5">
            {drafts.map(draft => {
              const state = fieldStates[draft.field]
              const isProtected = Boolean(state?.protectedByDefault)
              const isChecked = selected.has(draft.field)
              const checkboxId = `previsit-import-field-${draft.field}`
              return (
                <div
                  key={draft.field}
                  data-import-field={draft.field}
                  className="rounded-lg border border-border bg-card p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor={checkboxId}
                      className="flex cursor-pointer items-center gap-2 text-sm font-medium text-foreground"
                    >
                      <Checkbox
                        id={checkboxId}
                        aria-label={zh ? `导入${draft.label}` : `Import ${draft.label}`}
                        checked={isChecked}
                        disabled={pending}
                        onCheckedChange={checked => toggleField(draft.field, checked)}
                      />
                      <span>{draft.label}</span>
                    </label>
                    <Badge variant="outline" className="px-1.5 py-0 text-[11px] font-normal">
                      {zh ? '患者自述' : 'Patient self-report'}
                    </Badge>
                    {isProtected ? (
                      <Badge variant="warning" className="px-1.5 py-0 text-[11px] font-normal">
                        {zh ? '已有内容 · 默认保护' : 'Existing content · Protected'}
                      </Badge>
                    ) : null}
                  </div>

                  {isProtected && state?.currentValue ? (
                    <div className="mt-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs text-foreground">
                      <span className="font-medium text-warning">
                        {zh ? '当前病历内容：' : 'Current record value: '}
                      </span>
                      <span className="whitespace-pre-wrap">{state.currentValue}</span>
                    </div>
                  ) : null}

                  <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                    {draft.value}
                  </p>

                  <div className="mt-2 space-y-1 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
                    <p className="flex items-center gap-1 font-medium text-foreground">
                      <QuoteIcon aria-hidden="true" className="size-3" />
                      <span>{zh ? '原话出处' : 'Source quotes'}</span>
                    </p>
                    <ul className="space-y-0.5">
                      {draft.citations.map((citation, index) => (
                        <li key={`${draft.field}-cite-${index}`} className="wrap-anywhere">
                          <span>“{citation.quote}”</span>
                          {citation.turn !== undefined ? (
                            <span className="ml-1 tabular-nums">
                              {zh ? `（第 ${citation.turn} 轮` : `(Turn ${citation.turn}`}
                              {citation.at ? ` · ${formatClinicalTime(citation.at, locale, now)}` : ''}
                              {zh ? '）' : ')'}
                            </span>
                          ) : citation.at ? (
                            <span className="ml-1 tabular-nums">
                              {`(${formatClinicalTime(citation.at, locale, now)})`}
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            {zh ? '暂不导入' : 'Skip for now'}
          </Button>
          <Button
            data-agent-confirm={confirmPrompt}
            size="sm"
            type="button"
            disabled={pending || selectedList.length === 0}
            onClick={() => onConfirm(selectedList)}
          >
            <FilePlus2Icon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
            {zh
              ? (selectedList.length > 0 ? `确认导入病历草稿（${selectedList.length} 项）` : '确认导入病历草稿')
              : `Import to draft (${selectedList.length})`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
