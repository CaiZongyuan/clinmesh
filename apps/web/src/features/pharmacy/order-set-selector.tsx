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
import { cn } from '@clinmesh/ui/lib/utils'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ClinicalPromptCard } from '@clinmesh/contracts/clinical-prompt-cards'
import { useId, useState } from 'react'
import { getOrderSetDrafts, type DiseasePackTarget } from '../../shell/api-client.ts'
import { PackDismissedLine, PackDismissForm, PackSourceTag, useClinicalPrompts, useDismissClinicalPrompt } from '../cds/index.ts'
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

export function orderSetExcludedIds(draft: OrderSetDraft, kind: OrderSetItemKind): Set<string> {
  return new Set(draft.items.flatMap(i => i.kind === kind && i.disposition === 'excluded' && i.matchedCatalogId !== null ? [i.matchedCatalogId] : []))
}

function badgeFor(d: OrderSetDraftItem['disposition'], zh: boolean): [string, 'outline' | 'secondary' | 'warning'] | undefined {
  if (d === 'excluded') return [zh ? '已按禁忌剔除' : 'Excluded', 'warning']
  if (d === 'skipped') return [zh ? '术前已在用 · 默认跳过' : 'Already active · skipped', 'secondary']
  if (d === 'needs-review') return [zh ? '待核实' : 'Needs verification', 'warning']
  return d === 'unavailable' ? [zh ? '暂不可开立' : 'Unavailable', 'outline'] : undefined
}

export function OrderSetSelectorBar({
  className,
  collapsible = false,
  disabled = false,
  draftDestination = 'legacy',
  excludeKinds,
  itemKinds,
  locale,
  onApply,
  target,
}: {
  /** 展开后选择条容器的附加样式，供父级横排换行时使用。 */
  className?: string | undefined
  /** 先收成「套用组套」按钮，点击后才展开选择条。 */
  collapsible?: boolean | undefined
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
  const qc = useQueryClient()
  const list = orderSetSelectorOptions.filter(o =>
    o.scopes.includes(target.scope)
    && (!itemKinds || o.itemKinds.some(k => itemKinds.includes(k)))
    && (!excludeKinds || !o.itemKinds.some(k => excludeKinds.includes(k))))
  const [picked, setPicked] = useState<OrderSetTemplateId | undefined>(list[0]?.id)
  const [open, setOpen] = useState(!collapsible)
  const active = picked && list.some(o => o.id === picked) ? picked : list[0]?.id
  const tid = target.scope === 'outpatient' ? target.caseId : target.admissionId
  const key = `${target.scope}:${tid}`

  const run = useMutation({
    mutationFn: async (v: { id: OrderSetTemplateId; key: string; reviewedKeys?: readonly string[] }) => {
      const b = await qc.fetchQuery({
        queryFn: ({ signal }) => getOrderSetDrafts(target, v.id, signal),
        queryKey: ['order-set-drafts', target.scope, tid, v.id],
        staleTime: 0,
      })
      const d = b.drafts.find(x => x.template.id === v.id) ?? b.drafts[0]
      return d ? { draft: d, key: v.key, outcome: await onApply(d, v.reviewedKeys ? { reviewedKeys: v.reviewedKeys } : undefined) } : null
    },
  })

  if (!list.length || !active) return null
  if (!open) {
    return <Button disabled={disabled} onClick={() => setOpen(true)} size="sm" type="button" variant="outline">{t('套用组套', 'Order sets')}</Button>
  }

  const busy = run.isPending
  const cur = run.data?.key === key ? run.data : null
  const { addedCount: add, error: applyErr, extraNote, removedCount: rm = 0, reviewCount: rev } = cur?.outcome ?? { addedCount: 0, reviewCount: 0 }
  const err = run.variables?.key === key ? run.error : null
  const alert = err ? `${t('组套预筛读取失败：', 'Failed to load order set screening: ')}${getWorkspaceErrorMessage(err, getWorkspaceMessages(locale))}` : applyErr
  const flagged = cur?.draft.items.filter(i => badgeFor(i.disposition, zh) !== undefined) ?? []

  return (
    <div key={key} className={cn('flex min-w-0 flex-col gap-2 rounded-md border bg-muted/30 p-3', className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">{t('专病组套', 'Specialty order set')}</span>
        <div className="min-w-40 flex-1 max-w-xs">
          <WorkspaceSelect
            ariaLabel={t('专病组套', 'Specialty order set')}
            disabled={disabled || busy}
            id={id}
            items={list.map(o => ({ label: zh ? o.titleZh : o.titleEn, value: o.id }))}
            onValueChange={v => { const m = list.find(o => o.id === v); if (m) setPicked(m.id) }}
            value={active}
          />
        </div>
        <Button agentResponsibility disabled={disabled || busy} onClick={() => { if (!disabled && !busy) run.mutate({ id: active, key }) }} size="sm" type="button" variant="outline">
          {busy ? t('正在预筛…', 'Screening…') : t('套用专病组套', 'Apply order set')}
        </Button>
        {collapsible ? <Button disabled={busy} onClick={() => setOpen(false)} size="sm" type="button" variant="ghost">{t('收起', 'Collapse')}</Button> : null}
      </div>
      {alert ? <Alert variant="destructive"><AlertDescription>{alert}</AlertDescription></Alert> : null}
      {cur && !applyErr ? (
        <div className="flex flex-col gap-1.5 text-xs" role="status">
          <p className="font-medium">
            {draftDestination === 'changeset' ? t(`已读取「${cur.draft.template.titleZh}」${add > 0 ? `：加入待签批 ${add} 项` : ''}`, `Read "${cur.draft.template.titleEn}"${add > 0 ? `: ${add} pending changes added` : ''}`) : t(`已套用「${cur.draft.template.titleZh}」：加入待开清单 ${add} 项`, `Applied "${cur.draft.template.titleEn}": added ${add} items`)}
            {rev > 0 ? (draftDestination === 'changeset'
              ? t(`（待核实 ${rev} 项未加入待签批清单，核实后单独加入）`, ` (${rev} require verification before adding separately)`)
              : target.scope === 'outpatient' ? t(`（待核实 ${rev} 项未加入待签批清单，核实后手动加入）`, ` (${rev} require verification before manually adding to pending changes)`)
              : t(`（其中待核实 ${rev} 项默认未勾选，核实后再勾选开立）`, ` (${rev} require verification and start unselected)`)) : ''}
            {cur.draft.counts.skipped > 0 ? t(` · 术前已在用默认跳过 ${cur.draft.counts.skipped} 项`, ` · ${cur.draft.counts.skipped} skipped (already active)`) : ''}
            {cur.draft.counts.excluded > 0 ? t(` · 已按禁忌剔除 ${cur.draft.counts.excluded} 项`, ` · ${cur.draft.counts.excluded} excluded`) : ''}
            {rm > 0 ? t(` · 已从待开清单移除受限项 ${rm} 项`, ` · removed ${rm} restricted items`) : ''}
            {extraNote ? ` · ${extraNote}` : ''}
          </p>
          {flagged.length > 0 ? (
            <ul className="flex flex-col gap-1 text-muted-foreground">
              {flagged.map(i => {
                const [label, variant] = badgeFor(i.disposition, zh)!
                return (
                  <li className="flex flex-wrap items-baseline gap-1.5" key={i.key}>
                    <Badge variant={variant}>{label}</Badge>
                    <span className="font-medium text-foreground">{i.titleZh}</span>
                    <span>{i.reasons.map(r => r.messageZh).join(' ')}</span>
                    {draftDestination === 'changeset' && target.scope === 'inpatient' && i.disposition === 'needs-review' ? <Button data-agent-confirm variant="outline" size="xs" disabled={disabled || busy} onClick={() => run.mutate({ id: active, key, reviewedKeys: [i.key] })}>{t('核实后加入', 'Add after verification')}</Button> : null}
                  </li>
                )
              })}
            </ul>
          ) : null}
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
  const [open, setOpen] = useState(false)
  const { dismiss } = risks
  if (card.dismissal) {
    return <PackDismissedLine data-order-set-risk="dismissed" label={card.summary} locale={locale} note={card.dismissal.note} />
  }
  return <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs" data-order-set-risk="">
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
      <PackSourceTag titleZh={card.source.label} />
      <span className="min-w-0 flex-1 break-words">{card.detail}</span>
      {open ? null : <Button aria-expanded={open} onClick={() => setOpen(true)} size="sm" type="button" variant="ghost">{zh ? '不采纳' : 'Dismiss'}</Button>}
    </div>
    {open ? <PackDismissForm dismiss={dismiss} locale={locale} onCancel={() => setOpen(false)} target={{ cardId: card.cardId, packId: card.packId ?? null }} timing="order-draft-select" /> : null}
  </div>
}

/** 挂在药品行下方；没有挂靠到该目录项的风险卡时不渲染。 */
export function OrderSetRiskNotes({ catalogItemId, locale, risks }: { catalogItemId: string; locale: WorkspaceLocale; risks: OrderSetRisks }) {
  return <>{risks.cardsFor(catalogItemId).map(card => <OrderSetRiskNote card={card} key={card.cardId} locale={locale} risks={risks} />)}</>
}
