import { formatMedicationFrequency, formatMedicationRoute } from '@clinmesh/core/medication-safety'
import type { ClinicalCatalog, DoctorCaseDetail, DoctorCompletedCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@clinmesh/ui/components/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { ChevronDownIcon } from 'lucide-react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { resolveMedicationDisplayMeta } from './catalog-picker-dialogs.tsx'

export type PrescriptionHistoryRecord = NonNullable<
  NonNullable<DoctorCaseDetail['medicationConclusion']>['prescription']
>

export type NoMedicationHistoryRecord = NonNullable<
  NonNullable<DoctorCaseDetail['medicationConclusion']>['noMedication']
>

type UnifiedHistoryEntry =
  | {
      authoredAt: string
      isCurrent: boolean
      key: string
      kind: 'prescription'
      record: PrescriptionHistoryRecord
      sequenceNumber: number
      sortTimestamp: number
    }
  | {
      authoredAt: string
      isCurrent: boolean
      key: string
      kind: 'no-medication'
      record: NoMedicationHistoryRecord
      sequenceNumber: number
      sortTimestamp: number
    }

function parseSortableTime(value: string): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function summarizePrescriptionItems(
  items: PrescriptionHistoryRecord['items'],
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  const previewNames = items.slice(0, 3).map(item => item.display)
  if (items.length > 3) {
    return zh
      ? `${previewNames.join('、')} 等 ${items.length} 项`
      : `${previewNames.join(', ')} (+${items.length - 3} more)`
  }
  return previewNames.join(zh ? '、' : ', ')
}

export function PrescriptionHistory({
  activeNoMedicationId,
  activePrescriptionId,
  catalogById,
  className,
  headingId = 'prescription-history-heading',
  locale,
  noMedications = [],
  prescriptions,
  showResourceIds = false,
  showWithdrawalRefundNote = false,
  withTopBorder = true,
}: {
  activeNoMedicationId?: string | undefined
  activePrescriptionId?: string | undefined
  catalogById: ReadonlyMap<string, ClinicalCatalog['medications'][number]>
  className?: string | undefined
  headingId?: string | undefined
  locale: WorkspaceLocale
  noMedications?: readonly NoMedicationHistoryRecord[] | undefined
  prescriptions: readonly PrescriptionHistoryRecord[]
  showResourceIds?: boolean | undefined
  showWithdrawalRefundNote?: boolean | undefined
  withTopBorder?: boolean | undefined
}): React.JSX.Element | null {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'

  const numberedPrescriptions = [...prescriptions]
    .toSorted((left, right) => {
      const delta = parseSortableTime(left.authoredAt) - parseSortableTime(right.authoredAt)
      return delta !== 0 ? delta : left.id.localeCompare(right.id)
    })
    .map((record, index): UnifiedHistoryEntry => ({
      authoredAt: record.authoredAt,
      isCurrent: activePrescriptionId !== undefined && record.id === activePrescriptionId && record.status !== 'withdrawn',
      key: `prescription:${record.id}`,
      kind: 'prescription',
      record,
      sequenceNumber: index + 1,
      sortTimestamp: parseSortableTime(record.authoredAt),
    }))

  const numberedNoMedications = [...noMedications]
    .toSorted((left, right) => {
      const delta = parseSortableTime(left.authoredAt) - parseSortableTime(right.authoredAt)
      return delta !== 0 ? delta : left.id.localeCompare(right.id)
    })
    .map((record, index): UnifiedHistoryEntry => ({
      authoredAt: record.authoredAt,
      isCurrent: activeNoMedicationId !== undefined && record.id === activeNoMedicationId && record.withdrawal === undefined,
      key: `no-medication:${record.id}`,
      kind: 'no-medication',
      record,
      sequenceNumber: index + 1,
      sortTimestamp: parseSortableTime(record.authoredAt),
    }))

  const entries = [...numberedPrescriptions, ...numberedNoMedications].toSorted((left, right) => {
    if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1
    const delta = right.sortTimestamp - left.sortTimestamp
    if (delta !== 0) return delta
    return right.sequenceNumber - left.sequenceNumber
  })

  if (entries.length === 0) return null

  return (
    <section
      aria-labelledby={headingId}
      className={cn('flex min-w-0 flex-col gap-3', withTopBorder && 'border-t pt-4', className)}
    >
      <h4 className="text-sm font-semibold" id={headingId}>
        {messages.prescriptionHistory}
      </h4>
      <ol className="flex min-w-0 flex-col gap-2.5">
        {entries.map(entry => {
          if (entry.kind === 'no-medication') {
            const { isCurrent, record, sequenceNumber } = entry
            const isWithdrawn = record.withdrawal !== undefined
            return (
              <li className="min-w-0" key={entry.key}>
                <details className="group rounded-md border bg-card">
                  <summary className="flex cursor-pointer list-none items-start gap-3 rounded-md p-3 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                    <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <span className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">
                          {numberedNoMedications.length > 1
                            ? (zh ? `第 ${sequenceNumber} 次无需用药` : `No medication #${sequenceNumber}`)
                            : (zh ? '无需用药结论' : 'No medication')}
                        </Badge>
                        {isCurrent
                          ? <Badge variant="secondary">{zh ? '当前生效' : 'Current'}</Badge>
                          : isWithdrawn
                            ? <Badge variant="outline">{messages.prescriptionStatus_withdrawn}</Badge>
                            : null}
                        <time className="text-xs text-muted-foreground tabular-nums" dateTime={record.authoredAt}>
                          {messages.authoredAt} {formatClinicalDateTime(record.authoredAt, locale)}
                        </time>
                        {record.withdrawal === undefined ? null : (
                          <time className="text-xs text-muted-foreground tabular-nums" dateTime={record.withdrawal.withdrawnAt}>
                            {zh ? '撤回于' : 'Withdrawn'} {formatClinicalDateTime(record.withdrawal.withdrawnAt, locale)}
                          </time>
                        )}
                      </span>
                      <span className="line-clamp-2 break-words text-xs text-muted-foreground">
                        {isWithdrawn
                          ? (zh
                              ? '已撤回无需用药结论，原记录留痕保留；可重新开具处方或再次确认无需用药。'
                              : 'No-medication conclusion withdrawn and retained for audit; prescribing or re-confirming is unlocked.')
                          : (zh
                              ? '本诊次已显式确认无需开具药品处方。'
                              : 'Confirmed no medication prescription required for this encounter.')}
                      </span>
                    </span>
                    <ChevronDownIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 group-open:rotate-180" />
                  </summary>
                  <div className="flex min-w-0 flex-col gap-2 border-t bg-muted/40 p-3 text-xs text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-medium text-foreground">
                        {isWithdrawn ? messages.noMedicationWithdrawn : messages.noMedicationMode}
                      </span>
                      <span className="tabular-nums">
                        {messages.authoredAt} {formatClinicalDateTime(record.authoredAt, locale)}
                      </span>
                      {record.withdrawal === undefined ? null : (
                        <span className="tabular-nums">
                          {zh ? '撤回于' : 'Withdrawn'} {formatClinicalDateTime(record.withdrawal.withdrawnAt, locale)}
                        </span>
                      )}
                      {showResourceIds ? (
                        <span className="font-mono text-[11px]">NoMedicationConclusion/{record.id}</span>
                      ) : null}
                    </div>
                  </div>
                </details>
              </li>
            )
          }

          const { isCurrent, record, sequenceNumber } = entry
          const isWithdrawn = record.status === 'withdrawn'
          const itemSummary = summarizePrescriptionItems(record.items, locale)

          return (
            <li className="min-w-0" key={entry.key}>
              <details className="group rounded-md border bg-card">
                <summary className="flex cursor-pointer list-none items-start gap-3 rounded-md p-3 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                  <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <span className="flex flex-wrap items-center gap-2">
                      <Badge variant="outline">
                        {zh ? `第 ${sequenceNumber} 次开方` : `Prescription #${sequenceNumber}`}
                      </Badge>
                      {isCurrent
                        ? <Badge variant="secondary">{zh ? '当前生效' : 'Current'}</Badge>
                        : isWithdrawn
                          ? <Badge variant="outline">{messages.prescriptionStatus_withdrawn}</Badge>
                          : null}
                      <time className="text-xs text-muted-foreground tabular-nums" dateTime={record.authoredAt}>
                        {zh ? '开具于' : 'Issued'} {formatClinicalDateTime(record.authoredAt, locale)}
                      </time>
                      {record.withdrawal === undefined ? null : (
                        <time className="text-xs text-muted-foreground tabular-nums" dateTime={record.withdrawal.withdrawnAt}>
                          {zh ? '撤回于' : 'Withdrawn'} {formatClinicalDateTime(record.withdrawal.withdrawnAt, locale)}
                        </time>
                      )}
                    </span>
                    <span className="line-clamp-2 break-words text-xs text-muted-foreground">
                      {messages.prescriptionNumber} {record.number}
                      {record.authoredByName === undefined
                        ? null
                        : ` · ${zh ? '开方医生' : 'Prescribed by'} ${record.authoredByName}`}
                      {itemSummary
                        ? ` · ${zh ? `${record.items.length} 项药品：` : `${record.items.length} item(s): `}${itemSummary}`
                        : null}
                    </span>
                    {isWithdrawn && showWithdrawalRefundNote ? (
                      <span className="break-words text-xs text-muted-foreground">
                        {zh
                          ? '原处方明细保留，已支付记录不会自动退款；就诊进行中可重新编辑并开具新处方，或改选「无需用药」。'
                          : 'Original prescription details are retained. Payments are not automatically refunded. While the encounter is in progress, you may edit and issue a new prescription or confirm no medication.'}
                      </span>
                    ) : null}
                  </span>
                  <ChevronDownIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 group-open:rotate-180" />
                </summary>
                <div className="flex min-w-0 flex-col gap-3 border-t bg-muted/40 p-3">
                  {isWithdrawn ? (
                    <p className="text-xs text-muted-foreground">
                      {messages.prescriptionWithdrawn}
                      {record.withdrawal === undefined
                        ? null
                        : ` · ${formatClinicalDateTime(record.withdrawal.withdrawnAt, locale)}`}
                      {zh
                        ? ' · 已撤回处方留痕保留，不参与当前收费与发药。'
                        : ' · Retained for audit and excluded from current billing and dispensing.'}
                    </p>
                  ) : null}
                  <div className="min-w-0 overflow-x-auto rounded-md border bg-card">
                    {showResourceIds ? (
                      <Table className="min-w-[40rem]">
                        <TableHeader>
                          <TableRow>
                            <TableHead>{messages.medication}</TableHead>
                            <TableHead>{zh ? '规格与包装' : 'Strength & package'}</TableHead>
                            <TableHead>{messages.dose}</TableHead>
                            <TableHead>{messages.frequency}</TableHead>
                            <TableHead>{messages.route}</TableHead>
                            <TableHead>{messages.course}</TableHead>
                            <TableHead>{messages.quantity}</TableHead>
                            <TableHead>FHIR Resource</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {record.items.map(item => {
                            const { packageDescription, specText, unit } = resolveMedicationDisplayMeta(
                              item,
                              catalogById.get(item.catalogItemId),
                            )
                            return (
                              <TableRow
                                className={isWithdrawn ? 'opacity-75' : undefined}
                                key={item.medicationRequestId}
                              >
                                <TableCell className={cn('whitespace-normal break-words font-medium', isWithdrawn && 'line-through')}>
                                  {item.display}
                                </TableCell>
                                <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                                  {specText ? <span title={packageDescription}>{specText}</span> : '—'}
                                </TableCell>
                                <TableCell className="font-mono text-xs tabular-nums">{item.doseText}</TableCell>
                                <TableCell>{formatMedicationFrequency(item.frequencyCode, locale)}</TableCell>
                                <TableCell>{formatMedicationRoute(item.routeCode, locale)}</TableCell>
                                <TableCell className="tabular-nums">{item.courseDays} {messages.days}</TableCell>
                                <TableCell className="font-mono text-xs tabular-nums">{unit ? `${item.quantity} ${unit}` : item.quantity}</TableCell>
                                <TableCell className="font-mono text-[11px] text-muted-foreground">
                                  MedicationRequest/{item.medicationRequestId}
                                </TableCell>
                              </TableRow>
                            )
                          })}
                        </TableBody>
                      </Table>
                    ) : (
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>{zh ? '药品通用名' : 'Medication'}</TableHead>
                            <TableHead>{zh ? '规格与包装' : 'Strength & package'}</TableHead>
                            <TableHead>{zh ? '用法用量与疗程' : 'Directions & course'}</TableHead>
                            <TableHead className="w-20">{messages.quantity}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {record.items.map(item => {
                            const { packageDescription, specText, unit } = resolveMedicationDisplayMeta(
                              item,
                              catalogById.get(item.catalogItemId),
                            )
                            return (
                              <TableRow
                                className={isWithdrawn ? 'opacity-75' : undefined}
                                key={item.medicationRequestId}
                              >
                                <TableCell className={cn('whitespace-normal break-words font-medium', isWithdrawn && 'line-through')}>
                                  {item.display}
                                </TableCell>
                                <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                                  {specText ? <span title={packageDescription}>{specText}</span> : '—'}
                                </TableCell>
                                <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                                  {item.doseText} · {formatMedicationFrequency(item.frequencyCode, locale)} · {formatMedicationRoute(item.routeCode, locale)} · {item.courseDays} {messages.days}{item.instructions ? ` · ${item.instructions}` : ''}
                                </TableCell>
                                <TableCell className="tabular-nums">{unit ? `${item.quantity} ${unit}` : item.quantity}</TableCell>
                              </TableRow>
                            )
                          })}
                        </TableBody>
                      </Table>
                    )}
                  </div>
                </div>
              </details>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

export type CompletedMedicationRevision =
  | {
      authoredAt: string
      isCurrent: boolean
      key: string
      kind: 'prescription'
      record: PrescriptionHistoryRecord
      versionNumber: number
    }
  | {
      authoredAt: string
      isCurrent: boolean
      key: string
      kind: 'no-medication'
      record: NoMedicationHistoryRecord
      versionNumber: number
    }

export interface CompletedMedicationHistorySummary {
  readonly activeNoMedication: NoMedicationHistoryRecord | undefined
  readonly activePrescription: PrescriptionHistoryRecord | undefined
  readonly allNoMedications: NoMedicationHistoryRecord[]
  readonly allPrescriptions: PrescriptionHistoryRecord[]
  readonly hasFullHistory: boolean
  readonly latestAuthoredAt: string | undefined
  readonly revisions: CompletedMedicationRevision[]
  readonly withdrawnCount: number
}

export function resolveCompletedMedicationHistory(
  conclusion: DoctorCompletedCaseDetail['medicationConclusion'],
): CompletedMedicationHistorySummary {
  const prescription = conclusion?.prescription
  const noMedication = conclusion?.noMedication
  const allPrescriptions = [
    ...new Map(
      [...(conclusion?.prescriptionHistory ?? []), ...(prescription === undefined ? [] : [prescription])]
        .map(item => [item.id, item]),
    ).values(),
  ]
  const allNoMedications = [
    ...new Map(
      [...(conclusion?.noMedicationHistory ?? []), ...(noMedication === undefined ? [] : [noMedication])]
        .map(item => [item.id, item]),
    ).values(),
  ]
  const activePrescription = prescription !== undefined && prescription.status !== 'withdrawn'
    ? prescription
    : undefined
  const activeNoMedication = noMedication !== undefined && noMedication.withdrawal === undefined
    ? noMedication
    : undefined

  const unsorted: Array<
    | { authoredAt: string; isCurrent: boolean; key: string; kind: 'prescription'; record: PrescriptionHistoryRecord }
    | { authoredAt: string; isCurrent: boolean; key: string; kind: 'no-medication'; record: NoMedicationHistoryRecord }
  > = [
    ...allPrescriptions.map(record => ({
      authoredAt: record.authoredAt,
      isCurrent: activePrescription !== undefined && record.id === activePrescription.id,
      key: `prescription:${record.id}`,
      kind: 'prescription' as const,
      record,
    })),
    ...allNoMedications.map(record => ({
      authoredAt: record.authoredAt,
      isCurrent: activeNoMedication !== undefined && record.id === activeNoMedication.id,
      key: `no-medication:${record.id}`,
      kind: 'no-medication' as const,
      record,
    })),
  ]

  const sorted = unsorted.toSorted((left, right) => {
    const delta = parseSortableTime(left.authoredAt) - parseSortableTime(right.authoredAt)
    if (delta !== 0) return delta
    if (left.isCurrent !== right.isCurrent) return left.isCurrent ? 1 : -1
    return left.key.localeCompare(right.key)
  })

  const revisions: CompletedMedicationRevision[] = sorted.map((entry, index) => ({
    ...entry,
    versionNumber: index + 1,
  }))

  const withdrawnCount = allPrescriptions.filter(item => item.status === 'withdrawn').length
    + allNoMedications.filter(item => item.withdrawal !== undefined).length
  const latestAuthoredAt = activePrescription?.authoredAt
    ?? activeNoMedication?.authoredAt
    ?? revisions.at(-1)?.authoredAt
  const hasFullHistory = conclusion?.prescriptionHistory !== undefined
    || conclusion?.noMedicationHistory !== undefined

  return {
    activeNoMedication,
    activePrescription,
    allNoMedications,
    allPrescriptions,
    hasFullHistory,
    latestAuthoredAt,
    revisions,
    withdrawnCount,
  }
}

export interface MedicationEvolutionTag {
  readonly label: string
  readonly variant: 'info' | 'outline' | 'success'
}

export function computeMedicationEvolutionTags(
  summary: CompletedMedicationHistorySummary,
  locale: WorkspaceLocale,
): MedicationEvolutionTag[] {
  const zh = locale === 'zh-CN'
  const { revisions, withdrawnCount } = summary
  if (revisions.length <= 1 && withdrawnCount === 0) return []

  const first = revisions[0]
  const latest = revisions.at(-1)
  if (first === undefined || latest === undefined) return []

  const tags: MedicationEvolutionTag[] = []
  if (withdrawnCount > 0) {
    tags.push({
      label: zh ? `含 ${withdrawnCount} 次撤回` : `${withdrawnCount} withdrawal(s)`,
      variant: 'outline',
    })
  }

  if (revisions.length > 1) {
    if (first.kind === 'prescription' && latest.kind === 'no-medication') {
      tags.push({
        label: zh ? '处方 → 无需用药' : 'Prescription → No medication',
        variant: 'success',
      })
    } else if (first.kind === 'no-medication' && latest.kind === 'prescription') {
      tags.push({
        label: zh ? '无需用药 → 开具处方' : 'No medication → Prescribed',
        variant: 'info',
      })
    } else if (first.kind === 'prescription' && latest.kind === 'prescription') {
      const beforeById = new Map(first.record.items.map(item => [item.catalogItemId, item]))
      const afterIds = new Set(latest.record.items.map(item => item.catalogItemId))
      for (const item of latest.record.items) {
        const previous = beforeById.get(item.catalogItemId)
        if (previous === undefined) {
          tags.push({ label: `${zh ? '+ 新增' : '+ Added'} ${item.display}`, variant: 'info' })
        } else if (
          previous.doseText !== item.doseText
          || previous.frequencyCode !== item.frequencyCode
          || previous.routeCode !== item.routeCode
          || previous.courseDays !== item.courseDays
          || previous.quantity !== item.quantity
        ) {
          tags.push({
            label: zh ? `${item.display}：调整用法用量` : `${item.display}: regimen updated`,
            variant: 'info',
          })
        }
      }
      for (const item of first.record.items) {
        if (!afterIds.has(item.catalogItemId)) {
          tags.push({ label: `${zh ? '− 移除' : '− Removed'} ${item.display}`, variant: 'outline' })
        }
      }
    }
  }

  return tags.slice(0, 5)
}

function medicationRevisionChanges(
  current: CompletedMedicationRevision,
  previous: CompletedMedicationRevision | undefined,
  locale: WorkspaceLocale,
): string[] {
  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const result: string[] = []

  if (previous === undefined) {
    result.push(
      current.kind === 'prescription'
        ? (zh ? '初次开具处方' : 'Initial prescription')
        : (zh ? '初次确认无需用药' : 'Initial no-medication conclusion'),
    )
  } else if (previous.kind === 'prescription' && current.kind === 'no-medication') {
    result.push(zh ? '由处方调整为无需用药' : 'Changed from prescription to no medication')
  } else if (previous.kind === 'no-medication' && current.kind === 'prescription') {
    result.push(zh ? '撤回无需用药并重新开具处方' : 'Withdrew no-medication conclusion and issued prescription')
    for (const item of current.record.items) {
      result.push(`${zh ? '新增：' : 'Added: '}${item.display}`)
    }
  } else if (previous.kind === 'no-medication' && current.kind === 'no-medication') {
    result.push(zh ? '重新确认无需用药' : 'Re-confirmed no medication')
  } else if (previous.kind === 'prescription' && current.kind === 'prescription') {
    const before = new Map(previous.record.items.map(item => [item.catalogItemId, item]))
    const afterIds = new Set(current.record.items.map(item => item.catalogItemId))
    for (const item of previous.record.items) {
      if (!afterIds.has(item.catalogItemId)) {
        result.push(`${zh ? '移除：' : 'Removed: '}${item.display}`)
      }
    }
    for (const item of current.record.items) {
      const earlier = before.get(item.catalogItemId)
      if (earlier === undefined) {
        result.push(`${zh ? '新增：' : 'Added: '}${item.display}`)
        continue
      }
      const details: string[] = []
      if (earlier.doseText !== item.doseText) {
        details.push(`${messages.dose} ${earlier.doseText} → ${item.doseText}`)
      }
      if (earlier.frequencyCode !== item.frequencyCode) {
        details.push(`${messages.frequency} ${formatMedicationFrequency(earlier.frequencyCode, locale)} → ${formatMedicationFrequency(item.frequencyCode, locale)}`)
      }
      if (earlier.routeCode !== item.routeCode) {
        details.push(`${messages.route} ${formatMedicationRoute(earlier.routeCode, locale)} → ${formatMedicationRoute(item.routeCode, locale)}`)
      }
      if (earlier.courseDays !== item.courseDays) {
        details.push(`${messages.course} ${earlier.courseDays}${messages.days} → ${item.courseDays}${messages.days}`)
      }
      if (earlier.quantity !== item.quantity) {
        details.push(`${messages.quantity} ${earlier.quantity} → ${item.quantity}`)
      }
      if ((earlier.instructions ?? '') !== (item.instructions ?? '')) {
        details.push(`${zh ? '嘱托' : 'Instructions'} ${earlier.instructions || (zh ? '未填写' : 'None')} → ${item.instructions || (zh ? '未填写' : 'None')}`)
      }
      if (details.length > 0) {
        result.push(`${item.display}${zh ? '：' : ': '}${details.join(zh ? '；' : '; ')}`)
      }
    }
    if (result.length === 0) {
      result.push(zh ? '药品方案无变化（重新开具）' : 'No medication changes (re-issued)')
    }
  }

  const withdrawnAt = current.kind === 'prescription'
    ? current.record.withdrawal?.withdrawnAt
    : current.record.withdrawal?.withdrawnAt
  if (withdrawnAt !== undefined) {
    result.push(
      zh
        ? `已撤回（撤回于 ${formatClinicalDateTime(withdrawnAt, locale)}）`
        : `Withdrawn (${formatClinicalDateTime(withdrawnAt, locale)})`,
    )
  }

  return result
}

export function PrescriptionHistoryDialog({
  catalog,
  conclusion,
  locale,
  showResourceIds = false,
}: {
  catalog: ClinicalCatalog | undefined
  conclusion: DoctorCompletedCaseDetail['medicationConclusion']
  locale: WorkspaceLocale
  showResourceIds?: boolean | undefined
}): React.JSX.Element | null {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const summary = resolveCompletedMedicationHistory(conclusion)
  if (summary.revisions.length === 0) return null

  const catalogById = new Map((catalog?.medications ?? []).map(item => [item.id, item]))
  const reversed = summary.revisions.toReversed()

  return (
    <Dialog>
      <DialogTrigger render={<Button size="sm" type="button" variant="outline" />}>
        {zh ? '查看修改历史' : 'View revision history'}
      </DialogTrigger>
      <DialogContent className="flex max-h-[85svh] flex-col sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{zh ? '处方修改历史' : 'Prescription revision history'}</DialogTitle>
          <DialogDescription>
            {!summary.hasFullHistory
              ? (zh ? '当前数据仅提供当前记录，无法展示此前修改。' : 'Only the current record is available; earlier revisions cannot be displayed.')
              : (zh ? '按版本查看开具／确认时间、开方医生、完整处方及与上一版本的差异。' : 'Review each revision, prescriber, full medications, and changes from its predecessor.')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          {reversed.map((revision, index) => {
            const previous = reversed[index + 1]
            const isWithdrawn = revision.kind === 'prescription'
              ? revision.record.status === 'withdrawn'
              : revision.record.withdrawal !== undefined

            return (
              <section
                aria-label={zh ? `处方版本 ${revision.versionNumber}` : `Prescription revision ${revision.versionNumber}`}
                className="flex min-w-0 flex-col gap-3 rounded-lg border p-3"
                key={revision.key}
              >
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <h4 className="font-semibold">
                    {zh ? `版本 ${revision.versionNumber}` : `Revision ${revision.versionNumber}`}
                  </h4>
                  {revision.isCurrent ? <Badge variant="secondary">{zh ? '当前版本' : 'Current'}</Badge> : null}
                  {isWithdrawn ? <Badge variant="outline">{messages.prescriptionStatus_withdrawn}</Badge> : null}
                  {revision.kind === 'prescription' ? (
                    <Badge variant="outline">{messages.prescriptionNumber} {revision.record.number}</Badge>
                  ) : (
                    <Badge variant="outline">{messages.noMedicationMode}</Badge>
                  )}
                  <time className="tabular-nums" dateTime={revision.authoredAt}>
                    {formatClinicalDateTime(revision.authoredAt, locale)}
                  </time>
                  {revision.kind === 'prescription' ? (
                    <span>{revision.record.authoredByName ?? (zh ? '开方医生未提供' : 'Prescriber unavailable')}</span>
                  ) : null}
                </div>

                <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  {medicationRevisionChanges(revision, previous, locale).map(change => (
                    <li key={change}>{change}</li>
                  ))}
                </ul>

                {revision.kind === 'no-medication' ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                    <span>
                      {zh
                        ? '本诊次显式确认无需开具药品处方。'
                        : 'Explicitly confirmed no medication prescription required for this encounter.'}
                    </span>
                    {showResourceIds ? (
                      <span className="font-mono text-[11px]">NoMedicationConclusion/{revision.record.id}</span>
                    ) : null}
                  </div>
                ) : (
                  <div className="min-w-0 overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{messages.medication}</TableHead>
                          <TableHead>{zh ? '规格与包装' : 'Strength & package'}</TableHead>
                          <TableHead>{messages.dose}</TableHead>
                          <TableHead>{messages.frequency}</TableHead>
                          <TableHead>{messages.route}</TableHead>
                          <TableHead>{messages.course}</TableHead>
                          <TableHead>{messages.quantity}</TableHead>
                          {showResourceIds ? <TableHead>FHIR Resource</TableHead> : null}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {revision.record.items.map(item => {
                          const { packageDescription, specText, unit } = resolveMedicationDisplayMeta(
                            item,
                            catalogById.get(item.catalogItemId),
                          )
                          return (
                            <TableRow
                              className={isWithdrawn ? 'opacity-75' : undefined}
                              key={item.medicationRequestId}
                            >
                              <TableCell className={cn('whitespace-normal break-words font-medium', isWithdrawn && 'line-through')}>
                                {item.display}
                              </TableCell>
                              <TableCell className="whitespace-normal break-words text-xs text-muted-foreground">
                                {specText ? <span title={packageDescription}>{specText}</span> : '—'}
                              </TableCell>
                              <TableCell className="font-mono text-xs tabular-nums">{item.doseText}</TableCell>
                              <TableCell>{formatMedicationFrequency(item.frequencyCode, locale)}</TableCell>
                              <TableCell>{formatMedicationRoute(item.routeCode, locale)}</TableCell>
                              <TableCell className="tabular-nums">{item.courseDays} {messages.days}</TableCell>
                              <TableCell className="font-mono text-xs tabular-nums">{unit ? `${item.quantity} ${unit}` : item.quantity}</TableCell>
                              {showResourceIds ? (
                                <TableCell className="font-mono text-[11px] text-muted-foreground">
                                  MedicationRequest/{item.medicationRequestId}
                                </TableCell>
                              ) : null}
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </section>
            )
          })}
        </div>
      </DialogContent>
    </Dialog>
  )
}
