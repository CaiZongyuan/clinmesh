import { clinicalPromptDismissReasonSchema as dismissReasonSchema, type ClinicalPromptDismissBody } from '@clinmesh/contracts/clinical-prompt-cards'
import type { ClinicalOverrideReason } from '@clinmesh/contracts/clinical-quality'
import { Button } from '@clinmesh/ui/components/button'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react'
import { useId, useState } from 'react'
import { ClinicalOverrideFields } from './clinical-quality-banner.tsx'
import type { useDismissClinicalPrompt } from './disease-pack-queries.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface QuickPackDismissPreset {
  readonly id: string
  readonly labelEn: string
  readonly labelZh: string
  readonly noteEn: string
  readonly noteZh: string
  readonly reasonCode: ClinicalOverrideReason
}

/** 高危排雷项与组套风险卡的一键受控不采纳预设：映射合法 ClinicalOverrideReason 与标准 ≥ 4 字审计说明。 */
export const QUICK_PACK_DISMISS_REASONS: readonly QuickPackDismissPreset[] = [
  {
    id: 'clinical-judgement',
    labelEn: 'Not clinically indicated',
    labelZh: '临床指征不符',
    noteEn: 'Assessed clinically and not indicated for this encounter',
    noteZh: '经临床评估本次诊疗暂不符合该项指征',
    reasonCode: 'clinical-judgement',
  },
  {
    id: 'external-result-verified',
    labelEn: 'Outside result verified',
    labelZh: '外院已查且核实',
    noteEn: 'Recent external result reviewed and verified',
    noteZh: '已核对近期外院同类结果，本次暂不重复开立',
    reasonCode: 'external-result-verified',
  },
  {
    id: 'result-pending-follow-up',
    labelEn: 'Deferred for follow-up',
    labelZh: '待复查 / 暂缓',
    noteEn: 'Deferred pending follow-up results and clinical reassessment',
    noteZh: '暂缓执行，待现有结果回报及随访复评',
    reasonCode: 'result-pending-follow-up',
  },
  {
    id: 'patient-informed-refusal',
    labelEn: 'Patient informed refusal',
    labelZh: '患者知情拒绝',
    noteEn: 'Informed patient declined this item after discussion',
    noteZh: '已充分告知临床风险，患者知情拒绝本次执行',
    reasonCode: 'patient-informed-refusal',
  },
] as const

/** 来源标签的包名取运行态的 `titleZh`，不在前端写死包名。 */
export function packSourceLabel(packs: ReadonlyArray<{ packId: string; titleZh: string }>, packId: string | null | undefined) {
  return packs.find(pack => pack.packId === packId)?.titleZh ?? null
}

export function PackSourceTag({ purposeZh, titleZh }: { purposeZh?: string | undefined; titleZh: string }) {
  return <span className="text-xs text-muted-foreground" data-pack-source="">{purposeZh ? `${titleZh} · ${purposeZh}` : titleZh}</span>
}

/** 专病包来源建议的行内“不采纳”表单：六个原因之一加 4–500 字说明，提交时只回传已通过校验的值。 */
export function PackRowDismissForm({ locale, onCancel, onSubmit, pending = false, stacked = false }: {
  locale: WorkspaceLocale
  onCancel: () => void
  onSubmit: (value: Pick<ClinicalPromptDismissBody, 'note' | 'reasonCode'>) => void
  pending?: boolean | undefined
  stacked?: boolean | undefined
}) {
  const id = useId()
  const zh = locale === 'zh-CN'
  const [reason, setReason] = useState<ClinicalOverrideReason | null>(null)
  const [note, setNote] = useState('')
  const parsed = dismissReasonSchema.safeParse({ note, reasonCode: reason })
  return <div className="flex min-w-0 flex-col gap-2" data-pack-dismiss-form="">
    <ClinicalOverrideFields disabled={pending} id={id} locale={locale} reasonLabel={zh ? '不采纳原因' : 'Dismissal reason'} note={note} reason={reason} setNote={setNote} setReason={setReason} stacked={stacked} />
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

/** 微弹层受控不采纳：提供 4 个临床高频一键原因胶囊与可展开自定义表单，不撑开下方表格行高。 */
export function PackDismissPopover({
  actionContext,
  disabled = false,
  dismiss,
  locale,
  onDone,
  target,
  timing,
  triggerAriaLabel,
  triggerLabel,
}: {
  actionContext?: ClinicalPromptDismissBody['actionContext']
  disabled?: boolean | undefined
  dismiss: ReturnType<typeof useDismissClinicalPrompt>
  locale: WorkspaceLocale
  onDone?: (() => void) | undefined
  target: PackDismissTarget
  timing: ClinicalPromptDismissBody['timing']
  triggerAriaLabel: string
  triggerLabel: string
}) {
  const zh = locale === 'zh-CN'
  const [open, setOpen] = useState(false)
  const [customOpen, setCustomOpen] = useState(false)

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    setCustomOpen(false)
    if (next) dismiss.reset()
  }

  const submitValue = (value: Pick<ClinicalPromptDismissBody, 'note' | 'reasonCode'>) => {
    dismiss.mutate({
      cardId: target.cardId,
      ...value,
      ...(target.packId === null ? {} : { packId: target.packId }),
      ...(target.ruleOutItemId === undefined ? {} : { ruleOutItemId: target.ruleOutItemId }),
      timing,
      ...(actionContext === undefined ? {} : { actionContext }),
    }, {
      onSuccess: () => {
        setOpen(false)
        setCustomOpen(false)
        onDone?.()
      },
    })
  }

  const matchesTargetError = dismiss.isError
    && dismiss.variables?.cardId === target.cardId
    && dismiss.variables?.ruleOutItemId === target.ruleOutItemId

  return (
    <Popover onOpenChange={handleOpenChange} open={open}>
      <PopoverTrigger
        render={
          <Button
            aria-label={triggerAriaLabel}
            className="text-muted-foreground hover:text-foreground"
            disabled={disabled || dismiss.isPending}
            size="xs"
            type="button"
            variant="ghost"
          />
        }
      >
        {triggerLabel}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3 text-xs" data-pack-dismiss-popover="">
        <PopoverTitle className="mb-2 text-xs font-semibold">
          {zh ? '选择不采纳原因' : 'Select dismissal reason'}
        </PopoverTitle>
        <div
          aria-label={zh ? '常用快捷原因' : 'Quick preset reasons'}
          className="flex flex-wrap gap-1.5"
          role="group"
        >
          {QUICK_PACK_DISMISS_REASONS.map(preset => (
            <Button
              key={preset.id}
              className="font-normal"
              data-agent-confirm={zh ? `确认不采纳临床提示（${preset.labelZh}）` : `Confirm clinical prompt dismissal (${preset.labelEn})`}
              disabled={dismiss.isPending}
              onClick={() => submitValue({ note: zh ? preset.noteZh : preset.noteEn, reasonCode: preset.reasonCode })}
              size="xs"
              type="button"
              variant="outline"
            >
              {zh ? preset.labelZh : preset.labelEn}
            </Button>
          ))}
        </div>
        <div className="mt-2.5 border-t border-border/60 pt-2">
          <Button
            aria-expanded={customOpen}
            className="gap-1 px-1 text-muted-foreground hover:text-foreground"
            disabled={dismiss.isPending}
            onClick={() => setCustomOpen(current => !current)}
            size="xs"
            type="button"
            variant="ghost"
          >
            {customOpen
              ? <ChevronDownIcon aria-hidden="true" className="size-3.5" />
              : <ChevronRightIcon aria-hidden="true" className="size-3.5" />}
            <span>{zh ? '自定义原因…' : 'Custom reason…'}</span>
          </Button>
          {customOpen ? (
            <div className="mt-2">
              <PackRowDismissForm
                locale={locale}
                onCancel={() => setOpen(false)}
                onSubmit={submitValue}
                pending={dismiss.isPending}
                stacked
              />
            </div>
          ) : null}
        </div>
        {matchesTargetError ? (
          <p className="mt-2 text-xs text-destructive" role="alert">
            {getWorkspaceErrorMessage(dismiss.error, getWorkspaceMessages(locale))}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/** 已不采纳项的留痕行：“已不采纳{对象} · {理由}”。 */
export function PackDismissedLine({ label, locale, note, ...attrs }: { label: string; locale: WorkspaceLocale; note: string } & Record<`data-${string}`, string>) {
  return <p className="text-xs text-muted-foreground" {...attrs}>{locale === 'zh-CN' ? `已不采纳${label} · ${note}` : `Dismissed ${label} · ${note}`}</p>
}
