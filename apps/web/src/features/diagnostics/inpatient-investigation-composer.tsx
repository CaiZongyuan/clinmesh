import { useState } from 'react'
import type { z } from 'zod'
import type { InpatientLaboratoryCategory } from '@clinmesh/contracts/his'
import type { inpatientInvestigationCatalogSchema } from '@clinmesh/contracts/inpatient-investigations'
import type { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { Input } from '@clinmesh/ui/components/input'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { OrderCatalogCandidate, OrderComposerFooter, OrderComposerLayout, OrderComposerSearch } from '../../shell/order-composer-layout.tsx'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatFen } from '../../shell/workspace-format.ts'
import { applyInpatientOrderSet, InpatientDraftFields, inpatientGroupEdit, useInpatientChangeset } from '../clinical-proposal/index.ts'
import { indicationLabel } from '../../shell/laboratory-indication.ts'
import { OrderSetSelectorBar } from '../pharmacy/index.ts'

type CatalogItem = z.infer<typeof inpatientInvestigationCatalogSchema>['items'][number]
type Surgery = z.infer<typeof inpatientSurgerySchema>['executions'][number]
type LabCategory = 'panel' | InpatientLaboratoryCategory | 'all'

function nonOverlapping(items: readonly CatalogItem[], covered: readonly CatalogItem[]): CatalogItem[] {
  const assays = (item: CatalogItem) => item.assayKeys?.length ? item.assayKeys : [item.id]
  const used = new Set(covered.flatMap(item => [item.id, ...assays(item)])), accepted = new Set<string>()
  for (const item of [...items].sort((left, right) => Number(right.isPanel === true) - Number(left.isPanel === true) || assays(right).length - assays(left).length)) {
    if (used.has(item.id) || assays(item).some(id => used.has(id))) continue
    accepted.add(item.id); used.add(item.id); assays(item).forEach(id => used.add(id))
  }
  return items.filter(item => accepted.has(item.id))
}

export function InpatientInvestigationComposer({ open, onOpenChange, items, surgeries = [], locale, disabled, loading, error, onReload: onReloadCatalog, admissionId, defaultSurgeryExecutionId }: {
  open: boolean; onOpenChange(open: boolean): void; items: readonly CatalogItem[]; surgeries?: readonly Surgery[]; locale: WorkspaceLocale
  disabled: boolean; loading: boolean; error?: string | undefined; onReload(): void
  admissionId: string; defaultSurgeryExecutionId?: string | undefined
}) {
  const controller = useInpatientChangeset(), [query, setQuery] = useState(''), [kind, setKind] = useState<'laboratory' | 'examination' | 'imaging'>('laboratory')
  const [page, setPage] = useState(0), [category, setCategory] = useState<LabCategory | null>(null), [notice, setNotice] = useState(''), [unavailableOpen, setUnavailableOpen] = useState(false)
  const t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const groups = controller?.changeset?.groups.filter(group => group.groupKind === 'inpatient-order' && group.orderAction === 'investigation-issue' && group.status === 'draft' && (!defaultSurgeryExecutionId || group.payload.surgeryExecutionId === defaultSurgeryExecutionId)) ?? []
  const labs = items.filter(item => item.kind === 'laboratory'), hasPanels = labs.some(item => item.isPanel)
  const effectiveCategory = query.trim() ? 'all' : category ?? (labs.length > 10 && hasPanels ? 'panel' : 'all')
  const matches = items.filter(item => item.kind === kind && (query.trim() ? `${item.display} ${item.id} ${item.specimen ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()) : true)
    && (kind !== 'laboratory' || effectiveCategory === 'all' || (effectiveCategory === 'panel' ? item.isPanel : item.laboratoryCategory === effectiveCategory)))
  const available = matches.filter(item => item.available), unavailable = matches.filter(item => !item.available), pages = Math.max(1, Math.ceil(available.length / 10)), currentPage = Math.min(page, pages - 1)
  const covered = items.filter(item => groups.some(group => group.payload.investigationKind === item.kind && (group.payload.catalogItemId === item.id || group.payload.serviceId === item.id)))
  const addable = nonOverlapping(available, covered)
  const locked = disabled || loading || error !== undefined || !controller || controller.changeset?.status === 'executing' || controller.signMutation.isPending || controller.recoverMutation.isPending || controller.hasPendingEditFailure || controller.editMutation.isPending || controller.changesetQuery.isPending || controller.changesetQuery.isError
  const add = async (selected: readonly CatalogItem[]) => {
    if (locked || !controller || !selected.length) return
    try {
      for (let index = 0; index < selected.length; index += 16) {
        await controller.enqueueEdit(selected.slice(index, index + 16).map(item => inpatientGroupEdit({ groupId: crypto.randomUUID(), groupKind: 'inpatient-order', orderAction: 'investigation-issue' }, {
          investigationKind: item.kind, catalogVersion: item.version, ...(defaultSurgeryExecutionId && surgeries.some(surgery => surgery.id === defaultSurgeryExecutionId) ? { surgeryExecutionId: defaultSurgeryExecutionId } : {}), ...(item.kind === 'laboratory' ? { catalogItemId: item.id, indicationCode: item.indicationCodes.length === 1 ? item.indicationCodes[0] : item.indicationCodes.includes('clinical-evaluation') ? 'clinical-evaluation' : undefined } : { serviceId: item.id }),
        })))
      }
      setNotice('')
    } catch (error) { setNotice(error instanceof Error ? error.message : String(error)) }
  }
  if (!open) return null
  const categories: { value: LabCategory; label: string }[] = [
    ...(hasPanels ? [{ value: 'panel' as const, label: t('常用组合', 'Panels') }] : []),
    { value: 'hematology-coagulation', label: t('血细胞/凝血', 'Hematology & coagulation') }, { value: 'biochemistry', label: t('生化/肝肾电解质', 'Biochemistry') },
    { value: 'cardiac-metabolic', label: t('心脏/代谢', 'Cardiac & metabolic') }, { value: 'urinalysis-infection', label: t('尿液/感染', 'Urinalysis & infection') },
    { value: 'endocrine-tumor', label: t('内分泌/肿瘤', 'Endocrine & tumor') }, { value: 'preop-routine', label: t('术前常规单项', 'Preoperative routine') }, { value: 'all', label: t('全部', 'All') },
  ]
  return <Dialog open={open} pending={controller?.editMutation.isPending ?? false} onOpenChange={onOpenChange}><DialogContent className="flex h-[min(760px,calc(100svh-2.5rem))] flex-col sm:max-w-5xl">
    <DialogHeader><DialogTitle>{t('开立住院检查', 'Order inpatient investigation')}</DialogTitle></DialogHeader>
    <Button variant="outline" size="sm" disabled={loading} onClick={onReloadCatalog}>{t('刷新目录', 'Refresh catalog')}</Button>
    <ToggleGroup aria-label={t('检查类别', 'Investigation category')} value={[kind]} onValueChange={values => { const next = values[0]; if (next === 'laboratory' || next === 'examination' || next === 'imaging') { setKind(next); setPage(0); setQuery('') } }}>
      <ToggleGroupItem value="laboratory">{t('检验', 'Laboratory')}</ToggleGroupItem><ToggleGroupItem value="examination">{t('功能检查', 'Functional examination')}</ToggleGroupItem><ToggleGroupItem value="imaging">{t('检查', 'Imaging')}</ToggleGroupItem>
    </ToggleGroup>
    <OrderComposerLayout locale={locale} catalog={<div className="flex min-h-0 flex-1 flex-col">
      <OrderComposerSearch><Input aria-label={t('搜索检查检验目录', 'Search investigations')} value={query} onChange={event => { setQuery(event.currentTarget.value); setPage(0) }} />
        {kind === 'laboratory' && labs.length > 10 ? <ToggleGroup aria-label={t('检验分类', 'Laboratory category')} value={[effectiveCategory]} onValueChange={values => { const next = categories.find(item => item.value === values[0]); if (next) { setCategory(next.value); setPage(0) } }}>{categories.map(item => <ToggleGroupItem key={item.value} value={item.value}>{item.label}</ToggleGroupItem>)}</ToggleGroup> : null}
        {kind === 'laboratory' && addable.length > 0 ? <Button agentResponsibility variant="outline" size="sm" disabled={locked} onClick={() => { void add(addable) }}>{t(`加入本类可开项目（${addable.length}）`, `Add category items (${addable.length})`)}</Button> : null}
      </OrderComposerSearch>
      <ul className="min-h-0 flex-1 overflow-y-auto">{available.slice(currentPage * 10, (currentPage + 1) * 10).map(item => <li key={item.id}><OrderCatalogCandidate agentResponsibility label={t(`选择${item.display}`, `Select ${item.display}`)} selected={covered.includes(item)} disabled={locked || covered.includes(item)} onSelect={() => { void add([item]) }}>
        <strong>{item.display}</strong>{item.isPanel ? <Badge variant="outline">{t(`组合 · ${item.memberCount ?? item.assayKeys?.length ?? 1} 项`, 'Panel')}</Badge> : null}
        <span>{item.priceFen === undefined ? '' : formatFen(item.priceFen, locale)}</span>{item.specimenContainer ? <span>{locale === 'zh-CN' ? item.specimenContainer.containerNameZh : item.specimenContainer.containerNameEn}</span> : item.specimen ? <span>{item.specimen}</span> : null}
      </OrderCatalogCandidate></li>)}</ul>
      {!loading && available.length === 0 ? <p className="p-3 text-sm text-muted-foreground">{t('没有匹配的可开立项目', 'No matching orderable items')}</p> : null}
      {unavailable.length > 0 ? <><Button aria-haspopup="dialog" variant="ghost" onClick={() => setUnavailableOpen(value => !value)}>{t(`另有 ${unavailable.length} 项暂不能开立`, `${unavailable.length} unavailable items`)}</Button>{unavailableOpen ? unavailable.map(item => <p key={item.id}>{item.display} · {t(item.unavailableReason === 'unpriced' ? '未声明住院价格' : '本院尚未开展', 'Not currently orderable')}</p>) : null}</> : null}
      {pages > 1 ? <div className="flex justify-between"><Button disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t('上一页', 'Previous')}</Button><span>{currentPage + 1}/{pages}</span><Button disabled={currentPage + 1 === pages} onClick={() => setPage(currentPage + 1)}>{t('下一页', 'Next')}</Button></div> : null}
    </div>}><div className="flex flex-col gap-3"><OrderSetSelectorBar draftDestination="changeset" disabled={locked} excludeKinds={['medication']} itemKinds={['laboratory', 'examination']} locale={locale} target={{ scope: 'inpatient', admissionId, ...(defaultSurgeryExecutionId ? { surgeryExecutionId: defaultSurgeryExecutionId } : {}) }} onApply={async (draft, options) => controller ? applyInpatientOrderSet(controller, draft, { surgeryExecutionId: defaultSurgeryExecutionId, reviewedKeys: options?.reviewedKeys }) : { addedCount: 0, reviewCount: 0 }} />
      <InpatientInvestigationDrafts items={items} surgeries={surgeries} locale={locale} disabled={disabled} surgeryExecutionId={defaultSurgeryExecutionId} /></div></OrderComposerLayout>
    {notice || error ? <Alert variant="destructive"><AlertDescription>{notice || error}<Button onClick={onReloadCatalog}>{t('重试加载', 'Retry loading')}</Button></AlertDescription></Alert> : null}
    <OrderComposerFooter><DialogClose render={<Button variant="outline" />}>{t('完成选择', 'Done')}</DialogClose></OrderComposerFooter>
  </DialogContent></Dialog>
}

export function InpatientInvestigationDrafts({ items, surgeries, locale, disabled, surgeryExecutionId }: { items: readonly CatalogItem[]; surgeries: readonly Surgery[]; locale: WorkspaceLocale; disabled: boolean; surgeryExecutionId?: string | undefined }) {
  const controller = useInpatientChangeset(), t = (cn: string, en: string) => locale === 'zh-CN' ? cn : en
  const groups = controller?.changeset?.groups.filter(group => group.groupKind === 'inpatient-order' && group.orderAction === 'investigation-issue' && group.status === 'draft' && (!surgeryExecutionId || group.payload.surgeryExecutionId === surgeryExecutionId)) ?? []
  if (!groups.length) return null
  return <section aria-label={t('待签批住院检查', 'Pending inpatient investigations')} className="flex flex-col gap-3">{groups.map(group => {
    const kind = group.payload.investigationKind ?? group.agentDrafts.find(draft => draft.fieldPath === 'inpatientOrder.investigationKind')?.value
    const itemId = group.payload.catalogItemId ?? group.payload.serviceId ?? group.agentDrafts.findLast(draft => draft.fieldPath === 'inpatientOrder.catalogItemId' || draft.fieldPath === 'inpatientOrder.serviceId')?.value
    const item = items.find(item => item.id === itemId)
    return <section key={group.groupId} aria-label={t(`待签批：${item?.display ?? '检查医嘱'}`, `Pending: ${item?.display ?? 'investigation'}`)} data-changeset-group-id={group.groupId} data-changeset-row-mode={group.agentDrafts.length && !Object.keys(group.payload).length ? 'agent' : 'adopted'} className={`rounded-md border p-3${group.agentDrafts.length && !Object.keys(group.payload).length ? ' border-l-2 border-l-info bg-info/8' : ''}`}><h4 className="text-sm font-medium">{item?.display ?? t('检查医嘱', 'Investigation order')}</h4>
      {item?.specimenContainer ? <p className="text-xs text-muted-foreground">{locale === 'zh-CN' ? `${item.specimenContainer.containerNameZh} · ${item.specimenContainer.specimenCategoryZh}` : `${item.specimenContainer.containerNameEn} · ${item.specimenContainer.specimenCategoryEn}`}</p> : item?.specimen ? <p className="text-xs text-muted-foreground">{item.specimen}</p> : null}
      <InpatientDraftFields group={group} locale={locale} disabled={disabled} fields={[
        ...(kind === 'laboratory' ? [{ key: 'indicationCode', label: getWorkspaceMessages(locale).laboratoryIndication, options: item?.indicationCodes.map(code => ({ value: code, label: indicationLabel(code, getWorkspaceMessages(locale)) })) }] : [{ key: 'indication', label: t('检查指征', 'Clinical indication') }]),
        ...(surgeries.length ? [{ key: 'surgeryExecutionId', label: t('术后复查关联手术', 'Postoperative procedure'), options: [{ value: '', label: t('不关联', 'None') }, ...surgeries.map(surgery => ({ value: surgery.id, label: surgery.actualProcedure.coding.display }))] }] : []),
      ]} />
    </section>
  })}</section>
}
