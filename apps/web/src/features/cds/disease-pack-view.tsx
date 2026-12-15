import { clinicalPromptDismissBodySchema, type ClinicalPromptDismissBody } from '@clinmesh/contracts/clinical-prompt-cards'
import type { ClinicalOverrideReason } from '@clinmesh/contracts/clinical-quality'
import { Button } from '@clinmesh/ui/components/button'
import { useId, useState } from 'react'
import { ClinicalOverrideFields } from './clinical-quality-banner.tsx'
import type { useDismissClinicalPrompt } from './disease-pack-queries.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const dismissReasonSchema = clinicalPromptDismissBodySchema.pick({ note: true, reasonCode: true })

const defaultDismissReason: ClinicalOverrideReason = 'clinical-judgement'

const defaultDismissNotes: Record<ClinicalOverrideReason, readonly [string, string]> = {
  'clinical-judgement': ['结合当前临床评估，暂不需执行该项', 'Not clinically indicated after current assessment'],
  'documented-contraindication': ['存在明确禁忌或不良反应风险，暂不采纳', 'Documented contraindication or adverse risk'],
  'emergency-care': ['当前以急危重症优先处置，暂缓该项', 'Deferred due to urgent or emergency care priority'],
  'external-result-verified': ['已核对院外或他科近期检查结果，无需重复', 'Verified recent external or bedside result'],
  'patient-informed-refusal': ['经沟通告知后患者及家属拒绝该项安排', 'Patient or family declined after counseling'],
  'result-pending-follow-up': ['已同步开立相关检查并安排随访复核', 'Ordered workup and arranged follow-up review'],
}

function defaultDismissNoteFor(reason: ClinicalOverrideReason, zh: boolean): string {
  return defaultDismissNotes[reason][zh ? 0 : 1]
}

function isPresetDefaultNote(note: string, zh: boolean): boolean {
  const trimmed = note.trim()
  return Object.values(defaultDismissNotes).some(pair => pair[zh ? 0 : 1] === trimmed)
}

/** 来源标签的包名取运行态的 `titleZh`，不在前端写死包名。 */
export function packSourceLabel(packs: ReadonlyArray<{ packId: string; titleZh: string }>, packId: string | null | undefined) {
  return packs.find(pack => pack.packId === packId)?.titleZh ?? null
}

export function PackSourceTag({ purposeZh, titleZh }: { purposeZh?: string | undefined; titleZh: string }) {
  return <span className="text-xs text-muted-foreground" data-pack-source="">{purposeZh ? `${titleZh} · ${purposeZh}` : titleZh}</span>
}

/** 专病包来源建议的行内“不采纳”表单：预填默认原因与说明，允许按需修改，提交时只回传已通过校验的值。 */
export function PackRowDismissForm({ locale, onCancel, onSubmit, pending = false }: {
  locale: WorkspaceLocale
  onCancel: () => void
  onSubmit: (value: Pick<ClinicalPromptDismissBody, 'note' | 'reasonCode'>) => void
  pending?: boolean | undefined
}) {
  const id = useId()
  const zh = locale === 'zh-CN'
  const [reason, setReason] = useState<ClinicalOverrideReason | null>(defaultDismissReason)
  const [note, setNote] = useState(() => defaultDismissNoteFor(defaultDismissReason, zh))
  const handleReasonChange = (nextReason: ClinicalOverrideReason | null) => {
    setReason(nextReason)
    if (nextReason !== null && (note.trim() === '' || isPresetDefaultNote(note, zh))) {
      setNote(defaultDismissNoteFor(nextReason, zh))
    }
  }
  const parsed = dismissReasonSchema.safeParse({ note, reasonCode: reason })
  return <div className="flex min-w-0 flex-col gap-2" data-pack-dismiss-form="">
    <ClinicalOverrideFields disabled={pending} id={id} locale={locale} reasonLabel={zh ? '不采纳原因' : 'Dismissal reason'} note={note} reason={reason} setNote={setNote} setReason={handleReasonChange} />
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button disabled={pending} onClick={onCancel} size="sm" type="button" variant="outline">{zh ? '取消' : 'Cancel'}</Button>
      <Button data-agent-confirm={zh ? '确认不采纳临床提示' : 'Confirm clinical prompt dismissal'} disabled={pending || !parsed.success} onClick={() => { if (parsed.success) onSubmit(parsed.data) }} size="sm" type="button">
        {zh ? '确认不采纳' : 'Confirm dismissal'}
      </Button>
    </div>
  </div>
}

/** 不采纳的提示卡目标：`ruleOutItemId` 只在逐项不采纳排雷项时给出。 */
export interface PackDismissTarget {
  cardId: string
  packId: string | null
  ruleOutItemId?: string | undefined
}

/** 行内不采纳：填原因与说明，提交到提示卡不采纳接口，失败时在表单下显示错误；成功后回调 `onDone`。 */
export function PackDismissForm({ dismiss, locale, onCancel, onDone, target, timing }: {
  dismiss: ReturnType<typeof useDismissClinicalPrompt>
  locale: WorkspaceLocale
  onCancel: () => void
  onDone?: (() => void) | undefined
  target: PackDismissTarget
  timing: ClinicalPromptDismissBody['timing']
}) {
  return <>
    <PackRowDismissForm locale={locale} onCancel={onCancel} pending={dismiss.isPending} onSubmit={value => dismiss.mutate({
      cardId: target.cardId, ...value, ...(target.packId === null ? {} : { packId: target.packId }),
      ...(target.ruleOutItemId === undefined ? {} : { ruleOutItemId: target.ruleOutItemId }), timing,
    }, onDone === undefined ? undefined : { onSuccess: onDone })} />
    {dismiss.isError && dismiss.variables?.cardId === target.cardId ? <p className="text-xs text-destructive" role="alert">{getWorkspaceErrorMessage(dismiss.error, getWorkspaceMessages(locale))}</p> : null}
  </>
}

/** 已不采纳项的留痕行：“已不采纳{对象} · {理由}”。 */
export function PackDismissedLine({ label, locale, note, ...attrs }: { label: string; locale: WorkspaceLocale; note: string } & Record<`data-${string}`, string>) {
  return <p className="text-xs text-muted-foreground" {...attrs}>{locale === 'zh-CN' ? `已不采纳${label} · ${note}` : `Dismissed ${label} · ${note}`}</p>
}
