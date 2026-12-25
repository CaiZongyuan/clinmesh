import {
  orderSetTemplateIds,
  type OrderSetDraft,
  type OrderSetDraftItem,
  type OrderSetItemKind,
  type OrderSetScope,
  type OrderSetTemplateId,
} from '@clinmesh/contracts/order-set-templates'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Popover, PopoverContent, PopoverTrigger } from '@clinmesh/ui/components/popover'
import { cn } from '@clinmesh/ui/lib/utils'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ClinicalPromptCard } from '@clinmesh/contracts/clinical-prompt-cards'
import { ChevronDownIcon, LayersIcon, Loader2Icon, XIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { getOrderSetDrafts, type DiseasePackTarget } from '../../shell/api-client.ts'
import { PackDismissedLine, PackDismissPopover, PackSourceTag, useClinicalPrompts, useDismissClinicalPrompt } from '../cds/index.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { WorkspaceSelect } from '../../shell/workspace-select.tsx'

export interface OrderSetApplyResult {
  addedCount: number
  error?: string
  extraNote?: string
  removedCount?: number | undefined
  reviewCount: number
}

export type OrderSetTarget =
  | { caseId: string; scope: 'outpatient' }
  | { admissionId: string; scope: 'inpatient'; surgeryExecutionId?: string | undefined }

const [cpId, baseId, cinId, secId] = orderSetTemplateIds
const both: readonly OrderSetScope[] = ['outpatient', 'inpatient']
const ipOnly: readonly OrderSetScope[] = ['inpatient']
const examLab: readonly OrderSetItemKind[] = ['examination', 'laboratory']
const optionRows: ReadonlyArray<readonly [OrderSetTemplateId, readonly OrderSetItemKind[], readonly OrderSetScope[], string, string]> = [
  [cpId, examLab, both, 'Chest pain stat work-up', '胸痛首诊急查'],
  [baseId, examLab, ipOnly, 'CAD admission baseline', '冠心病入院基线评估'],
  [cinId, ['medication', 'laboratory'], ipOnly, 'Contrast nephropathy perioperative hydration', '对比剂肾损高危围术期水化'],
  [secId, ['medication'], both, 'CAD/PCI secondary prevention', '冠心病/PCI 二级预防'],
]
export const orderSetSelectorOptions = Object.freeze(
  optionRows.map(([id, itemKinds, scopes, titleEn, titleZh]) => ({ id, itemKinds, scopes, titleEn, titleZh })),
)

export type OrderSetOption = (typeof orderSetSelectorOptions)[number]

export interface OrderSetFeedback {
  readonly alert?: string | undefined
  readonly flagged: readonly OrderSetDraftItem[]
  readonly summary?: string | undefined
  readonly templateId: OrderSetTemplateId
}

export interface OrderSetApplier {
  readonly apply: (id: OrderSetTemplateId, reviewedKeys?: readonly string[]) => void
  readonly busy: boolean
  readonly disabled: boolean
  readonly dismissFeedback: () => void
  readonly draftDestination: 'legacy' | 'changeset'
  readonly feedback: OrderSetFeedback | null
  readonly hasOptions: boolean
  readonly locale: WorkspaceLocale
  readonly options: readonly OrderSetOption[]
  readonly pendingId: OrderSetTemplateId | undefined
  readonly scopeKey: string
  readonly target: OrderSetTarget
}

export function orderSetExcludedIds(draft: OrderSetDraft, kind: OrderSetItemKind): Set<string> {
  return new Set(draft.items.flatMap(i => i.kind === kind && i.disposition === 'excluded' && i.matchedCatalogId !== null ? [i.matchedCatalogId] : []))
}

function badgeFor(d: OrderSetDraftItem['disposition'], zh: boolean): [string, 'outline' | 'secondary' | 'warning'] | undefined {
  if (d === 'excluded') return [zh ? '已按禁忌剔除' : 'Excluded', 'warning']
  if (d === 'skipped') return [zh ? '术前已在用 · 默认跳过' : 'Already active · skipped', 'secondary']
  if (d === 'needs-review') return [zh ? '待核实' : 'Needs verification', 'warning']
  return d === 'unavailable' ? [zh ? '暂不可开立' : 'Unavailable', 'outline'] : undefined
}

const MAX_INLINE_ORDER_SET_CHIPS = 3

export function useOrderSetApplier({
  disabled = false,
  draftDestination = 'legacy',
  excludeKinds,
  itemKinds,
  locale,
  onApply,
  options: optionsOverride,
  target,
}: {
  disabled?: boolean | undefined
  draftDestination?: 'legacy' | 'changeset'
  excludeKinds?: readonly OrderSetItemKind[] | undefined
  itemKinds?: readonly OrderSetItemKind[] | undefined
  locale: WorkspaceLocale
  onApply: (draft: OrderSetDraft, options?: { reviewedKeys?: readonly string[] }) => OrderSetApplyResult | Promise<OrderSetApplyResult>
  options?: readonly OrderSetOption[] | undefined
  target: OrderSetTarget
}): OrderSetApplier {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const qc = useQueryClient()
  const sourceOptions = optionsOverride ?? orderSetSelectorOptions
  const options = sourceOptions.filter(o =>
    o.scopes.includes(target.scope)
    && (!itemKinds || o.itemKinds.some(k => itemKinds.includes(k)))
    && (!excludeKinds || !o.itemKinds.some(k => excludeKinds.includes(k))))
  const tid = target.scope === 'outpatient' ? target.caseId : target.admissionId
  const scopeKey = `${target.scope}:${tid}`
  const scopeKeyRef = useRef(scopeKey)
  scopeKeyRef.current = scopeKey
  const [dismissedToken, setDismissedToken] = useState<string | null>(null)

  const run = useMutation({
    mutationFn: async (v: { id: OrderSetTemplateId; key: string; reviewedKeys?: readonly string[] }) => {
      const b = await qc.fetchQuery({
        queryFn: ({ signal }) => getOrderSetDrafts(target, v.id, signal),
        queryKey: ['order-set-drafts', target.scope, tid, v.id],
        staleTime: 0,
      })
      if (scopeKeyRef.current !== v.key) return null
      const d = b.drafts.find(x => x.template.id === v.id) ?? b.drafts[0]
      return d ? { draft: d, key: v.key, outcome: await onApply(d, v.reviewedKeys ? { reviewedKeys: v.reviewedKeys } : undefined) } : null
    },
  })

  const { reset } = run
  useEffect(() => {
    reset()
    setDismissedToken(null)
  }, [reset, scopeKey])

  const busy = run.isPending && run.variables?.key === scopeKey
  const cur = run.data?.key === scopeKey ? run.data : null
  const err = run.variables?.key === scopeKey ? run.error : null
  const feedbackToken = `${scopeKey}:${run.submittedAt}`
  const isDismissed = dismissedToken === feedbackToken

  let feedback: OrderSetFeedback | null = null
  if (!isDismissed && (err !== null || cur !== null)) {
    const { addedCount: add, error: applyErr, extraNote, removedCount: rm = 0, reviewCount: rev } = cur?.outcome ?? { addedCount: 0, reviewCount: 0 }
    const alert = err
      ? `${t('组套预筛读取失败：', 'Failed to load order set screening: ')}${getWorkspaceErrorMessage(err, getWorkspaceMessages(locale))}`
      : applyErr
    const flagged = cur?.draft.items.filter(i => badgeFor(i.disposition, zh) !== undefined) ?? []
    const summary = cur && !applyErr
      ? [
          draftDestination === 'changeset'
            ? t(`已读取「${cur.draft.template.titleZh}」${add > 0 ? `：加入待签批 ${add} 项` : ''}`, `Read "${cur.draft.template.titleEn}"${add > 0 ? `: ${add} pending changes added` : ''}`)
            : t(`已套用「${cur.draft.template.titleZh}」：加入待开清单 ${add} 项`, `Applied "${cur.draft.template.titleEn}": added ${add} items`),
          rev > 0
            ? (draftDestination === 'changeset'
              ? t(`（待核实 ${rev} 项未加入待签批清单，核实后单独加入）`, ` (${rev} require verification before adding separately)`)
              : target.scope === 'outpatient'
                ? t(`（待核实 ${rev} 项未加入待签批清单，核实后手动加入）`, ` (${rev} require verification before manually adding to pending changes)`)
                : t(`（其中待核实 ${rev} 项默认未勾选，核实后再勾选开立）`, ` (${rev} require verification and start unselected)`))
            : '',
          cur.draft.counts.skipped > 0 ? t(` · 术前已在用默认跳过 ${cur.draft.counts.skipped} 项`, ` · ${cur.draft.counts.skipped} skipped (already active)`) : '',
          cur.draft.counts.excluded > 0 ? t(` · 已按禁忌剔除 ${cur.draft.counts.excluded} 项`, ` · ${cur.draft.counts.excluded} excluded`) : '',
          rm > 0 ? t(` · 已从待开清单移除受限项 ${rm} 项`, ` · removed ${rm} restricted items`) : '',
          extraNote ? ` · ${extraNote}` : '',
        ].join('')
      : undefined
    const templateId = cur?.draft.template.id ?? run.variables?.id ?? options[0]?.id
    if (templateId !== undefined && (alert !== undefined || summary !== undefined)) {
      feedback = { alert, flagged, summary, templateId }
    }
  }

  return {
    apply: (id, reviewedKeys) => {
      if (disabled || busy) return
      setDismissedToken(null)
      run.mutate(reviewedKeys ? { id, key: scopeKey, reviewedKeys } : { id, key: scopeKey })
    },
    busy,
    disabled,
    dismissFeedback: () => setDismissedToken(feedbackToken),
    draftDestination,
    feedback,
    hasOptions: options.length > 0,
    locale,
    options,
    pendingId: busy ? run.variables?.id : undefined,
    scopeKey,
    target,
  }
}

function OrderSetFlaggedList({
  applier,
  flagged,
  templateId,
}: {
  applier: OrderSetApplier
  flagged: readonly OrderSetDraftItem[]
  templateId: OrderSetTemplateId
}): React.JSX.Element | null {
  if (flagged.length === 0) return null
  const zh = applier.locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  return (
    <ul className="flex flex-col gap-1 text-muted-foreground">
      {flagged.map(i => {
        const [label, variant] = badgeFor(i.disposition, zh)!
        return (
          <li className="flex flex-wrap items-baseline gap-1.5" key={i.key}>
            <Badge variant={variant}>{label}</Badge>
            <span className="font-medium text-foreground">{i.titleZh}</span>
            <span>{i.reasons.map(r => r.messageZh).join(' ')}</span>
            {applier.draftDestination === 'changeset' && applier.target.scope === 'inpatient' && i.disposition === 'needs-review' ? (
              <Button
                data-agent-confirm
                disabled={applier.disabled || applier.busy}
                onClick={() => applier.apply(templateId, [i.key])}
                size="xs"
                type="button"
                variant="outline"
              >
                {t('核实后加入', 'Add after verification')}
              </Button>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}

/** 门诊页内表格底部快加区的一键组套胶囊：≤3 个模板直接展示胶囊，>3 个自动保留前 2 个并折叠余项至点即关轻弹层。 */
export function OrderSetQuickChips({
  applier,
}: {
  applier: OrderSetApplier
}): React.JSX.Element | null {
  const [openForScope, setOpenForScope] = useState<string | null>(null)
  if (!applier.hasOptions) return null
  const zh = applier.locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const locked = applier.disabled || applier.busy
  const moreOpen = !locked && openForScope === applier.scopeKey
  const inlineOptions = applier.options.length <= MAX_INLINE_ORDER_SET_CHIPS
    ? applier.options
    : applier.options.slice(0, MAX_INLINE_ORDER_SET_CHIPS - 1)
  const overflowOptions = applier.options.length <= MAX_INLINE_ORDER_SET_CHIPS
    ? []
    : applier.options.slice(MAX_INLINE_ORDER_SET_CHIPS - 1)

  return (
    <div className="inline-flex min-w-0 flex-wrap items-center gap-1.5" data-order-set-quick-strip="">
      <span className="shrink-0 text-xs font-medium text-muted-foreground">{t('组套：', 'Order sets:')}</span>
      {inlineOptions.map(option => {
        const label = zh ? option.titleZh : option.titleEn
        const isPending = applier.pendingId === option.id
        return (
          <Button
            agentResponsibility
            aria-label={t(`套用组套 ${option.titleZh}`, `Apply order set ${option.titleEn}`)}
            className="h-6 gap-1 rounded-full border border-info/35 bg-info/10 px-2.5 text-xs font-medium text-info hover:border-info/55 hover:bg-info/15 hover:text-info dark:hover:bg-info/20"
            disabled={locked}
            key={option.id}
            onClick={() => applier.apply(option.id)}
            size="xs"
            title={t(`一键预筛并套用「${option.titleZh}」`, `Screen and apply "${option.titleEn}"`)}
            type="button"
            variant="ghost"
          >
            {isPending
              ? <Loader2Icon aria-hidden="true" className="size-3 shrink-0 animate-spin" />
              : <LayersIcon aria-hidden="true" className="size-3 shrink-0" />}
            <span className="min-w-0 max-w-48 truncate">{label}</span>
          </Button>
        )
      })}
      {overflowOptions.length > 0 ? (
        <Popover
          onOpenChange={next => setOpenForScope(next ? applier.scopeKey : null)}
          open={moreOpen}
        >
          <PopoverTrigger
            render={
              <Button
                className="h-6 gap-1 rounded-full px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                disabled={locked}
                size="xs"
                type="button"
                variant="outline"
              />
            }
          >
            <span>{t(`更多组套 (${overflowOptions.length})`, `More (${overflowOptions.length})`)}</span>
            <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
          </PopoverTrigger>
          <PopoverContent align="start" className="w-64 p-1.5" sideOffset={6}>
            <div className="flex flex-col gap-0.5" data-order-set-overflow-menu="">
              {overflowOptions.map(option => {
                const label = zh ? option.titleZh : option.titleEn
                return (
                  <Button
                    agentResponsibility
                    aria-label={t(`套用组套 ${option.titleZh}`, `Apply order set ${option.titleEn}`)}
                    className="h-auto w-full justify-start gap-2 px-2 py-1.5 text-left text-xs font-normal"
                    disabled={locked}
                    key={option.id}
                    onClick={() => {
                      setOpenForScope(null)
                      applier.apply(option.id)
                    }}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    <LayersIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                    <span className="min-w-0 flex-1 break-words">{label}</span>
                  </Button>
                )
              })}
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  )
}

/** 门诊页内表格嵌底预筛回执条：未套用时不占位，套用后展示加入数与禁忌／待核实明细，支持一键关闭。 */
export function OrderSetFeedbackBanner({
  applier,
}: {
  applier: OrderSetApplier
}): React.JSX.Element | null {
  const feedback = applier.feedback
  if (feedback === null) return null
  const zh = applier.locale === 'zh-CN'
  const isError = feedback.alert !== undefined
  const dismissButton = (
    <Button
      aria-label={zh ? '关闭组套提示' : 'Dismiss order set notice'}
      className={cn(
        'shrink-0',
        isError ? 'text-destructive/80 hover:text-destructive' : 'text-muted-foreground hover:text-foreground',
      )}
      onClick={applier.dismissFeedback}
      size="icon-xs"
      type="button"
      variant="ghost"
    >
      <XIcon aria-hidden="true" className="size-3.5" />
    </Button>
  )

  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 border-t px-3 py-2 text-xs last:rounded-b-lg',
        isError ? 'border-destructive/30 bg-destructive/8 text-destructive' : 'border-border/70 bg-muted/20',
      )}
      data-order-set-feedback={isError ? 'error' : 'status'}
      role={isError ? 'alert' : 'status'}
    >
      <div className="flex items-start justify-between gap-2">
        <p className={cn('min-w-0 flex-1 break-words', !isError && 'font-medium text-foreground')}>
          {isError ? feedback.alert : feedback.summary}
        </p>
        {dismissButton}
      </div>
      {isError ? null : (
        <OrderSetFlaggedList
          applier={applier}
          flagged={feedback.flagged}
          templateId={feedback.templateId}
        />
      )}
    </div>
  )
}

export function OrderSetSelectorBar({
  className,
  disabled = false,
  draftDestination = 'legacy',
  excludeKinds,
  itemKinds,
  locale,
  onApply,
  target,
}: {
  /** 选择条容器的附加样式，供父级横排换行时使用。 */
  className?: string | undefined
  disabled?: boolean | undefined
  draftDestination?: 'legacy' | 'changeset'
  excludeKinds?: readonly OrderSetItemKind[] | undefined
  itemKinds?: readonly OrderSetItemKind[] | undefined
  locale: WorkspaceLocale
  onApply: (draft: OrderSetDraft, options?: { reviewedKeys?: readonly string[] }) => OrderSetApplyResult | Promise<OrderSetApplyResult>
  target: OrderSetTarget
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const id = useId()
  const applier = useOrderSetApplier({ disabled, draftDestination, excludeKinds, itemKinds, locale, onApply, target })
  const [picked, setPicked] = useState<OrderSetTemplateId | undefined>(applier.options[0]?.id)
  const active = picked && applier.options.some(o => o.id === picked) ? picked : applier.options[0]?.id

  if (!applier.hasOptions || !active) return null

  const { busy, feedback, scopeKey } = applier

  return (
    <div key={scopeKey} className={cn('flex min-w-0 flex-col gap-2 rounded-md border bg-muted/30 p-3', className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">{t('专病组套', 'Specialty order set')}</span>
        <div className="min-w-40 flex-1 max-w-xs">
          <WorkspaceSelect
            ariaLabel={t('专病组套', 'Specialty order set')}
            disabled={disabled || busy}
            id={id}
            items={applier.options.map(o => ({ label: zh ? o.titleZh : o.titleEn, value: o.id }))}
            onValueChange={v => { const m = applier.options.find(o => o.id === v); if (m) setPicked(m.id) }}
            value={active}
          />
        </div>
        <Button agentResponsibility disabled={disabled || busy} onClick={() => applier.apply(active)} size="sm" type="button" variant="outline">
          {busy ? t('正在预筛…', 'Screening…') : t('套用专病组套', 'Apply order set')}
        </Button>
      </div>
      {feedback?.alert ? <Alert variant="destructive"><AlertDescription>{feedback.alert}</AlertDescription></Alert> : null}
      {feedback?.summary ? (
        <div className="flex flex-col gap-1.5 text-xs" role="status">
          <p className="font-medium">{feedback.summary}</p>
          <OrderSetFlaggedList
            applier={applier}
            flagged={feedback.flagged}
            templateId={feedback.templateId}
          />
        </div>
      ) : null}
    </div>
  )
}

/** 套用组套后按所选组套读取 order-draft-select 提示卡；只取挂靠到药品行的 order-set-risk 卡，含已不采纳的以便留痕显示。 */
export function useOrderSetRisks(target: OrderSetTarget, scope: unknown) {
  const [templateId, setTemplateId] = useState<string>()
  const packTarget: DiseasePackTarget = target.scope === 'outpatient'
    ? { caseId: target.caseId, kind: 'outpatient' }
    : { admissionId: target.admissionId, kind: 'inpatient' }
  const prompts = useClinicalPrompts(
    packTarget,
    scope,
    { includeDismissed: true, selectedTemplateId: templateId, timing: 'order-draft-select' },
    { enabled: templateId !== undefined },
  )
  const dismiss = useDismissClinicalPrompt(packTarget, scope)
  const cards = prompts.data?.cards.filter(card => card.category === 'order-set-risk') ?? []
  return { cardsFor: (catalogItemId: string) => cards.filter(card => card.attachTargets?.catalogItemIds.includes(catalogItemId)), dismiss, setTemplateId }
}
export type OrderSetRisks = ReturnType<typeof useOrderSetRisks>

function OrderSetRiskNote({ card, locale, risks }: { card: ClinicalPromptCard; locale: WorkspaceLocale; risks: OrderSetRisks }) {
  const zh = locale === 'zh-CN'
  const { dismiss } = risks
  if (card.dismissal) {
    return <PackDismissedLine data-order-set-risk="dismissed" label={card.summary} locale={locale} note={card.dismissal.note} />
  }
  return <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs" data-order-set-risk="">
    <PackSourceTag titleZh={card.source.label} />
    <span className="min-w-0 flex-1 break-words">{card.detail}</span>
    <PackDismissPopover
      dismiss={dismiss}
      locale={locale}
      target={{ cardId: card.cardId, packId: card.packId ?? null }}
      timing="order-draft-select"
      triggerAriaLabel={zh ? '不采纳' : 'Dismiss'}
      triggerLabel={zh ? '不采纳' : 'Dismiss'}
    />
  </div>
}

/** 挂在药品行下方；没有挂靠到该目录项的风险卡时不渲染。 */
export function OrderSetRiskNotes({ catalogItemId, locale, risks }: { catalogItemId: string; locale: WorkspaceLocale; risks: OrderSetRisks }) {
  return <>{risks.cardsFor(catalogItemId).map(card => <OrderSetRiskNote card={card} key={card.cardId} locale={locale} risks={risks} />)}</>
}
